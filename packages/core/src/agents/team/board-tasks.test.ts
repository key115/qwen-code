/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: board-tasks.ts（チームエージェント間で作業を分担するタスクボードの
// 「タスク」レコード: 作成 → claim（担当を引き受け in_progress）→ complete の状態遷移と保存）の単体テスト。
// タスクは ~/.qwen 配下のボードごとのディレクトリに 1 件 1 JSON ファイルで置かれ、複数プロセスが
// 同時に操作し得るため、並行性（ID 衝突、同時 claim の排他）とファイルシステムの安全性を重点的に検証する。
// 本体の利用元: packages/cli/src/commands/board.ts（packages/core/src/board.ts サブパス経由）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claimBoardTask,
  completeBoardTask,
  createBoardTask,
  listBoardTasks,
  pruneBoardTasks,
} from './board-tasks.js';
import { getCollectionDir } from './board-lock.js';

// 【補足】Storage.getGlobalQwenDir をテスト用一時ディレクトリに差し替える部分モック（asks.test.ts と同じ手法）。
vi.mock('../../config/storage.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../config/storage.js')>();
  let globalDir = '';
  return {
    ...original,
    Storage: {
      ...original.Storage,
      getGlobalQwenDir: () => globalDir,
      __setMockGlobalDir: (dir: string) => {
        globalDir = dir;
      },
    },
  };
});

import { Storage } from '../../config/storage.js';

function setGlobalDir(dir: string): void {
  (
    Storage as unknown as { __setMockGlobalDir: (value: string) => void }
  ).__setMockGlobalDir(dir);
}

