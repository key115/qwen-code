import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CronDeleteTool } from './cron-delete.js';
import { CronScheduler } from '../services/cronScheduler.js';
import {
  getCronFilePath,
  readCronTasks,
  writeCronTasks,
} from '../services/cronTasksFile.js';
import { Storage } from '../config/storage.js';

// 【補足】このファイルの役割: cron_delete ツール（cron-delete.ts）の単体テスト。
// 本物の CronScheduler と一時ディレクトリ上の永続タスクファイルを使い、
// - セッション限定ジョブ・起床予約（wakeup）・ディスク上だけにある永続ジョブを削除できること
// - 永続ジョブは「所有セッション」単位で区別されるため、同じ ID が複数ある・読み込みに失敗した等で
//   所有者を特定できない場合は削除を拒否すること
// - ファイル読み込みと削除の間に別プロセス（別セッション）が同じ ID を書いた場合に、
//   その新しいタスクを誤って消さないこと（競合状態 race condition の検証）
// を確認する。並行実行を再現するため、Promise を手動で解決するゲートで処理の途中に割り込んでいる。

// 【補足】vi.hoisted() はモック定義（vi.mock）より先に評価される変数を作る。vi.mock はファイル先頭へ
// 巻き上げられる（hoist）ため、通常の const では初期化前に参照してしまうから。
// - readFailure.current: 次の readCronTasks() 呼び出しを 1 回だけ失敗させるエラー
// - readGate.entered: 次の readCronTasks() が読み終えた時点で呼ばれる通知関数
// - readGate.pending: 次の readCronTasks() が結果を返す前に待たされる Promise（テスト側が解決するまで止まる）
const readFailure = vi.hoisted(() => ({ current: null as Error | null }));
const readGate = vi.hoisted(() => ({
  pending: null as Promise<void> | null,
  entered: null as (() => void) | null,
}));
// 【補足】cronTasksFile.js を部分モックする。importOriginal() で本物のモジュールを取り込み、
// readCronTasks だけを「本物で読んだ後に上記のゲート・失敗注入を挟む」版に差し替える。
// これにより「読み込み直後・削除前」のタイミングで他者がファイルを書き換える状況を作れる。
vi.mock('../services/cronTasksFile.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../services/cronTasksFile.js')>();
  return {
    ...actual,
    readCronTasks: async (projectRoot: string) => {
      const tasks = await actual.readCronTasks(projectRoot);
      if (readGate.entered) {
        const entered = readGate.entered;
        readGate.entered = null;
        entered();
      }
      if (readGate.pending) {
        const pending = readGate.pending;
        readGate.pending = null;
        await pending;
      }
      const failure = readFailure.current;
      readFailure.current = null;
      if (failure) throw failure;
      return tasks;
    },
  };
});

// 【補足】CronDeleteTool が使う Config メソッドだけのスタブ。_scheduler はテストから直接操作するために公開する。
function makeConfig(projectRoot: string) {
  const scheduler = new CronScheduler(projectRoot);
  return {
    getCronScheduler: () => scheduler,
    getProjectRoot: () => projectRoot,
    _scheduler: scheduler,
  } as unknown as import('../config/config.js').Config & {
    _scheduler: CronScheduler;
  };
}

