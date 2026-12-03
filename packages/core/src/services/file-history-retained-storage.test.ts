/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FileHistoryService に RetainedFileHistoryStorage（バックアップを
// ローカルの ~/.qwen/file-history ではなく外部の保持ストレージに置くための抽象）を渡した場合の挙動テスト。
// 本番では packages/cli/src/serve/managed-runtime-file-history.ts などの管理ランタイム経路で使われる。
// 検証の柱:
//   - すべての読み書き（trackEdit / 検証 / 差分 / 統計）が保持ストレージ経由で行われ、
//     旧来のホームディレクトリ（Storage.getGlobalQwenDir）を一切使わないこと
//   - ローカル経路と違い、失敗を握りつぶしたり failed フラグで「治癒」したりせず、例外として呼び出し元へ伝えること
//   - スナップショット上限や無効化状態の拒否は、ストレージ I/O より前に行われること
// ストレージは一時ディレクトリ上の簡易実装（backup-<UUID> ファイル）で、各メソッドを spy して呼び出しを確認する。
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DescriptorFileReadSource } from '../utils/file-read-source.js';
import { Storage } from '../config/storage.js';
import { MAX_DIFF_SIZE_BYTES } from '../utils/gitDiff.js';
import {
  FileHistoryService,
  type FileHistorySnapshot,
  type RetainedFileHistoryStorage,
} from './fileHistoryService.js';

// 【補足】テストデータ用ヘルパー: 1 ファイル分のバックアップ記録（name が null なら「当時ファイルが無かった」）と、
// promptId ごとのスナップショットを作る。failed は true のときだけプロパティとして付ける。
const backup = (name: string | null, failed = false) => ({
  backupFileName: name,
  version: 1,
  backupTime: new Date(0),
  ...(failed ? { failed } : {}),
});
const snapshot = (
  promptId: string,
  entries: Record<string, ReturnType<typeof backup>>,
): FileHistorySnapshot => ({
  promptId,
  trackedFileBackups: entries,
  timestamp: new Date(0),
});

