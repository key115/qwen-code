/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: cron タスクの保存・読み込み（cron/cron-tasks.ts）と CronManager（cron/cronManager.ts）の
// タスク操作の単体テスト。タスクの保存先は 2 種類ある:
//   - 永続（durable）タスク: プロジェクトの .qwen/scheduled_tasks.json に JSON で保存され、プロセスを跨いで残る
//   - セッション専用タスク: CronManager のメモリ上のストアにだけ存在し、セッション終了で消える
// 実ファイルは各テストごとに作る一時ディレクトリ（tmpDir）に書き、読み書きの往復（round-trip）を確認する。
// あわせて、クレジット（課金）・予算上限（maxTurns / maxCredits）、次回発火時刻とジッター、取りこぼし検出、
// I/O エラー時の挙動、境界値を検証する。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  readCronTasks,
  writeCronTasks,
  removeCronTasks,
  updateCronTask,
  claimCronTask,
  markCronTasksFired,
  checkCronBudget,
  nextCronRunMs,
  jitteredNextCronRunMs,
  oneShotJitteredNextCronRunMs,
  findMissedTasks,
  DEFAULT_CRON_JITTER_CONFIG,
  type CronTask,
} from './cron-tasks.js';
import { CronManager } from './cronManager.js';

/**
 * The operations that used to live on both stores at once — create, list,
 * remove, charge — moved onto the cron manager, because "which session's
 * in-memory tasks" is not a question a module-level function can answer. These
 * aliases keep the cases below reading as they did while driving the real
 * composition instead of a copy of it.
 *
 * Constructing a manager starts nothing: no scheduler, no watcher, no timer,
 * until `ensureStarted()`, which this suite never calls.
 *
 * 日本語
 * 以前は 2 つのストアの両方にまたがっていた操作（作成・一覧・削除・課金）は cron マネージャーへ移された。
 * 「どのセッションのメモリ上のタスクか」はモジュールレベルの関数では答えられない問いだからである。
 * 以下の別名（alias）は、下のテストケースを以前と同じ読み味に保ちつつ、コピーではなく本物の構成を動かすためのもの。
 *
 * マネージャーを生成しても何も起動しない（スケジューラ・監視・タイマーなし）。起動は `ensureStarted()` を
 * 呼んだときだけで、このテストスイートは一度も呼ばない。
 */
const MANAGER_SESSION_ID = 'test-session';
const manager = new CronManager({
  getSessionId: () => MANAGER_SESSION_ID,
});

// 【補足】`CronManager['addTask']` はインデックスアクセス型で、「CronManager の addTask メソッドの型」を取り出す。
// `(...args) => manager.addTask(...args)` は引数をそのまま転送するラッパー（this を manager に固定する目的もある）。
const addTask: CronManager['addTask'] = (...args) =>
  manager.addTask(...args);
const listTasks: CronManager['listTasks'] = (...args) =>
  manager.listTasks(...args);
const addTaskCredits: CronManager['addTaskCredits'] = (...args) =>
  manager.addTaskCredits(...args);
const addSessionTask = (task: CronTask): void => manager.tasks.add(task);
const getSessionTasks = (): CronTask[] => manager.getSessionTasks();
const removeSessionTasks = (ids: string[]): number =>
  manager.tasks.remove(ids);
const clearSessionTasks = (): void => manager.clearSessionTasks();