describe('board tasks', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-tasks-'));
    setGlobalDir(tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】検証内容: 40 件を Promise.all で同時に作成しても ID が重複せず、すべて
  // `t-` + UUID 形式であること。Set のサイズで一意性を確認している。
  it('creates collision-resistant ids concurrently', async () => {
    const tasks = await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        createBoardTask({
          board: 'demo',
          createdBy: 'author',
          subject: `task ${index}`,
        }),
      ),
    );
    expect(new Set(tasks.map((task) => task.id)).size).toBe(40);
    expect(tasks.every((task) => /^t-[0-9a-f-]{36}$/.test(task.id))).toBe(true);
  });

  // 【補足】検証内容: 未 claim（pending）のタスクは完了できず、claim した担当者が complete すると
  // status が completed になり、完了メモ (notes) が記録されること。
  it('requires ownership before completion', async () => {
    const task = await createBoardTask({
      board: 'demo',
      createdBy: 'author',
      subject: 'check api',
    });
    await expect(completeBoardTask('demo', task.id, 'other')).rejects.toThrow(
      'not in progress',
    );
    await claimBoardTask('demo', task.id, 'worker');
    const completed = await completeBoardTask(
      'demo',
      task.id,
      'worker',
      'done',
    );
    expect(completed.status).toBe('completed');
    expect(completed.notes).toEqual(['done']);
  });

  // 【補足】検証内容: 8 つの claim を同時に走らせたとき、成功は 1 件だけで残り 7 件は
  // 「already claimed by」で拒否されること。Promise.allSettled は全 Promise の成否を待って
  // { status: 'fulfilled' | 'rejected', ... } の配列で返す（1 件の失敗で全体が reject される Promise.all と異なる）。
  // flatMap で成功分・失敗分をそれぞれ抽出している。
  it('gives a contended task to exactly one concurrent claimant', async () => {
    const task = await createBoardTask({
      board: 'demo',
      createdBy: 'author',
      subject: 'contended',
    });
    // Every claimant races for the same pending task. Without the
    // `already claimed by` guard each serialized writer re-reads an
    // in_progress record and overwrites its owner, so all eight "win" and the
    // board hands the same work to eight agents.
    //
    // 日本語
    // 全ての取得側が、同じ未着手のタスクを同時に引き受けようとします。
    // already claimed by の検査がなければ、直列に処理する各書き込みが
    // in_progress のレコードを読み直して所有者を上書きし、八件全てが成功したと判断します。
    // その結果、同じ作業を八件のエージェントに割り当てます。
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        claimBoardTask('demo', task.id, `worker-${index}`),
      ),
    );
    const winners = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    const rejections = results.flatMap((result) =>
      result.status === 'rejected' ? [String(result.reason)] : [],
    );
    expect(winners).toHaveLength(1);
    expect(rejections).toHaveLength(7);
    expect(
      rejections.every((reason) => reason.includes('already claimed by')),
    ).toBe(true);
    await expect(listBoardTasks('demo')).resolves.toMatchObject([
      { id: task.id, status: 'in_progress', owner: winners[0]?.owner },
    ]);
  });

  // 【補足】検証内容: 一覧取得の分割読み込み（READ_BATCH_SIZE 単位）の境界で、取りこぼしや重複が無いこと。
  // 1 バッチより多い 70 件を作り、件数と ID 集合が一致することを確認する。
  it('lists every record on a board larger than one read batch', async () => {
    // `listBoardTasks` reads in bounded batches so a large board cannot exhaust
    // the process fd budget; a batch loop that drops or double-counts a slice
    // shows up here as a short listing.
    //
    // 日本語
    // listBoardTasks は件数を制限して分割読み込みするため、大きなボードでも
    // プロセスのファイル記述子を使い切りません。分割処理で一部を読み落としたり、二重に数えたりすると、
    // このテストで一覧の件数のずれを検出します。
    const total = 70;
    const created = await Promise.all(
      Array.from({ length: total }, (_, index) =>
        createBoardTask({
          board: 'demo',
          createdBy: 'author',
          subject: `task ${index}`,
        }),
      ),
    );
    const listed = await listBoardTasks('demo');
    expect(listed).toHaveLength(total);
    expect(new Set(listed.map((task) => task.id)).size).toBe(total);
    expect(new Set(created.map((task) => task.id)).size).toBe(total);
    for (const task of created) {
      expect(listed.map((entry) => entry.id)).toContain(task.id);
    }
  });

  // 【補足】検証内容: Sprint / sprint / SPRINT が同じボードとして扱われ、ディスク上のディレクトリ名は
  // 小文字の 'sprint' 1 つだけになること。ファイルシステムによる大文字小文字の扱いの違いを吸収する。
  it('treats board names that differ only by case as one board', async () => {
    // APFS and NTFS fold case, ext4 does not, so the storage layer folds it
    // itself: the same board name has to mean the same board everywhere.
    //
    // 日本語
    // APFS と NTFS は大文字小文字を区別せず、ext4 は区別するので、
    // ストレージ層で小文字に統一し、どの環境でも同じ名前が同じボードを指すようにします。
    const task = await createBoardTask({
      board: 'Sprint',
      createdBy: 'author',
      subject: 'shared',
    });
    await expect(listBoardTasks('sprint')).resolves.toMatchObject([
      { id: task.id },
    ]);
    await expect(
      claimBoardTask('sprint', task.id, 'worker'),
    ).resolves.toMatchObject({ owner: 'worker' });
    await expect(listBoardTasks('SPRINT')).resolves.toMatchObject([
      { owner: 'worker' },
    ]);
    const boardsRoot = path.resolve(
      getCollectionDir('Sprint', 'tasks'),
      '..',
      '..',
    );
    await expect(fs.readdir(boardsRoot)).resolves.toEqual(['sprint']);
  });

  // 【補足】検証内容: 壊れた JSON や空オブジェクトのファイルがあっても、一覧は正常なタスクを返すこと。
  // 壊れたタスクを直接 claim しようとすると JSON エラーになり、元のファイル内容は上書きされずに残ること
  // （他プロセスのデータを勝手に修復・破壊しない）。
  it('skips a malformed foreign record without hiding healthy work', async () => {
    await createBoardTask({
      board: 'demo',
      createdBy: 'author',
      subject: 'healthy',
    });
    const malformedId = 't-00000000-0000-4000-8000-000000000000';
    const malformedPath = path.join(
      getCollectionDir('demo', 'tasks'),
      `${malformedId}.json`,
    );
    await fs.writeFile(malformedPath, '{broken');
    // A valid UUIDv4 filename so this record reaches content validation
    // (all-zero names are rejected by the filename filter before parsing).
    //
    // 日本語
    // 内容の検証まで進むよう、このレコードのファイル名には有効な UUIDv4 を使います。
    // 全ての桁が 0 の名前は、解析前のファイル名の検査で除かれます。
    await fs.writeFile(
      path.join(
        getCollectionDir('demo', 'tasks'),
        't-00000000-0000-4000-8000-000000000001.json',
      ),
      '{}',
    );
    await expect(listBoardTasks('demo')).resolves.toMatchObject([
      { subject: 'healthy' },
    ]);
    await expect(claimBoardTask('demo', malformedId, 'worker')).rejects.toThrow(
      'JSON',
    );
    await expect(fs.readFile(malformedPath, 'utf8')).resolves.toBe('{broken');
  });

  // 【補足】検証内容: 空文字の担当者名は「Invalid actor name」で拒否。ファイル名と中身の id が
  // 食い違うレコードは一覧から除外され、claim は拒否され、ファイルは書き換えられないこと。
  it('rejects empty owners and records whose id does not match the filename', async () => {
    await expect(
      createBoardTask({
        board: 'demo',
        createdBy: 'author',
        subject: 'empty owner',
        owner: '',
      }),
    ).rejects.toThrow('Invalid actor name');

    const first = await createBoardTask({
      board: 'demo',
      createdBy: 'author',
      subject: 'first',
    });
    const second = await createBoardTask({
      board: 'demo',
      createdBy: 'author',
      subject: 'second',
    });
    const firstPath = path.join(
      getCollectionDir('demo', 'tasks'),
      `${first.id}.json`,
    );
    await fs.writeFile(firstPath, JSON.stringify({ ...first, id: second.id }));
    await expect(listBoardTasks('demo')).resolves.toMatchObject([
      { subject: 'second' },
    ]);
    await expect(claimBoardTask('demo', first.id, 'worker')).rejects.toThrow(
      'does not match its filename',
    );
    await expect(fs.readFile(firstPath, 'utf8')).resolves.toContain(second.id);
  });

  // 【補足】検証内容: ボードのディレクトリは 0700、タスクファイルは 0600（所有者のみアクセス可）で作られること。
  // Windows には POSIX パーミッションが無いため早期 return でスキップする。
  it('creates private directories and files', async () => {
    const task = await createBoardTask({
      board: 'demo',
      createdBy: 'author',
      subject: 'private',
    });
    if (process.platform === 'win32') return;
    const dir = getCollectionDir('demo', 'tasks');
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    expect(
      (await fs.stat(path.join(dir, `${task.id}.json`))).mode & 0o777,
    ).toBe(0o600);
  });

  // 【補足】検証内容: パストラバーサル (`../escape`)、Windows の予約デバイス名 (`con`)、
  // 末尾ドット（Windows で問題になる）といった危険なボード名を「Invalid board name」で拒否すること。
  it('rejects unsafe board directory names', async () => {
    for (const board of ['../escape', 'con', 'trailing.']) {
      await expect(
        createBoardTask({ board, createdBy: 'author', subject: 'unsafe' }),
      ).rejects.toThrow('Invalid board name');
    }
  });

  // 【補足】検証内容: 整理 (pruneBoardTasks) は completed のタスクだけを、updatedAt からの経過時間で
  // 判定して削除すること。pending / in_progress は期限に関係なく残る。
  // 第 3 引数は「現在時刻」の注入で、時刻を固定してテストを決定的にしている。
  it('prunes only completed tasks, keyed on updatedAt', async () => {
    const done = await createBoardTask({
      board: 'demo',
      createdBy: 'author',
      subject: 'done',
    });
    const pending = await createBoardTask({
      board: 'demo',
      createdBy: 'author',
      subject: 'pending',
    });
    const claimed = await createBoardTask({
      board: 'demo',
      createdBy: 'author',
      subject: 'claimed',
    });
    await claimBoardTask('demo', done.id, 'worker');
    await completeBoardTask('demo', done.id, 'worker');
    await claimBoardTask('demo', claimed.id, 'worker');

    // Nothing is old enough yet.
    //
    // 日本語
    // まだ保持期間を過ぎた項目はありません。
    const completed = (await listBoardTasks('demo')).find(
      (task) => task.id === done.id,
    );
    expect(completed?.status).toBe('completed');
    await expect(pruneBoardTasks('demo', 60_000)).resolves.toEqual([]);

    // Past the window: only the completed task goes.
    //
    // 日本語
    // 保持期間を過ぎると、完了済みのタスクだけを削除します。
    await expect(
      pruneBoardTasks('demo', 0, (completed?.updatedAt ?? 0) + 1),
    ).resolves.toEqual([done.id]);
    const remaining = await listBoardTasks('demo');
    expect(remaining.map((task) => task.id).sort()).toEqual(
      [pending.id, claimed.id].sort(),
    );
  });
});
