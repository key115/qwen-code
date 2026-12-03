/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ManagedToolFileHistory（managed-tool-file-history.ts）の単体テスト。
// このクラスは Managed Runtime（サーバー側でホストされるワークスペース）で、ツールがファイルを書き換える前の
// バックアップ（スナップショット）をプロンプト（ターン）単位で記録する FileHistoryService を包み、
//   - 全操作を run() / checkpoint() で直列化する（同時に走らせない）
//   - スナップショットが変わるたびに revision を増やし、外部へ JSON 化できる状態（state()）を提供する
//   - 保存済みスナップショットからの復元（コンストラクタ第 3 引数）と巻き戻し（rewind）を扱う
// 主な利用元: packages/cli/src/serve/managed-runtime-file-history.ts。
// テストは本物の一時ディレクトリと本物の FileHistoryService を使い、Storage（バックアップ保存先）だけをモックする。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileHistoryService,
  type SerializedFileHistorySnapshot,
} from '../services/fileHistoryService.js';
import { ManagedToolFileHistory } from './managed-tool-file-history.js';
import { managedToolDigest } from './managed-tool-protocol.js';

// 【補足】vi.hoisted でモック関数を vi.mock より先に作る（vi.mock はファイル先頭へ巻き上げられるため、
// 普通の const だとファクトリ実行時にまだ初期化されていない）。
// Storage.getGlobalQwenDir（通常は ~/.qwen）を一時ディレクトリに差し替え、バックアップを実環境に書かないようにする。
const storageDir = vi.hoisted(() => vi.fn());
vi.mock('../config/storage.js', () => ({
  Storage: { getGlobalQwenDir: storageDir },
}));

// 【補足】外部から resolve できる Promise（deferred）を作るヘルパー。非同期処理を任意のタイミングで止めて・進めて、
// 実行順序を検証するために使う。`let resolve!:` の `!` は「後で必ず代入される」と型検査器に伝える確定代入アサーション。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ownerSessionId = '1e4a1b6a-9a0f-47e4-aef6-6ce937ac0988';