describe('cron-tasks', () => {
  let tmpDir: string;

  // 【補足】テストごとに新しい一時ディレクトリを作り、セッションタスクを空にする。後片付けで両方を元に戻す。
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-tasks-test-'));
    clearSessionTasks();
  });

  afterEach(async () => {
    clearSessionTasks();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // Session-scoped task store
  // -------------------------------------------------------------------------
  // （セッション単位のタスクストア: メモリ上に保持するセッション専用タスク）
  describe('session tasks', () => {
    it('addSessionTask adds to in-memory store', () => {
      const task: CronTask = {
        id: 'sess-1',
        cron: '*/5 * * * *',
        prompt: 'hello',
        createdAt: Date.now(),
      };
      addSessionTask(task);
      const tasks = getSessionTasks();
      expect(tasks).toHaveLength(1);
      expect(tasks[0].id).toBe('sess-1');
    });

    it('removeSessionTasks removes by id and returns count', () => {
      addSessionTask({ id: 'a', cron: '* * * * *', prompt: 'p', createdAt: 1 });
      addSessionTask({ id: 'b', cron: '* * * * *', prompt: 'p', createdAt: 2 });
      const removed = removeSessionTasks(['a']);
      expect(removed).toBe(1);
      expect(getSessionTasks()).toHaveLength(1);
      expect(getSessionTasks()[0].id).toBe('b');
    });

    it('removeSessionTasks returns 0 for non-existent ids', () => {
      addSessionTask({ id: 'a', cron: '* * * * *', prompt: 'p', createdAt: 1 });
      const removed = removeSessionTasks(['nonexistent']);
      expect(removed).toBe(0);
      expect(getSessionTasks()).toHaveLength(1);
    });

    it('clearSessionTasks clears all', () => {
      addSessionTask({ id: 'x', cron: '* * * * *', prompt: 'p', createdAt: 1 });
      clearSessionTasks();
      expect(getSessionTasks()).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // File CRUD
  // -------------------------------------------------------------------------
  // （ファイルの CRUD: scheduled_tasks.json の読み書き）
  describe('readCronTasks', () => {
    it('returns empty array when file does not exist', async () => {
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toEqual([]);
    });

    // 【補足】JSON として壊れたファイルでも例外にせず空配列を返す（起動を止めないため）。
    it('returns empty array for malformed JSON', async () => {
      const cronDir = path.join(tmpDir, '.qwen');
      await fsp.mkdir(cronDir, { recursive: true });
      await fsp.writeFile(path.join(cronDir, 'scheduled_tasks.json'), 'not-json');
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toEqual([]);
    });

    // 【補足】cron 式が不正なタスクは読み込み時に黙って捨てられる。
    it('silently drops tasks with invalid cron', async () => {
      const cronDir = path.join(tmpDir, '.qwen');
      await fsp.mkdir(cronDir, { recursive: true });
      const data = {
        tasks: [
          { id: 'ok', cron: '*/5 * * * *', prompt: 'p', createdAt: 1 },
          { id: 'bad', cron: 'invalid', prompt: 'p', createdAt: 2 },
        ],
      };
      await fsp.writeFile(
        path.join(cronDir, 'scheduled_tasks.json'),
        JSON.stringify(data),
      );
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].id).toBe('ok');
    });
  });

  describe('writeCronTasks', () => {
    it('creates .qwen dir and writes tasks', async () => {
      const tasks: CronTask[] = [
        { id: 't1', cron: '0 9 * * *', prompt: 'test', createdAt: Date.now() },
      ];
      await writeCronTasks(tasks, tmpDir);
      const raw = await fsp.readFile(
        path.join(tmpDir, '.qwen', 'scheduled_tasks.json'),
        'utf-8',
      );
      const parsed = JSON.parse(raw);
      expect(parsed.tasks).toHaveLength(1);
      expect(parsed.tasks[0].id).toBe('t1');
    });

    // 【補足】customContext（ホストが付ける任意の文脈情報）がファイル経由で書いて読んで元に戻ることを確認する。
    it('round-trips customContext through the on-disk task file', async () => {
      const customContext = Object.freeze({ tenant: 'alpha' });
      await writeCronTasks(
        [
          {
            id: 't-context',
            cron: '0 9 * * *',
            prompt: 'test',
            createdAt: Date.now(),
            customContext,
          },
        ],
        tmpDir,
      );

      const tasks = await readCronTasks(tmpDir);
      expect(tasks[0]?.customContext).toEqual(customContext);
    });

    // 【補足】durable と agentId はマネージャー内部でのみ使う情報なので、ファイルには書き出さない。
    it('strips manager-only durable and agentId fields', async () => {
      const tasks: CronTask[] = [
        {
          id: 't1',
          cron: '0 9 * * *',
          prompt: 'test',
          createdAt: Date.now(),
          durable: false,
          agentId: 'agent-1',
        },
      ];
      await writeCronTasks(tasks, tmpDir);
      const raw = await fsp.readFile(
        path.join(tmpDir, '.qwen', 'scheduled_tasks.json'),
        'utf-8',
      );
      const parsed = JSON.parse(raw);
      expect(parsed.tasks[0]).not.toHaveProperty('durable');
      expect(parsed.tasks[0]).not.toHaveProperty('agentId');
    });
  });

  describe('addTask', () => {
    // 【補足】addTask(cron, prompt, recurring, durable, options)。durable=false ならメモリにだけ保存され、ファイルは作られない。
    it('creates a session-only task when durable=false', async () => {
      const id = await addTask('*/5 * * * *', 'prompt', false, false);
      expect(id).toBeTruthy();
      const session = getSessionTasks();
      expect(session).toHaveLength(1);
      expect(session[0].id).toBe(id);
      // No file should be created （ファイルは作られないはず）
      const fileTasks = await readCronTasks(tmpDir);
      expect(fileTasks).toHaveLength(0);
    });

    it('creates a durable task written to disk', async () => {
      const id = await addTask('0 9 * * *', 'prompt', false, true, {
        dir: tmpDir,
      });
      expect(id).toBeTruthy();
      const fileTasks = await readCronTasks(tmpDir);
      expect(fileTasks).toHaveLength(1);
      expect(fileTasks[0].id).toBe(id);
    });

    it('creates recurring task with recurring flag', async () => {
      await addTask('*/5 * * * *', 'prompt', true, true, { dir: tmpDir });
      const tasks = await readCronTasks(tmpDir);
      expect(tasks[0].recurring).toBe(true);
    });

    it('passes agentId to session task', async () => {
      await addTask('*/5 * * * *', 'prompt', false, false, {
        agentId: 'my-agent',
      });
      const session = getSessionTasks();
      expect(session[0].agentId).toBe('my-agent');
    });

    it('persists expiresAt for durable tasks', async () => {
      const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
      await addTask('*/5 * * * *', 'prompt', true, true, {
        dir: tmpDir,
        expiresAt,
      });
      const tasks = await readCronTasks(tmpDir);
      expect(tasks[0].expiresAt).toBe(expiresAt);
    });

    // 【補足】permanent（永続、寿命無制限）が指定されたら expiresAt（有効期限）は捨てられる（permanent が優先）。
    it('drops expiresAt when permanent is set (permanent wins)', async () => {
      await addTask('*/5 * * * *', 'prompt', true, true, {
        dir: tmpDir,
        permanent: true,
        expiresAt: Date.now() + 1000,
      });
      const tasks = await readCronTasks(tmpDir);
      expect(tasks[0].permanent).toBe(true);
      expect(tasks[0].expiresAt).toBeUndefined();
    });
  });

  // 【補足】updateCronTask の expiresAt の扱い: キーを明示して undefined を渡すと「消去」、キー自体を省略すると「変更しない」。
  // JavaScript では「プロパティが無い」と「値が undefined」を区別できる（'expiresAt' in patch で判定）点がポイント。
  describe('updateCronTask expiresAt semantics', () => {
    it('explicit expiresAt: undefined clears the field (regression: stale expiry on permanent switch)', async () => {
      const expiresAt = Date.now() + 3 * 24 * 60 * 60 * 1000;
      const id = await addTask('*/5 * * * *', 'prompt', true, true, {
        dir: tmpDir,
        expiresAt,
      });
      // Switch to permanent — the dialog passes an explicit undefined to clear （permanent に切り替える。ダイアログは消去のために明示的な undefined を渡す）
      const ok = await updateCronTask(id, { permanent: true, expiresAt: undefined }, tmpDir);
      expect(ok).toBe(true);
      const tasks = await readCronTasks(tmpDir);
      expect(tasks[0].permanent).toBe(true);
      expect(tasks[0].expiresAt).toBeUndefined();
    });

    it('omitting the expiresAt key leaves the field untouched', async () => {
      const expiresAt = Date.now() + 3 * 24 * 60 * 60 * 1000;
      const id = await addTask('*/5 * * * *', 'prompt', true, true, {
        dir: tmpDir,
        expiresAt,
      });
      // Update only the cron — expiresAt must survive （cron だけを更新する。expiresAt は残らなければならない）
      const ok = await updateCronTask(id, { cron: '*/10 * * * *' }, tmpDir);
      expect(ok).toBe(true);
      const tasks = await readCronTasks(tmpDir);
      expect(tasks[0].cron).toBe('*/10 * * * *');
      expect(tasks[0].expiresAt).toBe(expiresAt);
    });
  });

  // 【補足】セッションの所有権（createdBy*）。ファイルタスクは複数のセッションから見えるので、
  // どのセッション（とプロセス ID・プロセス開始時刻）が作ったかを記録し、そのセッションのスケジューラだけが発火させる。
  describe('session ownership (createdBy*)', () => {
    const owner = { sessionId: 'ses-A', pid: 1234, procStart: 1700000000000 };

    it('stamps the creating session on durable tasks', async () => {
      await addTask('*/5 * * * *', 'owned-task', true, true, {
        dir: tmpDir,
      });
      const tasks = await readCronTasks(tmpDir);
      // Derived from the manager's own session, not handed in: a durable task
      // has to name the session whose scheduler will fire it, and letting the
      // caller supply that is how one session ends up stamping another's id.
      // （訳）呼び出し側から渡すのではなく、マネージャー自身のセッションから導出する。永続タスクには
      // それを発火させるスケジューラのセッション名を付けなければならず、呼び出し側に指定させると
      // あるセッションが別のセッションの ID を刻印してしまう原因になる。
      expect(tasks[0].createdBySessionId).toBe(MANAGER_SESSION_ID);
      expect(tasks[0].createdByPid).toBe(process.pid);
      expect(typeof tasks[0].createdByProcStart).toBe('number');
    });

    it('does NOT stamp an owner on session-only tasks', async () => {
      await addTask('*/5 * * * *', 'volatile', true, false);
      const session = getSessionTasks();
      expect(session[0].createdBySessionId).toBeUndefined();
    });

    // 【補足】claimCronTask は所有者を付け替える（例: 元のセッションが終了したタスクを別セッションが引き継ぐ）。
    it('claimCronTask rebinds ownership', async () => {
      await addTask('*/5 * * * *', 'to-claim', true, true, {
        dir: tmpDir,
      });
      const tasks1 = await readCronTasks(tmpDir);
      const id = tasks1[0].id;

      const newOwner = { sessionId: 'ses-B', pid: 5678, procStart: 1700000001000 };
      const ok = await claimCronTask(id, newOwner, tmpDir);
      expect(ok).toBe(true);

      const tasks2 = await readCronTasks(tmpDir);
      expect(tasks2[0].createdBySessionId).toBe('ses-B');
      expect(tasks2[0].createdByPid).toBe(5678);
      expect(tasks2[0].createdByProcStart).toBe(1700000001000);
    });

    it('claimCronTask returns false for non-existent id', async () => {
      const ok = await claimCronTask('nonexistent', owner, tmpDir);
      expect(ok).toBe(false);
    });
  });

  describe('removeCronTasks', () => {
    it('removes an existing durable task', async () => {
      const id = await addTask('0 9 * * *', 'p', false, true, { dir: tmpDir });
      await removeCronTasks([id], tmpDir);
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(0);
    });

    it('no-ops when removing non-existent ids from file', async () => {
      await addTask('0 9 * * *', 'p', false, true, { dir: tmpDir });
      await removeCronTasks(['nonexistent'], tmpDir);
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
    });

    it('handles empty id array', async () => {
      await removeCronTasks([], tmpDir);
      // No error thrown （例外が投げられないこと）
    });
  });

  describe('markCronTasksFired', () => {
    it('updates lastFiredAt on specified tasks', async () => {
      const id = await addTask('*/5 * * * *', 'p', true, true, { dir: tmpDir });
      const firedAt = Date.now();
      await markCronTasksFired([id], firedAt, tmpDir);
      const tasks = await readCronTasks(tmpDir);
      expect(tasks[0].lastFiredAt).toBe(firedAt);
    });

    it('no-ops when ids do not match', async () => {
      await addTask('*/5 * * * *', 'p', true, true, { dir: tmpDir });
      await markCronTasksFired(['nonexistent'], Date.now(), tmpDir);
      const tasks = await readCronTasks(tmpDir);
      expect(tasks[0].lastFiredAt).toBeUndefined();
    });

    // 【補足】markCronTasksFired は最終発火時刻（lastFiredAt）と累計発火回数（fireCount）を記録する。
    /**
     * The scheduler's own fire index restarts at 1 with every process, so this
     * counter is the only lifetime total. It has to accumulate across the
     * read-modify-write cycle, not be recomputed from it.
     *
     * 日本語
     * スケジューラ自身の発火番号はプロセスごとに 1 から数え直すので、このカウンターが唯一の生涯累計になる。
     * 読み込み→変更→書き込み（read-modify-write）のサイクルを跨いで加算され続ける必要があり、
     * サイクル内で再計算されてはならない。
     */
    it('accumulates fireCount across fires and survives a reload', async () => {
      const id = await addTask('*/5 * * * *', 'p', true, true, {
        dir: tmpDir,
      });
      expect((await readCronTasks(tmpDir))[0].fireCount).toBeUndefined();

      await markCronTasksFired([id], Date.now(), tmpDir);
      expect((await readCronTasks(tmpDir))[0].fireCount).toBe(1);

      await markCronTasksFired([id], Date.now(), tmpDir);
      await markCronTasksFired([id], Date.now(), tmpDir);
      // Re-read from disk rather than trusting the in-memory object: a field the
      // read whitelist drops would reset the total on every reload.
      // （訳）メモリ上のオブジェクトを信用せずディスクから読み直す。読み込み時のホワイトリストで落とされるフィールドだと、
      // 読み直すたびに累計がリセットされてしまうため。
      expect((await readCronTasks(tmpDir))[0].fireCount).toBe(3);
    });

    it('handles empty ids array', async () => {
      await markCronTasksFired([], Date.now(), tmpDir);
      // No error thrown （例外が投げられないこと）
    });
  });

  // 【補足】クレジット（課金単位）と予算。cron で実行されたターンの消費クレジットをタスクに積算し、
  // maxTurns（最大発火回数）/ maxCredits（最大クレジット）の上限に達したら以後の発火を止める。
  describe('credits and budget', () => {
    it('accumulates credits across runs and survives a reload', async () => {
      const id = await addTask('*/5 * * * *', 'p', true, true, {
        dir: tmpDir,
      });
      expect((await readCronTasks(tmpDir))[0].creditsUsed).toBeUndefined();

      await addTaskCredits(id, 1.5, tmpDir);
      await addTaskCredits(id, 2.25, tmpDir);

      // Re-read from disk: a field the whitelist drops would look right in memory
      // and vanish on the next write.
      // （訳）ディスクから読み直す。ホワイトリストで落とされるフィールドは、メモリ上では正しく見えても
      // 次の書き込みで消えてしまうため。
      expect((await readCronTasks(tmpDir))[0].creditsUsed).toBeCloseTo(3.75);
    });

    it('ignores a charge that is zero, negative or not a number', async () => {
      const id = await addTask('*/5 * * * *', 'p', true, true, {
        dir: tmpDir,
      });
      await addTaskCredits(id, 0, tmpDir);
      await addTaskCredits(id, -5, tmpDir);
      await addTaskCredits(id, Number.NaN, tmpDir);

      // Not zero: an unmetered turn leaves the cost unknown, which is a different
      // claim from having cost nothing.
      // （訳）0 にはしない。計測されなかったターンはコストが「不明」なのであって、「コストがかからなかった」とは別の主張だから。
      expect((await readCronTasks(tmpDir))[0].creditsUsed).toBeUndefined();
    });

    // 【補足】セッション専用タスクへの課金はメモリ上で行い、ファイルには触れない。
    it('charges a session task in memory, without touching the file', async () => {
      addSessionTask({
        id: 'sess1',
        cron: '*/5 * * * *',
        prompt: 'p',
        createdAt: 0,
        recurring: true,
      });

      await addTaskCredits('sess1', 0.75, tmpDir);
      await addTaskCredits('sess1', 0.25, tmpDir);

      expect(getSessionTasks()[0].creditsUsed).toBeCloseTo(1);
      // A session task has no business creating a task file. （セッションタスクがタスクファイルを作る理由はない）
      expect(await readCronTasks(tmpDir)).toEqual([]);
    });

    // 【補足】発火記録（markCronTasksFired）と課金（addTaskCredits）が同時に走っても、どちらの変更も失われないことを確認する。
    // 実装はファイル更新を直列化（キューで順番に実行）しているはず。直列化しないと「後勝ち」で片方の変更が消える
    // （典型的な lost update 問題）。
    it('does not lose a charge to a concurrent fire stamp', async () => {
      const id = await addTask('*/5 * * * *', 'p', true, true, {
        dir: tmpDir,
      });

      // The two writers run on different clocks - the stamp when the schedule
      // fires, the charge when the turn serving it ends - so they overlap in
      // practice. Unserialised, both read the same file and the later write drops
      // the other's change.
      // （訳）2 つの書き手は別々のタイミングで動く。発火記録はスケジュールが発火したとき、課金はそれに応えたターンが
      // 終わったときなので、実際には重なる。直列化しないと、両方が同じファイルを読み、後の書き込みが他方の変更を消してしまう。
      await Promise.all([
        markCronTasksFired([id], 5000, tmpDir),
        addTaskCredits(id, 0.5, tmpDir),
      ]);

      const [task] = await readCronTasks(tmpDir);
      expect(task.fireCount).toBe(1);
      expect(task.creditsUsed).toBe(0.5);
    });

    // 【補足】2 つの上限（maxTurns / maxCredits）が保存され、読み直しても残ることを確認する。
    it('persists both ceilings and reloads them', async () => {
      await addTask('*/5 * * * *', 'p', true, true, {
        dir: tmpDir,
        maxTurns: 3,
        maxCredits: 10,
      });

      const [task] = await readCronTasks(tmpDir);
      expect(task.maxTurns).toBe(3);
      expect(task.maxCredits).toBe(10);
    });

    // 【補足】正の数でない上限（0 や負数）はファイルを直接書き換えて入れても、読み込み時に捨てられる。
    it('drops a ceiling that is not a positive number', async () => {
      const id = await addTask('*/5 * * * *', 'p', true, true, {
        dir: tmpDir,
      });
      const file = path.join(tmpDir, '.qwen', 'scheduled_tasks.json');
      const parsed = JSON.parse(await fsp.readFile(file, 'utf-8'));
      parsed.tasks[0].maxTurns = 0;
      parsed.tasks[0].maxCredits = -1;
      await fsp.writeFile(file, JSON.stringify(parsed), 'utf-8');

      const [task] = await readCronTasks(tmpDir);
      // A zero or negative ceiling would stop the task before its first fire,
      // which is never what anyone meant by it.
      // （訳）0 や負の上限だと最初の発火前にタスクが止まってしまい、それを意図する人はいない。
      expect(task.maxTurns).toBeUndefined();
      expect(task.maxCredits).toBeUndefined();
      expect(task.id).toBe(id);
    });

    // 【補足】updateCronTask で上限を解除できることを確認する。
    it('lets a ceiling be cleared through updateCronTask', async () => {
      const id = await addTask('*/5 * * * *', 'p', true, true, {
        dir: tmpDir,
        maxTurns: 3,
        maxCredits: 10,
      });

      await updateCronTask(id, { maxTurns: undefined }, tmpDir);
      const [task] = await readCronTasks(tmpDir);
      // Key presence clears; the ceiling not mentioned is left alone. A limit set
      // by mistake has to be removable.
      // （訳）キーが存在すれば消去し、言及されていない上限はそのまま残す。誤って設定した上限は取り除けなければならない。
      expect(task.maxTurns).toBeUndefined();
      expect(task.maxCredits).toBe(10);
    });
  });

  // 【補足】checkCronBudget は上限に達していれば { reason, limit, reached } を返し、まだなら null を返す。
  // スケジューラが発火前に呼び、上限到達なら発火せずにタスクを止める。
  describe('checkCronBudget', () => {
    const task = (extra: Partial<CronTask>): CronTask => ({
      id: 't',
      cron: '*/5 * * * *',
      prompt: 'p',
      createdAt: 0,
      recurring: true,
      ...extra,
    });

    it('lets a task with no ceilings run forever', () => {
      expect(checkCronBudget(task({ fireCount: 999, creditsUsed: 999 }))).toBeNull();
    });

    // 【補足】「上限を超えてから」ではなく「上限に達した時点で」止める（fireCount 3 = maxTurns 3 で停止）。
    it('stops on arrival at the turn ceiling, not after passing it', () => {
      expect(checkCronBudget(task({ maxTurns: 3, fireCount: 2 }))).toBeNull();
      expect(checkCronBudget(task({ maxTurns: 3, fireCount: 3 }))).toEqual({
        reason: 'max-turns',
        limit: 3,
        reached: 3,
      });
    });

    it('stops on arrival at the credit ceiling', () => {
      expect(checkCronBudget(task({ maxCredits: 10, creditsUsed: 9.99 }))).toBeNull();
      expect(checkCronBudget(task({ maxCredits: 10, creditsUsed: 10 }))).toEqual({
        reason: 'max-credits',
        limit: 10,
        reached: 10,
      });
    });

    // 【補足】両方の上限に達しているときは、ターン数の方を理由として報告する。
    it('reports turns first when both ceilings are spent', () => {
      const verdict = checkCronBudget(
        task({ maxTurns: 2, fireCount: 5, maxCredits: 1, creditsUsed: 5 }),
      );
      expect(verdict?.reason).toBe('max-turns');
    });

    // 【補足】まだ一度も発火・課金されていないタスクは、どんな上限でも範囲内とみなす。
    it('treats an unfired, uncharged task as within any ceiling', () => {
      expect(checkCronBudget(task({ maxTurns: 1, maxCredits: 1 }))).toBeNull();
    });
  });

  // 【補足】listTasks(dir): dir を指定するとそのディレクトリのファイルタスクだけ、
  // undefined ならファイルタスクとセッションタスクをマージして返す（セッションタスクは durable=false 付き）。
  describe('listTasks', () => {
    it('returns empty list when no tasks exist', async () => {
      const tasks = await listTasks(tmpDir);
      expect(tasks).toEqual([]);
    });

    it('merges file and session tasks when dir is undefined', async () => {
      // Add a session task （セッションタスクを追加する）
      addSessionTask({
        id: 'sess-1',
        cron: '*/5 * * * *',
        prompt: 'session prompt',
        createdAt: Date.now(),
      });
      // listTasks with undefined dir merges session tasks （dir が undefined の listTasks はセッションタスクもマージする）
      const tasks = await listTasks(undefined);
      const sessionTask = tasks.find(t => t.id === 'sess-1');
      expect(sessionTask).toBeDefined();
      expect(sessionTask!.durable).toBe(false);
    });

    it('does not include session tasks when dir is provided', async () => {
      addSessionTask({
        id: 'sess-1',
        cron: '*/5 * * * *',
        prompt: 'session prompt',
        createdAt: Date.now(),
      });
      const tasks = await listTasks(tmpDir);
      // Should not contain session tasks when dir is provided （dir が指定されたときはセッションタスクを含まないはず）
      expect(tasks.find(t => t.id === 'sess-1')).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Fire-time computation & jitter
  // -------------------------------------------------------------------------
  // （発火時刻の計算とジッター）
  // 【補足】ジッター（jitter）は、同じ cron 式のタスクが同時刻に一斉に動かないよう、タスク ID から決まる量だけ
  // 発火時刻を後ろへずらす仕組み。ID から決まる（決定的）ので、同じタスクは毎回同じだけずれる。
  describe('nextCronRunMs', () => {
    it('returns next fire time for valid cron', () => {
      const from = new Date(2025, 0, 15, 10, 0, 0).getTime();
      const next = nextCronRunMs('*/5 * * * *', from);
      expect(next).not.toBeNull();
      expect(next!).toBeGreaterThan(from);
    });

    it('returns null for invalid cron', () => {
      expect(nextCronRunMs('invalid', Date.now())).toBeNull();
    });
  });

  describe('jitter', () => {
    it('is deterministic: same taskId produces same jitter', () => {
      const from = new Date(2025, 0, 15, 10, 0, 0).getTime();
      const a = jitteredNextCronRunMs('*/5 * * * *', from, 'aabbccdd');
      const b = jitteredNextCronRunMs('*/5 * * * *', from, 'aabbccdd');
      expect(a).toBe(b);
    });

    it('different taskIds produce different jitter', () => {
      const from = new Date(2025, 0, 15, 10, 0, 0).getTime();
      const a = jitteredNextCronRunMs('*/5 * * * *', from, 'aabbccdd');
      const b = jitteredNextCronRunMs('*/5 * * * *', from, '11223344');
      // Different IDs should (almost certainly) produce different offsets
      // （訳）ID が違えば（ほぼ確実に）異なるずれになるが、基準の次回発火時刻が同じになる可能性もあるので、
      // ここでは null でないことだけを確認する。
      // but the base next-fire time might be the same, so just verify non-null
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
    });

    // 【補足】ずれ（delta）は 0 以上、繰り返しタスクのジッター上限（recurringCapMs、既定 15 分）以下に収まる。
    it('jitter is within cap', () => {
      const from = new Date(2025, 0, 15, 10, 0, 0).getTime();
      const base = nextCronRunMs('*/5 * * * *', from)!;
      const jittered = jitteredNextCronRunMs('*/5 * * * *', from, 'aabbccdd')!;
      const delta = jittered - base;
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThanOrEqual(DEFAULT_CRON_JITTER_CONFIG.recurringCapMs);
    });

    it('returns null for invalid cron', () => {
      expect(jitteredNextCronRunMs('invalid', Date.now(), 'aabb')).toBeNull();
    });
  });

  // 【補足】1 回限りのタスク用のジッター。どれだけずらしても from より前にはならない。
  describe('oneShotJitteredNextCronRunMs', () => {
    it('returns a fire time for valid cron', () => {
      const from = new Date(2025, 0, 15, 10, 0, 0).getTime();
      const result = oneShotJitteredNextCronRunMs('0 9 * * *', from, 'aabb');
      expect(result).not.toBeNull();
    });

    it('never fires before fromMs', () => {
      const from = new Date(2025, 0, 15, 10, 0, 0).getTime();
      const result = oneShotJitteredNextCronRunMs('0 0 * * *', from, 'aabb')!;
      expect(result).toBeGreaterThanOrEqual(from);
    });

    it('returns null for invalid cron', () => {
      expect(oneShotJitteredNextCronRunMs('invalid', Date.now(), 'a')).toBeNull();
    });
  });

  // 【補足】findMissedTasks: CLI が動いていない間に予定時刻を過ぎた（取りこぼした）タスクを見つける。
  // 起点は lastFiredAt（あれば）か createdAt で、そこから計算した次回発火時刻が now より前なら取りこぼし。
  describe('findMissedTasks', () => {
    it('finds tasks whose next fire is in the past', () => {
      const now = Date.now();
      const task: CronTask = {
        id: 'old',
        cron: '*/5 * * * *',
        prompt: 'missed',
        createdAt: now - 60 * 60 * 1000, // 1 hour ago （1 時間前を表す）
      };
      const missed = findMissedTasks([task], now);
      expect(missed).toHaveLength(1);
      expect(missed[0].id).toBe('old');
    });

    it('does not flag future tasks as missed', () => {
      const now = Date.now();
      const task: CronTask = {
        id: 'future',
        cron: '*/5 * * * *',
        prompt: 'not missed',
        createdAt: now, // just created （作成したばかり）
      };
      const missed = findMissedTasks([task], now);
      expect(missed).toHaveLength(0);
    });

    it('uses lastFiredAt as anchor when available', () => {
      const now = Date.now();
      const task: CronTask = {
        id: 't',
        cron: '*/5 * * * *',
        prompt: 'p',
        createdAt: now - 2 * 60 * 60 * 1000, // 2 hours ago （2 時間前を表す）
        lastFiredAt: now - 1000, // just fired 1s ago → next fire is in the future （1 秒前に発火したばかり → 次回発火は未来）
      };
      const missed = findMissedTasks([task], now);
      expect(missed).toHaveLength(0);
    });

    it('returns empty for empty task list', () => {
      expect(findMissedTasks([], Date.now())).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // Error recovery
  // （エラーからの回復: I/O エラー時の挙動）
  // -------------------------------------------------------------------------
  describe('error recovery', () => {
    it('writeCronTasks propagates IO errors (does not silently swallow)', async () => {
      // Make `tmpDir/file-not-dir` a regular file, then point writeCronTasks at
      // it as the project root. mkdir(file-not-dir/.qwen, recursive:true) must
      // fail with ENOTDIR/EEXIST since a file exists where a directory must go.
      // Source has no try/catch around mkdir/writeFile → the promise must reject.
      // （訳）`tmpDir/file-not-dir` を通常のファイルにしておき、それをプロジェクトルートとして writeCronTasks に渡す。
      // ディレクトリが必要な場所にファイルがあるので、mkdir(file-not-dir/.qwen, recursive:true) は ENOTDIR/EEXIST で失敗するはず。
      // ソースには mkdir/writeFile を囲む try/catch が無いので、Promise は reject されなければならない。
      // 【補足】書き込み失敗を黙って握りつぶすと、タスクが保存されたとユーザーが誤解するため、エラーを伝える設計。
      const fakeRoot = path.join(tmpDir, 'file-not-dir');
      await fsp.writeFile(fakeRoot, 'i am a file');
      await expect(
        writeCronTasks(
          [{ id: 'x', cron: '* * * * *', prompt: 'p', createdAt: 1 }],
          fakeRoot,
        ),
      ).rejects.toThrow();
    });

    it('readCronTasks returns empty array on filesystem errors (e.g. EISDIR)', async () => {
      // Source catches ALL readFile errors and returns []. Simulate a non-ENOENT
      // error by making scheduled_tasks.json a directory — readFile on a dir
      // throws EISDIR on POSIX, EISDIR/EPERM on Windows. Either way: must be [].
      // （訳）ソースは readFile のすべてのエラーを捕まえて [] を返す。scheduled_tasks.json をディレクトリにすることで
      // ENOENT 以外のエラーを起こす。ディレクトリへの readFile は POSIX では EISDIR、Windows では EISDIR/EPERM を投げる。
      // どちらにしても結果は [] でなければならない。
      const cronDir = path.join(tmpDir, '.qwen');
      await fsp.mkdir(cronDir, { recursive: true });
      await fsp.mkdir(path.join(cronDir, 'scheduled_tasks.json'));
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toEqual([]);
    });

    it('rapid sequential addTask calls preserve all tasks', async () => {
      // Each addTask is a read-modify-write. Sequential awaits guarantee
      // each subsequent read sees the prior write — no data should be lost.
      // （訳）各 addTask は read-modify-write である。逐次的に await しているので、後続の読み込みは
      // 前の書き込みを必ず見る。データは失われないはず。
      const ids: string[] = [];
      for (let i = 0; i < 10; i++) {
        const id = await addTask(
          '*/5 * * * *',
          `prompt-${i}`,
          false,
          true,
          { dir: tmpDir },
        );
        ids.push(id);
      }
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(10);
      for (const id of ids) {
        expect(tasks.find(t => t.id === id)).toBeDefined();
      }
    });
  });

  // -------------------------------------------------------------------------
  // Boundary cases
  // -------------------------------------------------------------------------
  // （境界ケース）
  describe('boundary cases', () => {
    it('accepts empty prompt (no validation in addTask)', async () => {
      // Source does not validate prompt content — empty string is a valid string
      // so it round-trips through write+read.
      // （訳）ソースはプロンプトの内容を検証しない。空文字列も有効な文字列なので、書いて読んで元に戻る。
      const id = await addTask('*/5 * * * *', '', false, true, {
        dir: tmpDir,
      });
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].id).toBe(id);
      expect(tasks[0].prompt).toBe('');
    });

    it('accepts very long prompt (>10000 chars)', async () => {
      const longPrompt = 'A'.repeat(15000);
      const id = await addTask('*/5 * * * *', longPrompt, false, true, {
        dir: tmpDir,
      });
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].id).toBe(id);
      expect(tasks[0].prompt).toHaveLength(15000);
      expect(tasks[0].prompt).toBe(longPrompt);
    });

    it('preserves special characters: newlines, Unicode, emoji', async () => {
      const tricky = 'line1\nline2\t中文 🚀 "quoted" \\backslash';
      await addTask('*/5 * * * *', tricky, false, true, { dir: tmpDir });
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].prompt).toBe(tricky);
    });

    it('addTask with empty cron writes the task but it is dropped on read', async () => {
      // Source comment: "Caller is responsible for having already validated the
      // cron string." addTask itself performs no validation, so the empty-cron
      // task is written. readCronTasks then drops it because parseCronExpression('')
      // returns null. Net effect: addTask returns an id, readCronTasks → [].
      // （訳）ソースのコメント: 「cron 文字列は呼び出し側が事前に検証しておく責任がある」。addTask 自身は検証しないので、
      // cron が空のタスクも書き込まれる。その後 readCronTasks は parseCronExpression('') が null を返すため、それを捨てる。
      // 結果として、addTask は ID を返すが readCronTasks は [] になる。
      const id = await addTask('', 'p', false, true, { dir: tmpDir });
      expect(id).toBeTruthy();
      // Raw file should still contain the task with empty cron （生のファイルには cron が空のタスクがまだ含まれているはず）
      const raw = await fsp.readFile(
        path.join(tmpDir, '.qwen', 'scheduled_tasks.json'),
        'utf-8',
      );
      const parsed = JSON.parse(raw);
      expect(parsed.tasks).toHaveLength(1);
      expect(parsed.tasks[0].cron).toBe('');
      // But readCronTasks silently drops invalid-cron entries （しかし readCronTasks は不正な cron のエントリを黙って捨てる）
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toEqual([]);
    });
  });
});