describe('CronDeleteTool', () => {
  let tmpDir: string;
  let config: ReturnType<typeof makeConfig>;
  let tool: CronDeleteTool;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cron-delete-test-'));
    // Durable tasks live under the user runtime dir, not the tree.
    // 永続タスクはプロジェクトのツリー内ではなくユーザーのランタイムディレクトリ配下に置かれるので、
    // その基準を一時ディレクトリに向ける。
    Storage.setRuntimeBaseDir(tmpDir);
    config = makeConfig(tmpDir);
    tool = new CronDeleteTool(config);
  });

  afterEach(async () => {
    // 【補足】モック用の共有状態はテスト間で持ち越さないよう毎回リセットし、スケジューラのタイマーも止める。
    readGate.pending = null;
    readGate.entered = null;
    readFailure.current = null;
    config._scheduler.destroy();
    Storage.setRuntimeBaseDir(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('has the correct name', () => {
    expect(tool.name).toBe('cron_delete');
  });

  it('deletes an existing job', async () => {
    const job = config._scheduler.create('*/1 * * * *', 'test', true);

    const invocation = tool.build({ id: job.id });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Cancelled job');
    expect(config._scheduler.list()).toHaveLength(0);
  });

  // 【補足】LoopWakeup で予約した起床（scheduleWakeup）も同じ cron_delete で取り消せることを確認する。
  it('deletes a pending wakeup', async () => {
    const wakeup = config._scheduler.scheduleWakeup(300, 'continue loop');

    const invocation = tool.build({ id: wakeup.id });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain(`Cancelled job ${wakeup.id}`);
    expect(config._scheduler.sessionSize).toBe(0);
  });

  // 【補足】永続タスクファイルが壊れていて読めなくても、メモリ上にしかないセッション限定ジョブや起床は
  // 削除できることを確認する。ファイルの破損で無関係なジョブまで消せなくなるのを防ぐ。
  it('cancels session jobs and wakeups when the durable file is corrupt', async () => {
    const cronFile = getCronFilePath(tmpDir);
    await fs.mkdir(path.dirname(cronFile), { recursive: true });
    await fs.writeFile(cronFile, '{invalid json', 'utf8');
    const job = config._scheduler.create('*/1 * * * *', 'test', true);
    const wakeup = config._scheduler.scheduleWakeup(300, 'continue loop');

    const cronResult = await tool
      .build({ id: job.id })
      .execute(new AbortController().signal);
    const wakeupResult = await tool
      .build({ id: wakeup.id })
      .execute(new AbortController().signal);

    expect(cronResult.error).toBeUndefined();
    expect(wakeupResult.error).toBeUndefined();
    expect(config._scheduler.sessionSize).toBe(0);
  });

  // 【補足】同じ ID の永続タスクが 2 件（owner-a 所有と未束縛）あり、メモリにも読み込まれている状態で
  // ファイル読み込みが一時的に失敗した場合、所有者を判断できないので削除せずエラーを返すことを確認する。
  // 推測で消すと別セッションのタスクを消してしまう恐れがある。
  it('refuses an ambiguous durable delete when its read fails once', async () => {
    const original = {
      id: 'shared-on-read-failure',
      cron: '0 */2 * * *',
      prompt: 'preserve owner',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
    };
    const tasks = [
      { ...original, sessionId: 'owner-a' },
      { ...original, prompt: 'preserve unbound' },
    ];
    await writeCronTasks(tmpDir, tasks);
    await config._scheduler.enableDurable('owner-b');
    expect(config._scheduler.list()).toHaveLength(2);
    readFailure.current = new Error('transient durable read failure');

    const result = await tool
      .build({ id: original.id })
      .execute(new AbortController().signal);

    expect(await readCronTasks(tmpDir)).toEqual(tasks);
    expect(result.error?.message).toContain('transient durable read failure');
  });

  // 【補足】競合状態の検証その 1: ファイルを読んだ時点では該当 ID が無く（空）、scheduler.delete() の
  // 実行中に別の所有者が同じ ID のタスクを書き込んだケース。後から現れたタスクは消さず「not found」を返す。
  // releaseDelete で delete() の完了タイミングをテストが制御している（`!:` は「後で必ず代入される」という
  // 明確代入アサーション definite assignment assertion）。
  it('does not delete a later durable record from a different owner after an empty read', async () => {
    let releaseDelete!: (deleted: boolean) => void;
    const pendingDelete = new Promise<boolean>((resolve) => {
      releaseDelete = resolve;
    });
    vi.spyOn(config._scheduler, 'delete').mockReturnValue(pendingDelete);
    const running = tool
      .build({ id: 'arrived-after-read' })
      .execute(new AbortController().signal);
    await vi.waitFor(() => {
      expect(config._scheduler.delete).toHaveBeenCalledOnce();
    });
    const later = {
      id: 'arrived-after-read',
      cron: '0 */2 * * *',
      prompt: 'preserve the separate owner',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
      sessionId: 'later-owner',
    };
    try {
      await writeCronTasks(tmpDir, [later]);
    } finally {
      releaseDelete(false);
    }
    const result = await running;

    expect(await readCronTasks(tmpDir)).toEqual([later]);
    expect(result.error?.message).toContain('not found');
    expect(result.llmContent).not.toContain('Cancelled job');
  });

  // 【補足】競合状態の検証その 2: メモリ上には古い（stale）未束縛ジョブが残っているが、ファイルからは
  // 消えている状態で削除を開始し、その途中で同じ ID の新しい未束縛タスクがファイルに書かれたケース。
  // 古いメモリ上の情報を根拠に新しいタスクを消してはならず、ファイルの中身はバイト単位で変わらないこと、
  // 結果は「not found」であることを確認する。
  // 手順: (1) 永続ジョブを作る (2) ファイルを空にする (3) delete() を途中で止める
  //       (4) 新しいタスクを書く (5) delete() を再開 (6) ファイルが変わっていないことを検証
  it('does not let a stale unbound runtime delete a newly written unbound task', async () => {
    const stale = await config._scheduler.createDurable(
      '* * * * *',
      'stale unbound',
      true,
    );
    const persistedStale = (await readCronTasks(tmpDir)).find(
      (task) => task.id === stale.id,
    );
    expect(persistedStale).toBeDefined();
    await writeCronTasks(tmpDir, []);
    let notifyDelete!: () => void;
    let releaseDelete!: () => void;
    const deleteEntered = new Promise<void>((resolve) => {
      notifyDelete = resolve;
    });
    const beforeDelete = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const deleteFromRuntime = config._scheduler.delete.bind(config._scheduler);
    vi.spyOn(config._scheduler, 'delete').mockImplementation(
      async (...args) => {
        notifyDelete();
        await beforeDelete;
        return deleteFromRuntime(...args);
      },
    );
    const running = tool
      .build({ id: stale.id })
      .execute(new AbortController().signal);
    await deleteEntered;
    const later = {
      ...persistedStale!,
      prompt: 'new unbound after empty read',
    };
    await writeCronTasks(tmpDir, [later]);
    const bytesBeforeRelease = await fs.readFile(
      getCronFilePath(tmpDir),
      'utf8',
    );
    releaseDelete();

    const result = await running;

    expect(result.error?.message).toContain('not found');
    expect(result.llmContent).not.toContain('Cancelled job');
    expect(config._scheduler.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: stale.id, durable: true }),
      ]),
    );
    expect(await fs.readFile(getCronFilePath(tmpDir), 'utf8')).toBe(
      bytesBeforeRelease,
    );
    expect(await readCronTasks(tmpDir)).toEqual([later]);
  });

  // 【補足】競合状態の検証その 3: 別のスケジューラ（watcher = 他のセッションに相当）がファイル監視で
  // 新しいタスクを取り込んだ後でも、空の読み込み結果を根拠に削除しないことを確認する。
  // readGate で readCronTasks() を読み込み直後に止め、その間に新タスクを書いて watcher に取り込ませる。
  // 後半では対照実験として、通常の（競合の無い）明示的削除なら正しく削除され、watcher からも消えることを確かめる。
  it('does not cancel a durable installed by a watcher after an empty read', async () => {
    const stale = await config._scheduler.createDurable(
      '* * * * *',
      'stale unbound before empty read',
      true,
    );
    const persistedStale = (await readCronTasks(tmpDir)).find(
      (task) => task.id === stale.id,
    )!;
    await writeCronTasks(tmpDir, []);
    const watcher = new CronScheduler(tmpDir);
    await watcher.enableDurable('watching-owner');
    const later = {
      ...persistedStale,
      prompt: 'new unbound installed by the watcher',
    };
    let notifyRead!: () => void;
    let releaseRead!: () => void;
    const deleteEntered = new Promise<void>((resolve) => {
      notifyRead = resolve;
    });
    const beforeDelete = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    readGate.entered = notifyRead;
    readGate.pending = beforeDelete;
    const running = tool
      .build({ id: stale.id })
      .execute(new AbortController().signal);

    try {
      await deleteEntered;
      await writeCronTasks(tmpDir, [later]);
      await vi.waitFor(
        () => {
          expect(watcher.list()).toEqual([
            expect.objectContaining({
              id: stale.id,
              prompt: later.prompt,
              durable: true,
            }),
          ]);
        },
        { timeout: 5000, interval: 10 },
      );
      const bytesBeforeDelete = await fs.readFile(
        getCronFilePath(tmpDir),
        'utf8',
      );
      releaseRead();
      const result = await running;

      expect(result.error?.message).toContain('not found');
      expect(result.llmContent).not.toContain('Cancelled job');
      expect(watcher.list()).toEqual([
        expect.objectContaining({
          id: stale.id,
          prompt: later.prompt,
          durable: true,
        }),
      ]);
      expect(await fs.readFile(getCronFilePath(tmpDir), 'utf8')).toBe(
        bytesBeforeDelete,
      );
      expect(await readCronTasks(tmpDir)).toEqual([later]);

      const normalDeletion = {
        ...later,
        prompt: 'ordinary explicit durable deletion',
      };
      await writeCronTasks(tmpDir, [normalDeletion]);
      await vi.waitFor(() => {
        expect(watcher.list()).toEqual([
          expect.objectContaining({
            id: stale.id,
            prompt: normalDeletion.prompt,
            durable: true,
          }),
        ]);
      });
      const directDelete = config._scheduler.delete.bind(config._scheduler);
      const deleteSpy = vi.spyOn(config._scheduler, 'delete');
      deleteSpy.mockImplementation((...args) => directDelete(...args));
      try {
        const ordinary = await tool
          .build({ id: stale.id })
          .execute(new AbortController().signal);
        expect(deleteSpy).toHaveBeenCalledExactlyOnceWith(stale.id, null);
        expect(ordinary.error).toBeUndefined();
        expect(ordinary.llmContent).toBe(`Cancelled job ${stale.id}.`);
        expect(await readCronTasks(tmpDir)).toEqual([]);
        await vi.waitFor(() => {
          expect(watcher.list()).toEqual([]);
        });
      } finally {
        deleteSpy.mockRestore();
      }
    } finally {
      releaseRead();
      await running;
      await watcher.stop();
    }
  });

  it('returns error for non-existent job', async () => {
    const invocation = tool.build({ id: 'nonexist' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('not found');
  });

  it('deletes a durable job that exists only on disk', async () => {
    // Headless situation: the task is on disk but this scheduler never
    // called enableDurable, so scheduler.delete() does not know the id.
    // ヘッドレス（非対話）の状況: タスクはディスク上にあるが、このスケジューラは enableDurable を
    // 呼んでいないので scheduler.delete() はその ID を知らない。それでもファイルから削除できることを確認する。
    await writeCronTasks(tmpDir, [
      {
        id: 'todelete1',
        cron: '0 */2 * * *',
        prompt: 'check deploy',
        recurring: true,
        createdAt: Date.now(),
        lastFiredAt: null,
      },
    ]);

    const invocation = tool.build({ id: 'todelete1' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Cancelled job todelete1');
    expect(await readCronTasks(tmpDir)).toEqual([]);
  });

  // 【補足】一致する永続タスクが 1 件だけなら、その所有セッション ID を removeDurable() に渡し、
  // 別セッション（session-b）のタスクは残すことを確認する。
  it('passes the matched owner sessionId to removeDurable for a single bound durable match', async () => {
    const owned = {
      id: 'owned-1',
      cron: '0 */2 * * *',
      prompt: 'owned durable task',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
      sessionId: 'session-a',
    };
    const sibling = {
      id: 'other-2',
      cron: '0 */3 * * *',
      prompt: 'sibling durable task',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
      sessionId: 'session-b',
    };
    await writeCronTasks(tmpDir, [owned, sibling]);
    const removeDurableSpy = vi.spyOn(config._scheduler, 'removeDurable');

    try {
      const result = await tool
        .build({ id: owned.id })
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain(`Cancelled job ${owned.id}`);
      expect(removeDurableSpy).toHaveBeenCalledExactlyOnceWith(
        owned.id,
        'session-a',
      );
      expect(await readCronTasks(tmpDir)).toEqual([sibling]);
    } finally {
      removeDurableSpy.mockRestore();
    }
  });

  // 【補足】同じ ID が複数の所有者（未束縛・session-a・session-b）に存在する場合は曖昧（ambiguous）として拒否し、
  // ファイルを一切変更しないことを確認する。
  it('refuses an ambiguous same-id durable delete', async () => {
    const original = {
      id: 'shared',
      cron: '0 */2 * * *',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
    };
    const tasks = [
      { ...original, prompt: 'unbound' },
      { ...original, prompt: 'owned', sessionId: 'session-a' },
      { ...original, prompt: 'other owner', sessionId: 'session-b' },
    ];
    await writeCronTasks(tmpDir, tasks);

    const result = await tool
      .build({ id: 'shared' })
      .execute(new AbortController().signal);

    expect(result.error?.message).toContain('ambiguous');
    expect(await readCronTasks(tmpDir)).toEqual(tasks);
  });

  it('validates required params', () => {
    expect(() => tool.build({} as never)).toThrow();
  });

  // 【補足】ディスク書き込みに失敗した場合は「Failed to cancel」を返し、キャンセル済みとは報告しない
  // （スケジューラ側でジョブは復元されるため、成功と伝えるとモデルが誤解する）。
  it('reports failure when durable removal cannot persist', async () => {
    const job = config._scheduler.create('*/1 * * * *', 'durable', true);
    vi.spyOn(config._scheduler, 'delete').mockRejectedValue(
      new Error('disk unavailable'),
    );

    const invocation = tool.build({ id: job.id });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error?.message).toContain('Failed to cancel');
    expect(result.llmContent).toContain('disk unavailable');
  });
});