describe('ManagedToolFileHistory', () => {
  let cwd: string;
  let backupRoot: string;
  let owner: ManagedToolFileHistory;

  // 【補足】毎回、作業ディレクトリ（cwd）とバックアップ置き場を新しく作り、空の履歴で ManagedToolFileHistory を作る。
  // ready() で初期化（復元スナップショットの検証）の完了を待つ。
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'managed-history-workspace-'));
    backupRoot = await mkdtemp(join(tmpdir(), 'managed-history-backups-'));
    storageDir.mockReturnValue(backupRoot);
    owner = new ManagedToolFileHistory(ownerSessionId, cwd, []);
    await owner.ready();
  });

  // 【補足】キューに残った操作をすべて終わらせてから（drain）一時ディレクトリを消す。
  afterEach(async () => {
    await owner.drain();
    await rm(cwd, { recursive: true, force: true });
    await rm(backupRoot, { recursive: true, force: true });
  });

  // 【補足】checkpoint（ターン開始時の記録）の基本動作:
  //   1. 初期状態は revision 0、スナップショットなし。
  //   2. 同じ promptId で同時に 2 回 checkpoint しても 1 つにまとめられる（直前と同じなら重複させない）。
  //   3. 新しいターン（parent-2）の後で、前のターン（parent-1）を再び開くことは拒否される（'earlier turn'）。
  //   4. state() は managedToolDigest でハッシュ可能な純粋 JSON である。
  it('records empty parent checkpoints, deduplicates the last one and refuses older turns', async () => {
    expect(owner.state()).toEqual({
      ownerSessionId,
      revision: 0,
      snapshots: [],
    });
    await Promise.all([
      owner.checkpoint('parent-1'),
      owner.checkpoint('parent-1'),
    ]);
    expect(owner.state()).toMatchObject({
      revision: 1,
      snapshots: [{ promptId: 'parent-1', trackedFileBackups: {} }],
    });
    await owner.checkpoint('parent-2');
    await expect(owner.checkpoint('parent-1')).rejects.toThrow('earlier turn');
    expect(owner.state().revision).toBe(2);
    expect(() => managedToolDigest(owner.state())).not.toThrow();
  });

  // 【補足】ファイル書き込み（run）とチェックポイントの実行順序が守られることを検証する。手順:
  //   1. 1 つ目の run の中で trackEdit（変更前バックアップ）をした後、finishWrite で一時停止させる。
  //   2. その間に checkpoint('parent-2') と 2 つ目の run を投入する。これらは 1 つ目が終わるまで始まらない（直列化）。
  //   3. 1 つ目を再開させると、'one' の書き込み → parent-2 のチェックポイント → 2 つ目の 'two' の書き込み の順に実行される。
  // その結果、parent-1 のバックアップは 'zero'（version 1）、parent-2 のバックアップは 'one'（version 2）になる。
  it('orders real writes and parent checkpoints around the same shared backup owner', async () => {
    const filePath = join(cwd, 'shared.txt');
    await writeFile(filePath, 'zero');
    await owner.checkpoint('parent-1');
    const entered = deferred();
    const finishWrite = deferred();
    const first = owner.run(async () => {
      await owner.service.trackEdit(filePath);
      entered.resolve();
      await finishWrite.promise;
      await writeFile(filePath, 'one');
    });
    await entered.promise;
    const checkpoint = owner.checkpoint('parent-2');
    let secondStarted = false;
    const second = owner.run(async () => {
      secondStarted = true;
      await owner.service.trackEdit(filePath);
      await writeFile(filePath, 'two');
    });
    // 【補足】Promise.resolve() を 1 回 await してマイクロタスクを進めても、2 つ目の run はまだ始まっていないことを確認する。
    await Promise.resolve();
    expect(secondStarted).toBe(false);
    expect(owner.state().snapshots).toHaveLength(1);
    finishWrite.resolve();
    await Promise.all([first, checkpoint, second]);

    const state = owner.state();
    expect(state.snapshots.map(({ promptId }) => promptId)).toEqual([
      'parent-1',
      'parent-2',
    ]);
    const backups = state.snapshots.map(
      (snapshot) => snapshot.trackedFileBackups['shared.txt'],
    );
    expect(backups.map(({ version }) => version)).toEqual([1, 2]);
    for (const [index, backup] of backups.entries()) {
      expect(
        await readFile(
          join(
            backupRoot,
            'file-history',
            ownerSessionId,
            backup.backupFileName!,
          ),
          'utf8',
        ),
      ).toBe(index === 0 ? 'zero' : 'one');
    }
    expect(await readFile(filePath, 'utf8')).toBe('two');
    expect(() => managedToolDigest(state)).not.toThrow();
    expect(backups.every((backup) => !Object.hasOwn(backup, 'failed'))).toBe(
      true,
    );
  });

  // 【補足】run のコールバック内での変更は即座に state() に反映される（revision が 2 になる）。
  // また state() は深いコピーを返すので、返された値を書き換えても内部状態は変わらない。
  it('captures callback changes synchronously and isolates returned state', async () => {
    const filePath = join(cwd, 'a.txt');
    await writeFile(filePath, 'before');
    await owner.checkpoint('parent-1');
    await owner.run(async () => {
      await owner.service.trackEdit(filePath);
      const state = owner.state();
      expect(state.revision).toBe(2);
      state.snapshots[0].trackedFileBackups['a.txt'].version = 999;
      state.snapshots.length = 0;
      expect(
        owner.state().snapshots[0].trackedFileBackups['a.txt'].version,
      ).toBe(1);
    });
    expect(owner.state().revision).toBe(2);
  });

  // 【補足】保存済みスナップショットから新しいインスタンスを復元し、実際のバックアップファイルを使って
  // rewind（parent-1 時点への巻き戻し）できることを確認する。復元時には渡した配列をコピーするので、
  // 後で元配列を書き換えても影響しない。巻き戻し後は parent-1 だけが残り、それより前のターンの再オープンは拒否される。
  // 「recorder callback なし」とは、巻き戻しによる状態変化も明示的な通知なしに state へ取り込まれるという意味【推測】。
  it('restores real durable backups and captures rewind without a recorder callback', async () => {
    const filePath = join(cwd, 'a.txt');
    await writeFile(filePath, 'before');
    await owner.checkpoint('parent-1');
    await owner.run(async () => {
      await owner.service.trackEdit(filePath);
      await writeFile(filePath, 'after');
    });
    await owner.checkpoint('parent-2');
    const stored = owner.state().snapshots;
    const restored = new ManagedToolFileHistory(ownerSessionId, cwd, stored);
    await restored.ready();
    stored[0].trackedFileBackups['a.txt'].version = 999;
    expect(
      restored.state().snapshots[0].trackedFileBackups['a.txt'].version,
    ).toBe(1);
    expect(
      await restored.run(() => restored.service.rewind('parent-1')),
    ).toEqual({
      filesChanged: [filePath],
      filesFailed: [],
    });
    expect(await readFile(filePath, 'utf8')).toBe('before');
    expect(restored.state()).toMatchObject({
      revision: 1,
      snapshots: [{ promptId: 'parent-1' }],
    });
    await expect(restored.checkpoint('parent-2')).rejects.toThrow(
      'earlier turn',
    );
  });

  // 【補足】バックアップファイルが存在しないスナップショットで復元した場合、run は復元の検証完了を待ってから実行され、
  // 欠けたバックアップは failed: true として JSON で公開される。入力に渡したスナップショット自体は書き換えない。
  it('waits for restore validation and publishes missing-backup failures as JSON', async () => {
    const snapshots: SerializedFileHistorySnapshot[] = [
      {
        promptId: 'parent-1',
        timestamp: new Date().toISOString(),
        trackedFileBackups: {
          'missing.txt': {
            backupFileName: 'missing@v1',
            version: 1,
            backupTime: new Date().toISOString(),
            failed: undefined,
          },
        },
      },
    ];
    const restored = new ManagedToolFileHistory(ownerSessionId, cwd, snapshots);
    await restored.run(async () => {
      expect(
        restored.state().snapshots[0].trackedFileBackups['missing.txt'].failed,
      ).toBe(true);
    });
    expect(restored.state().revision).toBe(1);
    expect(() => managedToolDigest(restored.state())).not.toThrow();
    expect(
      snapshots[0].trackedFileBackups['missing.txt'].failed,
    ).toBeUndefined();
  });

  // 【補足】作業ディレクトリ（cwd）の外にあるファイルは、相対パスではなく絶対パスのキーで記録される。
  it('preserves parent-relative and outside-parent path attribution', async () => {
    const filePath = join(backupRoot, 'outside.txt');
    await writeFile(filePath, 'outside');
    await owner.checkpoint('parent-1');
    await owner.run(() => owner.service.trackEdit(filePath));
    expect(Object.keys(owner.state().snapshots[0].trackedFileBackups)).toEqual([
      filePath,
    ]);
  });

  // 【補足】実行中の操作が例外で失敗しても、キューは止まらず次の操作（checkpoint）を受け付け続ける。
  // drain() はその時点までに投入された操作がすべて終わるまで完了しない。
  it('drains queued work and keeps admitting operations after an execution error', async () => {
    const entered = deferred();
    const finish = deferred();
    const failed = owner.run(async () => {
      entered.resolve();
      await finish.promise;
      throw new Error('execution failed');
    });
    const observed = failed.catch((error: unknown) => error);
    await entered.promise;
    const next = owner.checkpoint('parent-1');
    let drained = false;
    const drain = owner.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    finish.resolve();
    expect(await observed).toMatchObject({ message: 'execution failed' });
    await Promise.all([next, drain]);
    expect(drained).toBe(true);
    expect(owner.state().snapshots).toHaveLength(1);
  });

  // 【補足】JSON で表せない数値（Infinity）のバージョンを持つスナップショットは、復元前（コンストラクタ時点）で拒否する。
  it('rejects non-JSON numeric backup versions before restore', () => {
    expect(
      () =>
        new ManagedToolFileHistory(ownerSessionId, cwd, [
          {
            promptId: 'parent-1',
            timestamp: new Date().toISOString(),
            trackedFileBackups: {
              'a.txt': {
                backupFileName: null,
                version: Infinity,
                backupTime: '',
              },
            },
          },
        ]),
    ).toThrow('backup version');
  });

  // 【補足】初期化（復元スナップショットの検証）が失敗した場合、ready() / run() / drain() はすべてその失敗で reject し、
  // ツールの操作は一切実行されない（壊れた履歴の上でファイルを書き換えないため）。
  it('does not run tools or report a successful drain after initialization fails', async () => {
    const failure = new Error('restore validation failed');
    const validate = vi
      .spyOn(FileHistoryService.prototype, 'validateRestoredSnapshots')
      .mockRejectedValueOnce(failure);
    try {
      const failed = new ManagedToolFileHistory(ownerSessionId, cwd, []);
      const operation = vi.fn(async () => {});
      await expect(failed.ready()).rejects.toBe(failure);
      await expect(failed.run(operation)).rejects.toBe(failure);
      await expect(failed.run(operation)).rejects.toBe(failure);
      await expect(failed.drain()).rejects.toBe(failure);
      expect(operation).not.toHaveBeenCalled();
    } finally {
      validate.mockRestore();
    }
  });
});
