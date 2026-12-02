/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Storage,
  getCronFilePath,
  readCronTasks,
  updateCronTasks,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core';
import {
  disableTasksForSessions,
  enableTasksForSessions,
  removeTasksForSessions,
} from './scheduled-task-session-lifecycle.js';

// 【補足】このファイルの役割: packages/cli/src/serve/scheduled-task-session-lifecycle.ts の
// disable/enable/removeTasksForSessions() を、一時ディレクトリ上の実ファイル（cron タスクファイル）で検証する。
// 本番では packages/cli/src/serve/server/session-archive.ts からセッションのアーカイブ／解除／削除時に呼ばれ、
// セッションに紐付いたスケジュールタスクを無効化・再有効化・削除する。
// ファイル I/O は packages/core/src/services/cronTasksFile.ts の updateCronTasks()/readCronTasks() を本物のまま使う。

// 【補足】テスト用タスクのファクトリ。既定値に Partial<DurableCronTask>（全プロパティ省略可にした型）で
// 上書き分をスプレッド合成する。毎日 9:00 発火の繰り返しタスクが既定。
function task(over: Partial<DurableCronTask>): DurableCronTask {
  return {
    id: 't',
    cron: '0 9 * * *',
    prompt: 'p',
    recurring: true,
    createdAt: 1_700_000_000_000,
    lastFiredAt: null,
    ...over,
  };
}