// 【補足】外から resolve できる Promise を作るヘルパー（非同期処理の進行をテストから制御するため）。
// `let resolve!:` の `!` は「代入前に使わないことを保証する」明確な代入アサーション（definite assignment assertion）。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe('retained history finite consumers', () => {
  let directory: string;
  let storage: RetainedFileHistoryStorage;
  let service: FileHistoryService;
  beforeEach(async () => {
    directory = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'retained-history-consumer-')),
    );
    // 【補足】保持ストレージの簡易実装。withFile はファイルを開いてディスクリプタ型の読み取り元を渡し、
    // 存在しなければ（ENOENT）null を渡す。withBackupFile はバックアップが無ければ例外にする。
    // createBackup は作業ファイルを backup-<UUID> にコピーし、元ファイルが無ければ backupFileName: null を返す。
    const withFile = async <T>(
      file: string,
      operation: (source: DescriptorFileReadSource | null) => Promise<T>,
    ): Promise<T> => {
      let handle;
      try {
        handle = await fs.open(file, 'r');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return operation(null);
      }
      try {
        return await operation({
          kind: 'descriptor',
          fileHandle: handle,
          stats: await handle.stat(),
        });
      } finally {
        await handle.close();
      }
    };
    const withBackupFile = <T>(
      name: string,
      operation: (source: DescriptorFileReadSource) => Promise<T>,
    ) =>
      withFile(path.join(directory, `backup-${name}`), async (source) => {
        if (!source) throw new Error('Original backup unavailable.');
        return operation(source);
      });
    storage = {
      withWorkingFile: withFile,
      withBackupFile,
      createBackup: vi.fn(async (file, version) => {
        const name = randomUUID();
        try {
          await fs.copyFile(file, path.join(directory, `backup-${name}`));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          return { backupFileName: null, version, backupTime: new Date(0) };
        }
        return { backupFileName: name, version, backupTime: new Date(0) };
      }),
    };
    vi.spyOn(storage, 'withWorkingFile');
    vi.spyOn(storage, 'withBackupFile');
    service = new FileHistoryService(
      'owner',
      true,
      directory,
      undefined,
      storage,
    );
    // 【補足】旧来のホームディレクトリ経路が使われたら即座に例外にして、テストを失敗させる番兵。
    vi.spyOn(Storage, 'getGlobalQwenDir').mockImplementation(() => {
      throw new Error('Legacy home path must not be used.');
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  // 【補足】追跡 → 検証 → 次ターンでの未変更バックアップの再利用（createBackup は 1 回だけ）→
  // getDiffStats / getTurnDiff の両方、という一連の操作がすべて保持ストレージ経由で行われることの確認。
  it('routes track, validation, unchanged reuse and both diff consumers through retained endpoints', async () => {
    const file = path.join(directory, 'a');
    await fs.writeFile(file, 'one\n');
    await service.makeSnapshot('first');
    await service.trackEdit(file);
    const first = structuredClone(service.getSnapshots()[0]);
    await service.validateRestoredSnapshots();
    await service.makeSnapshot('second');
    expect(storage.createBackup).toHaveBeenCalledTimes(1);
    expect(service.getSnapshots()[1].trackedFileBackups['a']).toEqual(
      first.trackedFileBackups['a'],
    );
    expect(await service.getTurnDiff('first')).toMatchObject({ files: [] });
    await fs.writeFile(file, 'two\n');
    expect(await service.getDiffStats('second')).toMatchObject({
      filesChanged: [file],
      insertions: 1,
      deletions: 1,
    });
    expect(await service.getTurnDiff('second')).toMatchObject({
      stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 1 },
    });
    expect(storage.withWorkingFile).toHaveBeenCalled();
    expect(storage.withBackupFile).toHaveBeenCalled();
    expect(Storage.getGlobalQwenDir).not.toHaveBeenCalled();
  });

  // 【補足】「当時ファイルが本当に無かった」（backupFileName: null）は正常な状態として新規ファイル扱いの差分になるが、
  // 「バックアップ名はあるのに中身を取得できない」は例外にすること。両者を混同すると、失われたバックアップを
  // 「ファイルが無かった」と誤解して巻き戻し時に削除してしまう危険がある。また、例外にしても failed フラグは付けない。
  it('keeps genuine absence separate from unavailable non-null backup', async () => {
    service.restoreFromSnapshots([snapshot('absent', { a: backup(null) })]);
    expect(await service.getDiffStats('absent')).toMatchObject({
      filesChanged: [],
    });
    await fs.writeFile(path.join(directory, 'a'), 'created\n');
    expect(await service.getTurnDiff('absent')).toMatchObject({
      files: [expect.objectContaining({ isNewFile: true })],
    });
    service.restoreFromSnapshots([snapshot('bad', { a: backup('lost') })]);
    await expect(service.validateRestoredSnapshots()).rejects.toThrow();
    await expect(service.getDiffStats('bad')).rejects.toThrow();
    await expect(service.getTurnDiff('bad')).rejects.toThrow();
    expect(
      service.getSnapshots()[0].trackedFileBackups['a'].failed,
    ).toBeUndefined();
  });

  // 【補足】連続するスナップショットが同じバックアップ名を指していても、「同じだから差分なし」と
  // 整合性チェックを省略せず、実際に withBackupFile で開いて確認すること（ここでは存在しないので例外になる）。
  it('authenticates equal backup pointers instead of skipping their integrity check', async () => {
    service.restoreFromSnapshots([
      snapshot('first', { a: backup('same') }),
      snapshot('second', { a: backup('same') }),
    ]);
    await expect(service.getTurnDiff('first')).rejects.toThrow();
    expect(storage.withBackupFile).toHaveBeenCalledWith(
      'same',
      expect.any(Function),
    );
  });

  // 【補足】既に failed（取得失敗）と記録されたバックアップに対して、各操作がいずれも例外を投げ、
  // 新しいバックアップを作って勝手に「治す」こともスナップショットを追加することもしないこと。
  it.each(['validate', 'track', 'snapshot', 'stats', 'diff'])(
    'propagates a failed backup for %s without healing it',
    async (operation) => {
      service.restoreFromSnapshots([
        snapshot('first', { a: backup('old', true) }),
      ]);
      const action =
        operation === 'validate'
          ? () => service.validateRestoredSnapshots()
          : operation === 'track'
            ? () => service.trackEdit(path.join(directory, 'a'))
            : operation === 'snapshot'
              ? () => service.makeSnapshot('second')
              : operation === 'stats'
                ? () => service.getDiffStats('first')
                : () => service.getTurnDiff('first');
      await expect(action()).rejects.toThrow();
      expect(storage.createBackup).not.toHaveBeenCalled();
      expect(service.getSnapshots()).toHaveLength(1);
      expect(service.getSnapshots()[0].trackedFileBackups['a'].failed).toBe(
        true,
      );
    },
  );

  // 【補足】複数ファイルの検証を並行で行う場合、1 つが失敗しても、開始済みの他の検証がすべて終わるまで
  // 戻らないこと（Promise.all ではなく allSettled 的な待ち合わせ）。先に戻ると、裏で I/O が続いたまま
  // 呼び出し元が次の処理に進んでしまう。settled フラグが release 前に false のままであることで確認する。
  // `void validation.catch(() => {})` は、未処理の Promise 拒否（unhandled rejection）警告を避けるための定型句。
  it('joins every started validation before returning one failed member', async () => {
    const started = deferred();
    const release = deferred();
    storage.withBackupFile = vi.fn(async (name) => {
      if (name === 'bad') throw new Error('bad pin');
      started.resolve();
      await release.promise;
      throw new Error('waiting pin failure');
    });
    service.restoreFromSnapshots([
      snapshot('first', { a: backup('bad'), b: backup('waiting') }),
    ]);
    let settled = false;
    const validation = service.validateRestoredSnapshots().finally(() => {
      settled = true;
    });
    void validation.catch(() => {});
    await started.promise;
    await Promise.resolve();
    expect(settled).toBe(false);
    release.resolve();
    await expect(validation).rejects.toThrow();
    expect(
      service.getSnapshots()[0].trackedFileBackups['a'].failed,
    ).toBeUndefined();
  });

  // 【補足】ストレージ I/O の前に拒否されるべき 3 ケース: 現在のスナップショットが無い状態での trackEdit、
  // スナップショット上限（100）の超過、ファイル履歴が無効なサービスでの rewind。いずれもストレージの
  // メソッドが一切呼ばれないことを確認する。
  it('refuses snapshot overflow, unprepared tracking and disabled rewind before storage I/O', async () => {
    await expect(service.trackEdit(path.join(directory, 'a'))).rejects.toThrow(
      'requires a current snapshot',
    );
    const capacity = Array.from({ length: 100 }, (_, index) =>
      snapshot(String(index), {}),
    );
    service.restoreFromSnapshots(capacity);
    await expect(service.makeSnapshot('overflow')).rejects.toThrow(
      'snapshot limit',
    );
    expect(() =>
      service.restoreFromSnapshots([...capacity, snapshot('overflow', {})]),
    ).toThrow('snapshot limit');
    const disabled = new FileHistoryService(
      'owner',
      false,
      directory,
      undefined,
      storage,
    );
    await expect(disabled.rewind('any')).rejects.toThrow('cannot rewind');
    expect(storage.withWorkingFile).not.toHaveBeenCalled();
    expect(storage.withBackupFile).not.toHaveBeenCalled();
    expect(storage.createBackup).not.toHaveBeenCalled();
    expect(service.getSnapshots()).toHaveLength(100);
  });

  // 【補足】MAX_DIFF_SIZE_BYTES を超える巨大ファイル: getTurnDiff は「大きすぎる」（oversized）として
  // 差分本文なしで返す（従来どおり）が、getDiffStats は上限なしに読み込むことになるため保持ストレージでは拒否する。
  it('keeps bounded turn-diff behavior and refuses unbounded retained stats', async () => {
    const file = path.join(directory, 'a');
    await fs.writeFile(file, Buffer.alloc(MAX_DIFF_SIZE_BYTES + 1, 97));
    service.restoreFromSnapshots([snapshot('first', { a: backup(null) })]);
    expect(await service.getTurnDiff('first')).toMatchObject({
      files: [expect.objectContaining({ oversized: true, hunks: [] })],
    });
    await expect(service.getDiffStats('first')).rejects.toThrow();
  });
});