describe('scheduled-task session lifecycle', () => {
  let scratch: string;
  let workspace: string;

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-lifecycle-'));
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace, { recursive: true });
    // 【補足】ランタイム保存先を一時ディレクトリに向け、実ユーザーの ~/.qwen を汚さないようにする。
    Storage.setRuntimeBaseDir(scratch);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  // 【補足】seed: タスクファイルを指定内容で初期化する。byId: 読み戻して id → タスクのオブジェクトにする。
  const seed = (tasks: DurableCronTask[]) =>
    updateCronTasks(workspace, () => tasks);
  const byId = async () =>
    Object.fromEntries((await readCronTasks(workspace)).map((t) => [t.id, t]));

  // 【補足】アーカイブ時: 指定セッションのタスクだけが enabled:false ＋ disabledByArchive:true になり、
  // 他セッションのタスクやセッション非紐付けタスクは変更されないことを確認する。
  it('disables only tasks bound to the given sessions', async () => {
    await seed([
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
      task({ id: 'c' }), // unbound （セッション非紐付け）
    ]);
    await disableTasksForSessions(workspace, ['sess-1']);
    const tasks = await byId();
    expect(tasks['a']!.enabled).toBe(false);
    expect(tasks['a']!.disabledByArchive).toBe(true); // marked for unarchive （アーカイブ解除用の印）
    expect(tasks['b']!.enabled).toBeUndefined(); // other session — untouched （別セッション ― 変更なし）
    expect(tasks['c']!.enabled).toBeUndefined(); // unbound — untouched （非紐付け ― 変更なし）
  });

  // 【補足】アーカイブ解除時: アーカイブで止めたタスクを再有効化し、フラグを消し、発火の基準時刻（anchor）を
  // 現在時刻（分単位に切り捨て）に付け直すことを確認する。繰り返しタスク a は lastFiredAt、
  // ワンショット b は createdAt と lastFiredAt の両方が付け直される。
  it('re-enables archive-disabled tasks (clears flag, resets recurring anchor)', async () => {
    await seed([
      task({
        id: 'a',
        sessionId: 'sess-1',
        enabled: false,
        disabledByArchive: true,
        recurring: true,
        lastFiredAt: 1000,
      }),
      task({
        id: 'b',
        sessionId: 'sess-1',
        enabled: false,
        disabledByArchive: true,
        recurring: false,
        lastFiredAt: 1000,
      }),
    ]);
    const now = 1_700_000_123_456;
    await enableTasksForSessions(workspace, ['sess-1'], now);
    const tasks = await byId();
    expect(tasks['a']!.enabled).toBe(true);
    expect(tasks['a']!.disabledByArchive).toBeUndefined(); // flag cleared （フラグ消去）
    expect(tasks['a']!.lastFiredAt).toBe(now - (now % 60_000)); // resumed from now （現在から再開）
    expect(tasks['b']!.enabled).toBe(true);
    // A one-shot's anchor is createdAt — re-seat it too, or unarchive fires it as
    // a missed slot and deletes it.
    // ワンショットの基準は createdAt なので、これも付け直す。そうしないとアーカイブ解除時に
    // 取りこぼした発火枠として発火され、削除されてしまう。
    expect(tasks['b']!.createdAt).toBe(now);
    expect(tasks['b']!.lastFiredAt).toBe(now - (now % 60_000));
  });

  // 【補足】ユーザー自身が無効化したタスク（disabledByArchive フラグ無し）は、アーカイブ解除で勝手に有効化されないこと。
  it('leaves a user-disabled task disabled across an unarchive (no flag)', async () => {
    // Task the user disabled themselves — enabled:false but NOT disabledByArchive.
    // ユーザー自身が無効化したタスク ― enabled:false だが disabledByArchive ではない。
    await seed([
      task({ id: 'a', sessionId: 'sess-1', enabled: false, recurring: true }),
    ]);
    await enableTasksForSessions(workspace, ['sess-1'], 1_700_000_123_456);
    expect((await byId())['a']!.enabled).toBe(false); // stays disabled （無効のまま）
  });

  // 【補足】セッション削除時: 指定セッションのタスクだけが削除されること。
  it('removes only tasks bound to the given sessions', async () => {
    await seed([
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
      task({ id: 'c' }), // unbound （セッション非紐付け）
    ]);
    await removeTasksForSessions(workspace, ['sess-1']);
    expect(Object.keys(await byId()).sort()).toEqual(['b', 'c']);
  });

  // 【補足】削除時に記録される「削除世代（deletion generation）」の墓標（tombstone）を検証する。
  // 削除 ID は `[sessionId, taskId]` の JSON（所有者付きキー）。世代番号はファイル全体で単調増加する
  // カウンター（watermark）から 1 つずつ払い出されるため、a=1、b=2、削除されていない c=0（未記録）になる。
  // updateCronTasks の observeDeletionIds/onDeletionGenerations で記録済みの世代を読み出して確認している。
  // 墓標は、削除と並行して古いタスクが書き戻される競合で、削除済みタスクが復活するのを防ぐために使われる。
  it('advances owner deletion generations only for removed tasks', async () => {
    await seed([
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-1', recurring: false }),
      task({ id: 'c', sessionId: 'sess-2' }),
    ]);

    await removeTasksForSessions(workspace, ['sess-1']);

    let generations = new Map<string, number>();
    const ownerKey = (id: string) => JSON.stringify(['sess-1', id]);
    await updateCronTasks(workspace, (tasks) => tasks, {
      observeDeletionIds: [ownerKey('a'), ownerKey('b'), ownerKey('c')],
      onDeletionGenerations: (observed) => {
        generations = new Map(observed);
      },
    });
    expect(generations).toEqual(
      new Map([
        [ownerKey('a'), 1],
        [ownerKey('b'), 2],
        [ownerKey('c'), 0],
      ]),
    );
    expect(Object.keys(await byId())).toEqual(['c']);
  });

  // 【補足】別セッションに同じ id 'shared' のタスクがある場合、所有者無しの素の ID 'shared' には墓標を
  // 記録しない（世代 0）ことを確認する。素の ID に記録すると、sess-2 側の同名タスクまで削除済み扱いに
  // なりかねないため。所有者付きキー（世代 1）とセッション単位の 'session:sess-1'（世代 2）だけが記録される。
  it('does not expose a same-id sibling to a bare deletion tombstone', async () => {
    await seed([
      task({ id: 'shared', sessionId: 'sess-1' }),
      task({ id: 'shared', sessionId: 'sess-2' }),
    ]);
    await removeTasksForSessions(workspace, ['sess-1']);

    let generations = new Map<string, number>();
    const ownerKey = JSON.stringify(['sess-1', 'shared']);
    await updateCronTasks(workspace, (tasks) => tasks, {
      observeDeletionIds: [
        'shared',
        ownerKey,
        'session:sess-1',
        'session:sess-2',
      ],
      onDeletionGenerations: (observed) => {
        generations = new Map(observed);
      },
    });
    expect(generations).toEqual(
      new Map([
        ['shared', 0],
        [ownerKey, 1],
        ['session:sess-1', 2],
        ['session:sess-2', 0],
      ]),
    );
  });

  // 【補足】該当タスクが無いセッション ID に対しては、3 関数いずれもタスクを変更しないこと。
  it('is a no-op when nothing matches (no write, ordinary sessions untouched)', async () => {
    await seed([task({ id: 'a', sessionId: 'sess-1' })]);
    await disableTasksForSessions(workspace, ['unrelated']);
    await removeTasksForSessions(workspace, ['unrelated']);
    await enableTasksForSessions(workspace, ['unrelated']);
    const tasks = await byId();
    expect(Object.keys(tasks)).toEqual(['a']);
    expect(tasks['a']!.enabled).toBeUndefined();
  });

  // 【補足】タスクファイルは存在するがタスクが空（ワンショット実行中で一時的にファイルから消えている状況を想定）
  // でも、セッション単位の墓標 'session:sess-1' は記録されることを確認する。これにより実行完了後に
  // ワンショットが書き戻されても、削除済みセッションのタスクとして扱える。
  it('records session deletion even while its one-shot task is consumed', async () => {
    await seed([]);

    await removeTasksForSessions(workspace, ['sess-1']);

    let generations = new Map<string, number>();
    await updateCronTasks(workspace, (tasks) => tasks, {
      observeDeletionIds: ['session:sess-1', 'session:sess-2'],
      onDeletionGenerations: (observed) => {
        generations = new Map(observed);
      },
    });
    expect(generations).toEqual(
      new Map([
        ['session:sess-1', 1],
        ['session:sess-2', 0],
      ]),
    );
    expect(await readCronTasks(workspace)).toEqual([]);
  });

  // 【補足】タスクファイルのディレクトリが存在しない状態で無関係なセッションを削除しても、
  // ディレクトリが作られない（墓標のためだけにストレージを作らない）ことを確認する。
  it('does not create task storage when deleting an unrelated session', async () => {
    const directory = path.dirname(getCronFilePath(workspace));
    await expect(fsp.access(directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    await removeTasksForSessions(workspace, ['unrelated']);

    await expect(fsp.access(directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】空のセッション ID 配列では早期 return し、何も変更しないこと。
  it('empty session id list is a no-op', async () => {
    await seed([task({ id: 'a', sessionId: 'sess-1' })]);
    await disableTasksForSessions(workspace, []);
    await removeTasksForSessions(workspace, []);
    await enableTasksForSessions(workspace, []);
    expect(Object.keys(await byId())).toEqual(['a']);
  });

  // 【補足】assertCanCommit フック（書き込み直前に「まだコミットしてよいか」を確認する）が例外を投げたら、
  // その例外で reject され、タスクファイルは変更されないことを確認する。ランタイムの世代が閉じられた
  // （デーモン停止・切替など）後に古い処理が書き込むのを防ぐため。
  it('checks the runtime generation at the task-store commit point', async () => {
    await seed([task({ id: 'a', sessionId: 'sess-1' })]);
    const generationClosed = new Error('generation closed');

    await expect(
      disableTasksForSessions(workspace, ['sess-1'], {
        assertCanCommit: () => {
          throw generationClosed;
        },
      }),
    ).rejects.toBe(generationClosed);
    expect((await byId())['a']!.enabled).toBeUndefined();
  });
});
