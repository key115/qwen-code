/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FileHistoryService（fileHistoryService.ts）の主要な単体テスト。
// FileHistoryService は、エージェントの編集ツール（edit / write_file 等）がファイルを変更する直前に
// その内容をバックアップし、会話のターン（promptId）ごとにスナップショット（チェックポイント）として保持する。
// `/rewind` で過去のターン時点のファイル状態へ戻したり、ターンごとの差分を表示したりするのに使われる。
// 用語:
//   - makeSnapshot(promptId): ターン開始時に呼ばれ、新しいスナップショットを作る（変更されたファイルは再バックアップ）
//   - trackEdit(file): ツールがファイルを書き換える直前に呼ばれ、現在のスナップショットにバックアップを追加
//   - rewind(promptId): 指定ターン時点の内容へファイルを戻す
//   - backupFileName が null: そのターン時点でファイルが存在しなかった（rewind で削除される）
//   - failed: true: バックアップ取得に失敗した（古い内容を黙って復元しないための印）
// バックアップの保存先（~/.qwen）は一時ディレクトリにモックし、実ファイルシステム上で検証する。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdir,
  mkdtemp,
  rm,
  stat,
  utimes,
  writeFile,
  readFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';

// 【補足】Storage.getGlobalQwenDir をモックしてバックアップ保存先をテスト用一時ディレクトリへ向ける。
// vi.hoisted() は vi.mock() ファクトリー（ファイル先頭へ巻き上げられる）から参照するために必要。
const mockStorageDir = vi.hoisted(() => vi.fn());
vi.mock('../config/storage.js', () => ({
  Storage: { getGlobalQwenDir: mockStorageDir },
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import {
  FileHistoryService,
  serializeSnapshot,
  deserializeSnapshots,
  type FileHistorySnapshot,
} from './fileHistoryService.js';

import { removeFileHistorySnapshots } from '../utils/file-history-snapshots.js';

// 【補足】「版番号 1 で、何らかのバックアップファイル名を持つ」記録に一致する部分一致マッチャー。
const V1_BACKUP = expect.objectContaining({
  backupFileName: expect.any(String),
  version: 1,
});

/** A restorable one-entry p1 snapshot with fixed timestamps. （固定タイムスタンプを持つ、復元可能な 1 エントリーの p1 スナップショット） */
const restoredP1 = (key: string, backupFileName: string) => ({
  promptId: 'p1',
  trackedFileBackups: {
    [key]: {
      backupFileName,
      version: 1,
      backupTime: new Date('2026-06-13T00:00:00.000Z'),
    },
  },
  timestamp: new Date('2026-06-13T00:00:01.000Z'),
});

describe('FileHistoryService', () => {
  let projectDir: string;
  let storageDir: string;
  let service: FileHistoryService;

  beforeEach(async () => {
    projectDir = await mkdtemp(join(tmpdir(), 'fh-project-'));
    storageDir = await mkdtemp(join(tmpdir(), 'fh-storage-'));
    mockStorageDir.mockReturnValue(storageDir);
    service = new FileHistoryService('test-session', true, projectDir);
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
    await rm(storageDir, { recursive: true, force: true });
  });

  // 【補足】以下はテスト共通のヘルパー群: プロジェクト内パス、バックアップファイルのパス、
  // i 番目のスナップショットのバックアップ一覧／a.txt の記録／最初の記録を取得する短縮関数。
  const at = (name: string) => join(projectDir, name);
  const backupPath = (name: string) =>
    join(storageDir, 'file-history', 'test-session', name);
  const backupsAt = (i: number) => service.getSnapshots()[i].trackedFileBackups;
  const backupOf = (i: number) => backupsAt(i)['a.txt']!;
  const onlyBackup = (i: number) => Object.values(backupsAt(i))[0];
  // Replacing the storage root with a regular file makes the recursive
  // `mkdir(dirname(backupPath))` in `safeCopyFile` fail with ENOTDIR, a
  // non-ENOENT error that propagates to the caller's catch.
  //
  // 日本語
  // ストレージのルートを通常ファイルに置き換えると、`safeCopyFile` 内の再帰的な
  // `mkdir(dirname(backupPath))` が ENOTDIR で失敗する。これは ENOENT 以外のエラーなので、
  // 呼び出し元の catch まで伝播する。
  // 【補足】breakStorage でバックアップ失敗を起こし、repairStorage で元に戻す。一時的なディスク障害の再現に使う。
  const breakStorage = async () => {
    await rm(storageDir, { recursive: true, force: true });
    await writeFile(storageDir, '');
  };
  const repairStorage = async () => {
    await rm(storageDir, { recursive: true, force: true });
    await mkdir(storageDir, { recursive: true });
  };
  /** Writes `content` to `name` (none when undefined), then snapshots p1. （`content` を `name` に書き込み（undefined なら作らない）、p1 のスナップショットを作る） */
  const prime = async (name: string, content?: string, svc = service) => {
    const file = at(name);
    if (content !== undefined) await writeFile(file, content);
    await svc.makeSnapshot('p1');
    return file;
  };
  /** prime, then track the file in p1. （prime の後、p1 でそのファイルを追跡する） */
  const track = async (name: string, content?: string, svc = service) => {
    const file = await prime(name, content, svc);
    await svc.trackEdit(file);
    return file;
  };
  /** track, then rewrite the file with `after` and snapshot p2. （track の後、ファイルを `after` で書き換えて p2 のスナップショットを作る） */
  const trackAndEdit = async (
    name: string,
    before: string | undefined,
    after: string,
  ) => {
    const file = await track(name, before);
    await writeFile(file, after);
    await service.makeSnapshot('p2');
    return file;
  };
  /** A service whose recorder keeps a deep copy of each recorded snapshot. （記録コールバックが、記録された各スナップショットのディープコピーを保持するサービス） */
  // 【補足】FileHistoryService の第 4 引数 recordSnapshot は、スナップショット更新時に呼ばれる永続化用
  // コールバック（本番ではセッションの JSONL 記録へ書く）。structuredClone でディープコピーを保存するのは、
  // サービス側が後で同じオブジェクトを書き換えても、記録時点の内容を検証できるようにするため。
  const recording = (impl?: (snapshot: FileHistorySnapshot) => void) => {
    const recorded: FileHistorySnapshot[] = [];
    const recordSnapshot = vi.fn(
      impl ??
        ((snapshot: FileHistorySnapshot) => {
          recorded.push(structuredClone(snapshot));
        }),
    );
    const svc = new FileHistoryService(
      'test-session',
      true,
      projectDir,
      recordSnapshot,
    );
    return { recorded, recordSnapshot, svc };
  };

  // 【補足】バックアップと復元がバイト単位で正確であること。2 つの落とし穴を検証する:
  //   - old mtime: 内容が変わったのに mtime が古いまま（utimes で 0 に）でも変更を検出できること
  //   - invalid UTF-8: 不正な UTF-8 バイト列を文字列として扱って壊さない（置換文字 U+FFFD にしない）こと
  it.each(['old mtime', 'invalid UTF-8'])(
    'preserves exact backup bytes with %s',
    async (scenario) => {
      const file = join(projectDir, 'a');
      const before =
        scenario === 'old mtime'
          ? Buffer.from('one')
          : Buffer.from([0xf0, 0x9f, 0x92]);
      const after = Buffer.from(scenario === 'old mtime' ? 'tri' : '\uFFFD');
      await writeFile(file, before);
      await service.makeSnapshot('p1');
      await service.trackEdit(file);
      await writeFile(file, after);
      if (scenario === 'old mtime') await utimes(file, 0, 0);
      await service.makeSnapshot('p2');
      await writeFile(file, 'new');
      expect((await service.rewind('p2', false)).filesFailed).toEqual([]);
      expect(await readFile(file)).toEqual(after);
      expect((await service.rewind('p1', false)).filesFailed).toEqual([]);
      expect(await readFile(file)).toEqual(before);
    },
  );

  // 【補足】ファイル履歴が無効（第 2 引数 false）のときは、すべての操作が何もせず空の結果を返すこと。
  describe('disabled service', () => {
    it('should no-op all operations when disabled', async () => {
      const disabled = new FileHistoryService('s', false, projectDir);
      await disabled.makeSnapshot('p1');
      await disabled.trackEdit('/foo');
      const result = await disabled.rewind('p1');
      expect(result).toEqual({ filesChanged: [], filesFailed: [] });
      expect(disabled.getSnapshots()).toEqual([]);
      expect(await disabled.getDiffStats('p1')).toBeUndefined();
    });
  });

  // 【補足】trackEdit の検証: 記録コールバックの呼ばれ方、重複追跡の抑止、失敗時の握りつぶし、failed の治癒。
  describe('trackEdit', () => {
    it('records the updated latest snapshot after tracking a file', async () => {
      const { recorded, recordSnapshot, svc } = recording();
      await track('a.txt', 'original', svc);

      expect(recordSnapshot).toHaveBeenCalledTimes(1);
      expect(recorded[0].promptId).toBe('p1');
      expect(recorded[0].trackedFileBackups['a.txt']).toEqual(V1_BACKUP);
    });

    it('does not record duplicate tracking for the same file', async () => {
      const { recordSnapshot, svc } = recording();
      await svc.trackEdit(await track('a.txt', 'original', svc));

      expect(recordSnapshot).toHaveBeenCalledTimes(1);
    });

    // 【補足】バックアップ処理の途中（await 中）にスナップショットが消された（例: rewind による切り詰め）場合、
    // 古いスナップショットへの書き込みを記録しないこと。非同期処理中の状態変化への備え。
    it('does not record when the snapshot is removed while backup is in flight', async () => {
      const { recordSnapshot, svc } = recording();
      const edit = svc.trackEdit(await prime('a.txt', 'original', svc));
      svc.restoreFromSnapshots([]);
      await edit;

      expect(recordSnapshot).not.toHaveBeenCalled();
      expect(svc.getSnapshots()).toEqual([]);
    });

    it('records again when a second file is tracked in the same snapshot', async () => {
      const { recorded, recordSnapshot, svc } = recording();
      const secondFile = at('b.txt');
      await writeFile(secondFile, 'b-original');
      await track('a.txt', 'a-original', svc);
      await svc.trackEdit(secondFile);

      expect(recordSnapshot).toHaveBeenCalledTimes(2);
      expect(recorded[1].trackedFileBackups['a.txt']).toEqual(V1_BACKUP);
      expect(recorded[1].trackedFileBackups['b.txt']).toEqual(V1_BACKUP);
    });

    // 【補足】記録コールバックが例外を投げても trackEdit は失敗せず、メモリ上の記録は保たれること。
    // 履歴の永続化失敗で編集ツール自体が止まらないようにするため。
    it('swallows recorder errors after tracking a file', async () => {
      const { recordSnapshot, svc } = recording(() => {
        throw new Error('record failed');
      });
      const file = await prime('a.txt', 'original', svc);
      await expect(svc.trackEdit(file)).resolves.toBeUndefined();

      expect(recordSnapshot).toHaveBeenCalledTimes(1);
      expect(svc.getSnapshots()[0].trackedFileBackups['a.txt']).toEqual(
        V1_BACKUP,
      );
    });

    it('should back up file before first edit in a snapshot', async () => {
      await track('a.txt', 'original');

      const snapshots = service.getSnapshots();
      expect(snapshots).toHaveLength(1);
      const backups = snapshots[0].trackedFileBackups;
      const key = Object.keys(backups)[0];
      expect(key).toBeDefined();
      expect(backups[key].version).toBe(1);
      expect(backups[key].backupFileName).not.toBeNull();
    });

    it('should skip if file already tracked in current snapshot', async () => {
      await service.trackEdit(await track('a.txt', 'original')); // second call （2 回目の呼び出し）

      expect(Object.keys(backupsAt(0))).toHaveLength(1);
    });

    it('should record null backup for non-existent file', async () => {
      await track('nonexistent.txt');

      expect(onlyBackup(0).backupFileName).toBeNull();
    });

    // trackEdit swallows createBackup failures so the calling tool
    // (edit / write_file) never breaks on file-history I/O errors.
    // trackEdit は createBackup の失敗を握りつぶすので、呼び出し元のツール（edit / write_file）が
    // ファイル履歴の I/O エラーで壊れることはない。
    it('does not throw and records nothing when createBackup fails', async () => {
      const file = await prime('a.txt', 'original');
      await breakStorage();

      await expect(service.trackEdit(file)).resolves.toBeUndefined();
      expect(backupsAt(0)).toEqual({});
    });

    // Sticky-failed guard, trackEdit side: after makeSnapshot records a
    // `failed: true` marker (e.g. transient disk full), the next trackEdit
    // (a tool about to modify the file) must not skip because the entry
    // exists; it retries the backup and replaces the marker on success.
    // Otherwise the flag sticks until the content changes, poisoning rewind.
    //
    // 日本語
    // 「失敗の貼り付き」防止の trackEdit 側: makeSnapshot が `failed: true` の印を記録した後
    // （例: 一時的なディスクフル）、次の trackEdit（ツールがファイルを変更しようとしている）は、
    // エントリーが既にあるからといってスキップしてはならない。バックアップを再試行し、成功したら印を置き換える。
    // そうしないと内容が変わるまでフラグが残り続け、rewind を狂わせる。
    it('heals a failed entry on the next trackEdit attempt', async () => {
      const { recorded, recordSnapshot, svc } = recording();
      service = svc;
      const file = await track('a.txt', 'p1-content');

      // Change the content so makeSnapshot reaches createBackup (unchanged
      // files short-circuit in checkOriginFileChanged), then make it throw.
      // 内容を変えて makeSnapshot が createBackup に到達するようにし（未変更のファイルは
      // checkOriginFileChanged で早期に打ち切られる）、そのうえで例外を投げさせる。
      await writeFile(file, 'p2-content');
      await breakStorage();
      await service.makeSnapshot('p2');
      expect(backupOf(1).failed).toBe(true);

      // With storage repaired, trackEdit must run createBackup again. （ストレージが直ったので、trackEdit は createBackup を再実行しなければならない）
      await repairStorage();
      await service.trackEdit(file);

      const p2Backup = backupOf(1);
      expect(p2Backup).toBeDefined();
      expect(p2Backup.failed).toBeFalsy();
      expect(p2Backup.backupFileName).not.toBeNull();
      expect(recordSnapshot).toHaveBeenCalledTimes(2);
      expect(recorded[1]).toEqual(
        expect.objectContaining({
          promptId: 'p2',
          trackedFileBackups: expect.objectContaining({ 'a.txt': p2Backup }),
        }),
      );

      // The new backup must hold the current content: guards against the
      // heal path reusing `previous.backupFileName` (the older p1-content).
      // 新しいバックアップは現在の内容を保持していなければならない: 治癒の経路が `previous.backupFileName`
      // （古い p1-content）を使い回してしまう不具合を防ぐための確認。
      expect(
        await readFile(backupPath(p2Backup.backupFileName!), 'utf-8'),
      ).toBe('p2-content');
    });
  });

  // 【補足】makeSnapshot の検証: 変更されたファイルの再バックアップと版番号の増加、未変更ファイルの
  // バックアップ参照の引き継ぎ、取得失敗時の failed 記録。
  describe('makeSnapshot', () => {
    it('should create snapshot with correct promptId', async () => {
      await service.makeSnapshot('prompt-abc');
      const snapshots = service.getSnapshots();
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0].promptId).toBe('prompt-abc');
    });

    it('should re-backup files that changed since last snapshot', async () => {
      await trackAndEdit('a.txt', 'v1', 'v2-modified');

      expect(service.getSnapshots()).toHaveLength(2);
      // Version should increment （版番号が増えているはず）
      expect(onlyBackup(1).version).toBe(2);
    });

    it('should inherit version for unchanged files', async () => {
      await track('a.txt', 'unchanged');
      await service.makeSnapshot('p2');

      // Same backup reference (version unchanged) （同じバックアップを参照する（版番号は変わらない））
      expect(onlyBackup(1).backupFileName).toBe(onlyBackup(0).backupFileName);
    });

    // A per-file backup that throws inside makeSnapshot must not silently
    // inherit the previous snapshot's backup as this turn's state (a later
    // rewind would restore older content while reporting success). It
    // records `failed: true` so rewind lists the file in filesFailed and
    // getDiffStats omits it.
    //
    // 日本語
    // makeSnapshot 内でファイル単位のバックアップが例外を投げた場合、前のスナップショットのバックアップを
    // このターンの状態として黙って引き継いではならない（後の rewind が成功を報告しつつ古い内容を復元してしまう）。
    // `failed: true` を記録し、rewind はそのファイルを filesFailed に列挙し、getDiffStats は除外する。
    it('marks per-file backup failures and does not silently inherit', async () => {
      const file = await track('a.txt', 'p1-content');
      // Change the file and break storage so p2's per-file backup throws. （ファイルを変更し、ストレージを壊して p2 のファイル単位バックアップが例外になるようにする）
      await writeFile(file, 'p2-content');
      await breakStorage();
      await service.makeSnapshot('p2');

      const p2Backup = backupOf(1);
      expect(p2Backup).toBeDefined();
      expect(p2Backup.failed).toBe(true);

      // Rewind to p2 must report the file as failed, not silently
      // restore p1-content as if it were the captured state of p2.
      // p2 への rewind はそのファイルを失敗として報告しなければならず、p1-content を p2 時点の内容であるかのように
      // 黙って復元してはならない。
      const result = await service.rewind('p2');
      expect(result.filesChanged).toEqual([]);
      expect(result.filesFailed).toContain(file);
    });

    // After a transient backup failure, the no-change optimization must not
    // copy the failed entry forward: the flag would stick while the file is
    // unchanged, poisoning rewind even after the backup target recovers.
    // 一時的なバックアップ失敗の後、「変更なし」最適化は失敗したエントリーを次へ引き継いではならない:
    // ファイルが変わらない限りフラグが残り続け、バックアップ先が回復した後も rewind を狂わせてしまう。
    it('does not carry a failed marker forward when the file is unchanged', async () => {
      await track('a.txt', 'stable-content');
      // Break storage so p2's backup throws; do NOT change the content. （ストレージを壊して p2 のバックアップを失敗させる。内容は変えないこと）
      await breakStorage();
      await service.makeSnapshot('p2');
      expect(backupOf(1).failed).toBe(true);

      // Storage repaired, file still unchanged: p3 must retry the backup
      // (not copy p2's failed entry forward) and record a fresh entry.
      // ストレージは直り、ファイルは未変更のまま: p3 はバックアップを再試行し（p2 の失敗エントリーを
      // 引き継がず）、新しいエントリーを記録しなければならない。
      await repairStorage();
      await service.makeSnapshot('p3');

      const p3Backup = backupOf(2);
      expect(p3Backup).toBeDefined();
      expect(p3Backup.failed).toBeFalsy();
      expect(p3Backup.backupFileName).not.toBeNull();

      // Rewind to p3 succeeds (file is unchanged but the backup is now real). （p3 への rewind は成功する（ファイルは未変更だが、今度は本物のバックアップがある））
      const result = await service.rewind('p3');
      expect(result.filesFailed).toEqual([]);
    });
  });

  // 【補足】rewind の検証: 内容の復元、存在しなかったファイルの削除、バックアップ欠損時の失敗報告、
  // 履歴の切り詰め（truncateHistory）とその安全条件。
  describe('rewind', () => {
    it('should restore file to target snapshot state', async () => {
      const file = await trackAndEdit('a.txt', 'original', 'modified');

      const result = await service.rewind('p1');
      expect(result.filesChanged).toContain(file);
      expect(result.filesFailed).toHaveLength(0);
      expect(await readFile(file, 'utf-8')).toBe('original');
    });

    it('should delete file that did not exist at target snapshot', async () => {
      // Non-existent when tracked → null backup. （追跡時に存在しない → null バックアップ）
      const file = await trackAndEdit('new-file.txt', undefined, 'created');

      const result = await service.rewind('p1');
      expect(result.filesChanged).toContain(file);
      expect(existsSync(file)).toBe(false);
    });

    it('should return filesFailed when backup file is missing on disk', async () => {
      await trackAndEdit('a.txt', 'original', 'modified');

      // Delete the backup file to simulate corruption （破損を模擬するためバックアップファイルを削除する）
      const backupFileName = onlyBackup(0).backupFileName;
      expect(backupFileName).not.toBeNull();
      await rm(backupPath(backupFileName!), { force: true });

      const result = await service.rewind('p1');
      expect(result.filesFailed.length).toBeGreaterThan(0);
    });

    // Edge case: both the on-disk backup and the working file were removed
    // externally. The target snapshot still expects the file, so rewind
    // must report filesFailed instead of silently reporting success.
    // 境界ケース: ディスク上のバックアップと作業ファイルの両方が外部から削除された。対象スナップショットは
    // まだそのファイルの存在を期待しているので、rewind は黙って成功を報告せず filesFailed を報告しなければならない。
    it('should report filesFailed when both backup and working file are gone', async () => {
      const file = await trackAndEdit('a.txt', 'original', 'modified');
      await rm(backupPath(backupOf(0).backupFileName!), { force: true });
      await rm(file, { force: true });

      const result = await service.rewind('p1');
      expect(result.filesChanged).toEqual([]);
      expect(result.filesFailed.length).toBeGreaterThan(0);
    });

    // 【補足】truncateHistory=false なら、巻き戻した後もそれ以降のスナップショット（p2）を残す。
    // true なら対象より後のスナップショットを削除する（会話もそこまで巻き戻す場合に使う）。
    it('should preserve snapshot timeline when truncateHistory=false', async () => {
      await trackAndEdit('a.txt', 'original', 'modified');

      await service.rewind('p1', false);

      const snapshots = service.getSnapshots();
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0].promptId).toBe('p1');
      expect(snapshots[1].promptId).toBe('p2');
    });

    it('should truncate snapshot timeline when truncateHistory=true', async () => {
      await trackAndEdit('a.txt', 'original', 'modified');
      await service.makeSnapshot('p3');

      await service.rewind('p1', true);

      const snapshots = service.getSnapshots();
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0].promptId).toBe('p1');
    });

    it('should throw when snapshot not found', async () => {
      await service.makeSnapshot('p1');
      await expect(service.rewind('nonexistent')).rejects.toThrow(
        'The selected snapshot was not found',
      );
    });

    // A shared id must not select and truncate an arbitrary snapshot. （共有された ID で任意のスナップショットを選んで切り詰めてはならない）
    it('should refuse to rewind a promptId shared by two snapshots', async () => {
      const file = join(projectDir, 'a.txt');
      await writeFile(file, 'original');

      await service.makeSnapshot('p1');
      await service.trackEdit(file);
      await writeFile(file, 'modified');
      await service.makeSnapshot('p1');

      await expect(service.rewind('p1', true)).rejects.toThrow(
        'The selected snapshot shares its checkpoint identity with another turn',
      );

      // The refusal must leave the timeline (and the file) untouched. （拒否した場合、タイムライン（とファイル）は手付かずのままでなければならない）
      expect(service.getSnapshots().map((s) => s.promptId)).toEqual([
        'p1',
        'p1',
      ]);
      expect(await readFile(file, 'utf-8')).toBe('modified');
    });

    it('should not truncate snapshot timeline when restore has failures', async () => {
      await trackAndEdit('a.txt', 'original', 'modified');
      await service.makeSnapshot('p3');

      // Corrupt the p1 backup so applySnapshot reports a failure. （p1 のバックアップを壊して、applySnapshot が失敗を報告するようにする）
      await rm(backupPath(onlyBackup(0).backupFileName!), { force: true });

      const result = await service.rewind('p1', true);
      expect(result.filesFailed.length).toBeGreaterThan(0);
      // Timeline must stay intact so the user can retry without losing state. （ユーザーが状態を失わずに再試行できるよう、タイムラインはそのまま残す）
      const after = service.getSnapshots();
      expect(after.map((s) => s.promptId)).toEqual(['p1', 'p2', 'p3']);
    });

    // checkOriginFileChanged short-circuits the restore when the file on
    // disk already matches the target backup. Covered explicitly so a
    // stat/content-comparison regression surfaces here, not as silent
    // extra (or skipped) writes to user files.
    //
    // 日本語
    // ディスク上のファイルが既に対象バックアップと一致していれば、checkOriginFileChanged が復元を打ち切る。
    // stat や内容比較の退行が、ユーザーのファイルへの余計な（または抜けた）書き込みとして黙って起きるのではなく、
    // ここで表面化するよう明示的にテストしている。
    it('does not touch a file whose content matches the target snapshot', async () => {
      const file = await track('a.txt', 'unchanged');
      await service.makeSnapshot('p2');

      // Unchanged since p1: capture mtime to verify rewind does not rewrite it. （p1 から未変更: rewind が書き直さないことを確かめるため mtime を記録する）
      const mtimeBefore = (await stat(file)).mtimeMs;

      const result = await service.rewind('p1');

      expect(result.filesChanged).toEqual([]);
      expect(result.filesFailed).toEqual([]);
      expect(await readFile(file, 'utf-8')).toBe('unchanged');
      expect((await stat(file)).mtimeMs).toBe(mtimeBefore);
    });
  });

  // 【補足】スナップショットが 1 つも無い状態での trackEdit は何もしない（ローカル経路では例外にしない）。
  describe('trackEdit before any snapshot', () => {
    it('should no-op when there is no most-recent snapshot', async () => {
      const file = at('a.txt');
      await writeFile(file, 'original');

      await service.trackEdit(file);

      expect(service.getSnapshots()).toEqual([]);
    });
  });

  // 【補足】セッション再開時に、保存されていたスナップショットをメモリへ戻す処理の検証。
  describe('restoreFromSnapshots', () => {
    it('should rehydrate snapshots and derive trackedFiles', async () => {
      const fresh = new FileHistoryService('test-session', true, projectDir);
      const absPath = at('a.txt');
      const externalPath = join(tmpdir(), 'fh-external-x.txt');

      fresh.restoreFromSnapshots([
        {
          promptId: 'p1',
          trackedFileBackups: {
            [absPath]: {
              backupFileName: 'deadbeefcafebabe@v1',
              version: 1,
              backupTime: new Date(),
            },
            [externalPath]: {
              backupFileName: null,
              version: 1,
              backupTime: new Date(),
            },
          },
          timestamp: new Date(),
        },
      ]);

      const snapshots = fresh.getSnapshots();
      expect(snapshots).toHaveLength(1);
      // Path under cwd should be shortened to a relative key. （cwd 配下のパスは相対キーに短縮されるはず）
      expect(snapshots[0].trackedFileBackups['a.txt']).toBeDefined();
      // Path outside cwd should be preserved as-is. （cwd の外のパスはそのまま保持されるはず）
      expect(snapshots[0].trackedFileBackups[externalPath]).toBeDefined();
    });

    // 【補足】復元したスナップショットが指すバックアップファイルが実在しない場合、validateRestoredSnapshots が
    // failed を付けて記録し直すこと（後の rewind で古い/誤った内容を黙って復元しないため）。
    it('records failed markers when restored backup files are missing', async () => {
      const { recorded, recordSnapshot, svc: fresh } = recording();

      fresh.restoreFromSnapshots([restoredP1('a.txt', 'deadbeefcafebabe@v1')]);
      await fresh.validateRestoredSnapshots();

      const backup = fresh.getSnapshots()[0]!.trackedFileBackups['a.txt']!;
      expect(backup.failed).toBe(true);
      expect(recordSnapshot).toHaveBeenCalledTimes(1);
      expect(recorded[0]!.trackedFileBackups['a.txt']?.failed).toBe(true);
    });

    // 【補足】セキュリティ検証: 保存データが改ざんされ、バックアップ名に '../../outside.txt' のような
    // パストラバーサルが含まれていても、セッションディレクトリ外のファイルを読んで作業ファイルを上書きしないこと。
    it('does not restore backup files that escape the session directory', async () => {
      const fresh = new FileHistoryService('test-session', true, projectDir);
      const victim = at('victim.txt');
      await writeFile(victim, 'current');
      await writeFile(join(storageDir, 'outside.txt'), 'outside');

      fresh.restoreFromSnapshots([
        restoredP1('victim.txt', '../../outside.txt'),
      ]);

      const result = await fresh.rewind('p1');

      expect(result.filesChanged).toEqual([]);
      expect(result.filesFailed).toContain(victim);
      expect(await readFile(victim, 'utf-8')).toBe('current');
    });
  });

  // 【補足】スナップショットは最大 MAX_SNAPSHOTS（100）件。超えたら古いものから捨て、
  // どのスナップショットからも参照されなくなったバックアップファイルを削除する（参照中のものは残す）。
  describe('snapshot eviction', () => {
    it('should keep at most MAX_SNAPSHOTS (100) snapshots', async () => {
      for (let i = 0; i < 105; i++) {
        await service.makeSnapshot(`p${i}`);
      }
      const snapshots = service.getSnapshots();
      expect(snapshots.length).toBeLessThanOrEqual(100);
      expect(snapshots[snapshots.length - 1].promptId).toBe('p104');
    });

    it('should delete orphaned backup files on overflow', async () => {
      const file = at('a.txt');
      await writeFile(file, 'v0');

      await service.makeSnapshot('p0');
      await service.trackEdit(file); // version 1, content 'v0' （版 1、内容は v0）

      // Capture v1 from p0 before it gets evicted. （追い出される前に p0 の v1 を記録しておく）
      const evictedNames: string[] = [backupOf(0).backupFileName!];

      // 104 more snapshots, each with new content → fresh backup per snapshot. （さらに 104 個のスナップショット。毎回内容を変えるので、スナップショットごとに新しいバックアップができる）
      for (let i = 1; i < 105; i++) {
        await writeFile(file, `v${i}`);
        await service.makeSnapshot(`p${i}`);
        if (i < 5) evictedNames.push(backupOf(i).backupFileName!);
      }

      // p0..p4 (versions 1..5) were dropped by slice(-100); their backups should be gone. （p0〜p4（版 1〜5）は slice(-100) で捨てられたので、それらのバックアップは消えているはず）
      for (const name of evictedNames) {
        expect(existsSync(backupPath(name))).toBe(false);
      }
      // The surviving snapshots' backups must still exist. （残ったスナップショットのバックアップはまだ存在していなければならない）
      for (const s of service.getSnapshots()) {
        const bn = s.trackedFileBackups['a.txt']?.backupFileName;
        if (bn) expect(existsSync(backupPath(bn))).toBe(true);
      }
    }, 20_000);

    it('should preserve deduplicated backup files referenced by survivors', async () => {
      const file = at('a.txt');
      await writeFile(file, 'unchanged');

      await service.makeSnapshot('p0');
      await service.trackEdit(file);
      const sharedName = backupOf(0).backupFileName!;

      // Content never changes → makeSnapshot reuses the same backup reference. （内容が一度も変わらない → makeSnapshot は同じバックアップ参照を使い回す）
      for (let i = 1; i < 105; i++) {
        await service.makeSnapshot(`p${i}`);
      }

      // Same backupFileName is held by every survivor → must NOT be deleted. （同じ backupFileName を残った全スナップショットが保持している → 削除してはならない）
      expect(existsSync(backupPath(sharedName))).toBe(true);
    });
  });

  // 【補足】truncateHistory=true で履歴を切り詰めたとき、切り捨てたスナップショットだけが参照していた
  // バックアップファイルを削除すること（ディスクの肥大化防止）。
  describe('rewind cleanup', () => {
    it('should delete backups orphaned by truncation', async () => {
      const file = await track('a.txt', 'v0');
      const names = [backupOf(0).backupFileName!];
      for (const i of [1, 2]) {
        await writeFile(file, `v${i}`);
        await service.makeSnapshot(`p${i + 1}`);
        names.push(backupOf(i).backupFileName!);
      }
      const [v1, v2, v3] = names;

      await service.rewind('p1', true);

      // p1's backup is still referenced; p2 and p3's unique-version backups are gone. （p1 のバックアップはまだ参照されている。p2・p3 固有の版のバックアップは消えている）
      expect(existsSync(backupPath(v1))).toBe(true);
      expect(existsSync(backupPath(v2))).toBe(false);
      expect(existsSync(backupPath(v3))).toBe(false);
    });
  });

  // 【補足】getDiffStats: 指定ターン以降の変更量（追加・削除行数と変更ファイル一覧）を計算する。
  describe('getDiffStats', () => {
    it('should compute correct insertions and deletions', async () => {
      const file = await trackAndEdit(
        'a.txt',
        'line1\nline2\nline3\n',
        'line1\nmodified\nline3\nnewline\n',
      );

      const stats = await service.getDiffStats('p1');
      expect(stats).toBeDefined();
      expect(stats!.insertions).toBeGreaterThan(0);
      expect(stats!.deletions).toBeGreaterThan(0);
      expect(stats!.filesChanged).toContain(file);
    });

    it('should return undefined when disabled', async () => {
      const disabled = new FileHistoryService('s', false, projectDir);
      const stats = await disabled.getDiffStats('p1');
      expect(stats).toBeUndefined();
    });

    it('should return undefined when snapshot not found', async () => {
      const stats = await service.getDiffStats('nonexistent');
      expect(stats).toBeUndefined();
    });
  });

  // 【補足】getTurnDiff: 1 ターン分の差分（ファイルごとの hunk と統計）を作る。UI の /diff ダイアログ
  // （packages/cli/src/ui/hooks/useTurnDiffs.ts）が使う。ターン N の差分は「スナップショット N（変更前）」と
  // 「スナップショット N+1（変更後）。最新ターンなら現在の作業ツリー」の比較になる。
  // 以下の turnDiff / findEntry / fileEntry は p1 の差分と、その中の特定ファイルのエントリーを取り出すヘルパー。
  describe('getTurnDiff', () => {
    const turnDiff = async () => {
      const turn = await service.getTurnDiff('p1');
      expect(turn).toBeDefined();
      return turn!;
    };
    const findEntry = async (file: string) =>
      (await turnDiff()).files.find((f) => f.filePath === basename(file));
    const fileEntry = async (file: string) => {
      const entry = await findEntry(file);
      expect(entry).toBeDefined();
      return entry!;
    };

    it('returns undefined when disabled', async () => {
      const disabled = new FileHistoryService('s', false, projectDir);
      expect(await disabled.getTurnDiff('p1')).toBeUndefined();
    });

    it('returns undefined when the prompt has no snapshot', async () => {
      expect(await service.getTurnDiff('missing')).toBeUndefined();
    });

    // 【補足】p1 の差分（'zero' → 'A'）が、途中のスナップショット削除（p2 を除去）、シリアライズによる
    // 再起動の模擬、新しいターンの追加、rewind を経ても変わらないこと。
    // p2 で作られたファイル（created-in-b.txt）は、p2 削除後も p1 への rewind で正しく削除されることも確認する。
    // removeFileHistorySnapshots は会話の一部を削除する際に対応するスナップショットを除去するユーティリティ。
    it('preserves original diff endpoints across deletion, restart, new turns and rewind', async () => {
      const file = await trackAndEdit('a.txt', 'zero\n', 'A\n');
      const created = at('created-in-b.txt');
      await service.trackEdit(created);
      await writeFile(created, 'created in deleted B');
      await writeFile(file, 'B\n');
      await service.makeSnapshot('p3');
      await writeFile(file, 'C\n');
      const original = await service.getTurnDiff('p1');
      expect(original?.files).toHaveLength(1);
      expect(original?.files[0]?.hunks.flatMap((hunk) => hunk.lines)).toContain(
        '+A',
      );
      service.restoreFromSnapshots(
        removeFileHistorySnapshots(service.getSnapshots(), new Set(['p2'])),
      );
      expect(service.getSnapshots().map((item) => item.promptId)).toEqual([
        'p1',
        'p3',
      ]);
      expect(await service.getTurnDiff('p1')).toEqual(original);
      const persisted = service.getSnapshots().map(serializeSnapshot);
      service.restoreFromSnapshots(deserializeSnapshots(persisted));
      expect(await service.getTurnDiff('p1')).toEqual(original);
      service.restoreFromSnapshots(
        removeFileHistorySnapshots(service.getSnapshots(), new Set(['p3'])),
      );
      const restoredOnlyA = new FileHistoryService(
        'test-session',
        true,
        projectDir,
      );
      restoredOnlyA.restoreFromSnapshots(
        deserializeSnapshots(service.getSnapshots().map(serializeSnapshot)),
      );
      await restoredOnlyA.rewind('p1');
      expect(existsSync(created)).toBe(false);
      await writeFile(created, 'created again');
      await restoredOnlyA.rewind('p1');
      expect(existsSync(created)).toBe(false);
      await writeFile(created, 'created again');
      await writeFile(file, 'new turn\n');
      await service.makeSnapshot('p4');
      await service.trackEdit(created);
      expect(await service.getTurnDiff('p1')).toEqual(original);
      await service.rewind('p1');
      expect(await readFile(file, 'utf8')).toBe('zero\n');
      expect(existsSync(created)).toBe(false);
      expect(await service.getTurnDiff('p1')).toEqual(original);
    });

    it('diffs a turn against the next snapshot', async () => {
      // Mirrors what `client.ts` does on every UserQuery turn: turn 1 starts
      // (makeSnapshot → trackEdit captures the pre-edit state), the tool
      // edits, and turn 2's snapshot becomes turn 1's "after".
      //
      // 日本語
      // `client.ts` が UserQuery のターンごとに行うことを再現する: ターン 1 が始まり（makeSnapshot →
      // trackEdit が編集前の状態を取得）、ツールが編集し、ターン 2 のスナップショットがターン 1 の「変更後」になる。
      const file = await trackAndEdit(
        'a.txt',
        'line1\nline2\nline3\n',
        'line1\nLINE2_EDITED\nline3\n',
      );

      const turn1 = await turnDiff();
      expect(turn1.files).toHaveLength(1);
      // filePath is repo-relative (matches Current source convention). （filePath はリポジトリからの相対パス（現在のソースの慣習に合わせる））
      expect(turn1.files[0].filePath).toBe(basename(file));
      expect(turn1.files[0].linesAdded).toBe(1);
      expect(turn1.files[0].linesRemoved).toBe(1);
      expect(turn1.files[0].isNewFile).toBe(false);
      expect(turn1.files[0].isDeleted).toBe(false);
      expect(turn1.stats.filesChanged).toBe(1);
    });

    // 【補足】次のスナップショットが無い最新ターンは、現在の作業ツリーと比較すること。
    it('compares the latest turn against the live worktree', async () => {
      const file = await track('b.txt', 'before');
      await writeFile(file, 'after-edit-1\nafter-edit-2');

      const turn = await turnDiff();
      expect(turn.files).toHaveLength(1);
      // 2 added lines (or 1 add + content change depending on diff alg) （2 行追加（diff アルゴリズムによっては 1 行追加 + 内容変更））
      expect(
        turn.files[0].linesAdded + turn.files[0].linesRemoved,
      ).toBeGreaterThan(0);
    });

    it('flags newly created files', async () => {
      // The tool creates the file mid-turn 1; trackEdit captures the
      // pre-state (file does not exist) in a snapshot with no other files.
      // ツールがターン 1 の途中でファイルを作る。trackEdit は、他のファイルを含まないスナップショットに
      // 変更前の状態（ファイルが存在しない）を記録する。
      const file = await trackAndEdit('new.txt', undefined, 'fresh content\n');

      const entry = await fileEntry(file);
      expect(entry.isNewFile).toBe(true);
      expect(entry.isDeleted).toBe(false);
      expect(entry.linesAdded).toBeGreaterThan(0);
    });

    it('skips files with no change between snapshots', async () => {
      await track('untouched.txt', 'stable\n');
      // No actual modification before next snapshot. （次のスナップショットまでに実際の変更はしない）
      await service.makeSnapshot('p2');

      const turn1 = await turnDiff();
      // Tracked but identical content: must not appear in the per-turn diff. （追跡されたが内容が同一: ターン差分に現れてはならない）
      expect(turn1.files).toHaveLength(0);
      expect(turn1.stats.filesChanged).toBe(0);
    });

    // Regression for the silent-empty-string bug: a backup with a real
    // backupFileName that is unreadable on disk used to be coerced to '',
    // producing a fake "every line added" diff. The row is now dropped so
    // the dialog doesn't show phantom changes.
    //
    // 日本語
    // 「黙って空文字列にする」不具合の回帰テスト: 実在する backupFileName を持つのにディスク上で読めない
    // バックアップは以前 '' に強制変換され、「全行追加」という偽の差分になっていた。今はその行を落とすので、
    // ダイアログに幻の変更が表示されない。
    it('skips files whose backup file is missing on disk', async () => {
      await trackAndEdit('lostbackup.txt', 'before', 'after');

      // Wipe the backup directory; the snapshot records still point at it. （バックアップディレクトリを消す。スナップショットの記録はまだそれを指している）
      await rm(join(storageDir, 'file-history'), {
        recursive: true,
        force: true,
      });

      expect((await turnDiff()).files).toHaveLength(0);
    });

    it('detects files deleted during a turn', async () => {
      const file = await track('doomed.txt', 'line a\nline b\n');
      // Simulate the tool deleting the file mid-turn. （ツールがターンの途中でファイルを削除したことを模擬する）
      await rm(file);
      await service.makeSnapshot('p2');

      const entry = await fileEntry(file);
      expect(entry.isDeleted).toBe(true);
      expect(entry.isNewFile).toBe(false);
      expect(entry.linesRemoved).toBeGreaterThan(0);
    });

    it('flags binary content with isBinary and skips hunk generation', async () => {
      // PNG-ish header: NUL bytes in the sniff window trip looksBinary. The
      // edit appends more binary bytes so before !== after.
      // PNG 風のヘッダー: 判定範囲内の NUL バイトで looksBinary が真になる。編集でさらにバイナリのバイトを
      // 追加するので、変更前 !== 変更後 になる。
      // 【補足】バイナリは行単位の差分が無意味なので、isBinary を立てて hunk を作らない。
      const file = await trackAndEdit(
        'image.bin',
        '\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR',
        '\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00',
      );

      const entry = await fileEntry(file);
      expect(entry.isBinary).toBe(true);
      expect(entry.hunks).toEqual([]);
    });

    // Files the target snapshot didn't capture (e.g. first tracked in a
    // later turn) must not show up in its diff, or a newer turn's edits
    // would be attributed to an earlier one.
    // 対象スナップショットが取得していないファイル（例: 後のターンで初めて追跡された）は、その差分に
    // 現れてはならない。さもないと、新しいターンの編集が以前のターンのものとして扱われてしまう。
    it('does not attribute later-tracked files to earlier turns', async () => {
      // Turn 1 only edits A; turn 2's snapshot captures A's new state while
      // B does not exist yet and isn't tracked.
      // ターン 1 は A だけを編集する。ターン 2 のスナップショットは A の新しい状態を取得するが、
      // B はまだ存在せず追跡もされていない。
      const fileA = await trackAndEdit('a.txt', 'A1', 'A2');

      // Turn 2 creates B; turn 3's snapshot captures it. （ターン 2 で B を作る。ターン 3 のスナップショットがそれを取得する）
      const fileB = at('b.txt');
      await service.trackEdit(fileB);
      await writeFile(fileB, 'B1');
      await service.makeSnapshot('p3');

      // Turn 1's diff must reference only A, never B. （ターン 1 の差分は A だけを参照し、B は決して含まない）
      const paths = (await turnDiff()).files.map((f) => f.filePath);
      expect(paths).toContain(basename(fileA));
      expect(paths).not.toContain(basename(fileB));
    });

    // Regression for the live-worktree read-failure collapse: a file that
    // is unreadable in the worktree (EACCES, EBUSY, …) used to be treated
    // as deleted with a phantom delete hunk. The row is now dropped so the
    // dialog never reports removals that didn't happen.
    //
    // 日本語
    // 作業ツリーの読み取り失敗が削除扱いに潰れる不具合の回帰テスト: 作業ツリーで読めないファイル
    // （EACCES、EBUSY など）が、以前は削除されたものとして扱われ、幻の削除 hunk が作られていた。
    // 今はその行を落とすので、ダイアログが起きていない削除を報告することはない。
    it('does not synthesize a delete hunk when the live worktree read fails', async () => {
      const file = await track('flaky.txt', 'still here\n');
      await writeFile(file, 'changed\n');

      // Replace the file with a directory so readFile rejects with EISDIR
      // (a non-ENOENT failure that previously masqueraded as deletion).
      // ファイルをディレクトリに置き換えて readFile を EISDIR で失敗させる（以前は削除に見せかけられていた、
      // ENOENT 以外の失敗）。
      await rm(file);
      await mkdir(file);

      // Row dropped because the live endpoint is unreadable, not because
      // the file is gone.
      // 行が落とされるのは、変更後側が読めないからであり、ファイルが無くなったからではない。
      expect(await findEntry(file)).toBeUndefined();
    });

    // Regression for the unbounded structuredPatch allocation: one huge
    // file in history could blow up TUI memory when /diff opens. Oversized
    // rows skip hunk construction but still surface in the file list.
    //
    // 日本語
    // 上限なしの structuredPatch によるメモリ確保の回帰テスト: 履歴中の 1 つの巨大ファイルが、/diff を
    // 開いたときに TUI のメモリを爆発させうる。サイズ超過の行は hunk の構築を省略するが、ファイル一覧には表示される。
    it('flags oversized files instead of allocating large hunks', async () => {
      // 1.5 MB > MAX_DIFF_SIZE_BYTES (1 MB). The edit appends a little so
      // before !== after while both endpoints stay oversized.
      // 1.5 MB > MAX_DIFF_SIZE_BYTES（1 MB）。編集で少し追記するので、両側ともサイズ超過のまま変更前 !== 変更後 になる。
      const big = 'x'.repeat(1_500_000);
      const file = await trackAndEdit('big.txt', big, big + '\nappended\n');

      const entry = await fileEntry(file);
      expect(entry.oversized).toBe(true);
      expect(entry.hunks).toEqual([]);
      // The pre-read size guard bails before allocating, so no line-count
      // delta: stats are 0/0; the row only signals the omission.
      // 読み込み前のサイズチェックがメモリ確保の前に打ち切るので、行数の差分は無い: 統計は 0/0 で、
      // その行は省略されたことを示すだけ。
      expect(entry.linesAdded).toBe(0);
      expect(entry.linesRemoved).toBe(0);
    });

    // Live-worktree branch of the OOM guard: the previous test compares two
    // backups, so it never exercised `readPathWithSizeGuard` on the live
    // file. With a single snapshot, turn 1's `after` is read from the
    // worktree, verifying `stat()` + open/fstat there.
    //
    // 日本語
    // メモリ不足（OOM）対策の作業ツリー側の分岐: 前のテストは 2 つのバックアップを比較するので、
    // 作業ツリーのファイルに対する `readPathWithSizeGuard` を一度も通らない。スナップショットが 1 つだけなら、
    // ターン 1 の変更後は作業ツリーから読まれるので、そこでの `stat()` + open/fstat を検証できる。
    it('flags oversized in the live-worktree branch (latest-turn endpoint)', async () => {
      const file = await track('live-big.txt', 'tiny seed\n');
      // Inflate past MAX_DIFF_SIZE_BYTES so the worktree-side guard trips. （作業ツリー側のガードが働くよう、MAX_DIFF_SIZE_BYTES を超えるまで膨らませる）
      await writeFile(file, 'x'.repeat(1_500_000));

      const entry = await fileEntry(file);
      expect(entry.oversized).toBe(true);
      expect(entry.hunks).toEqual([]);
      expect(entry.linesAdded).toBe(0);
      expect(entry.linesRemoved).toBe(0);
      // Worktree exists at read time → not flagged as a deletion. （読み取り時に作業ツリーのファイルは存在する → 削除とは判定されない）
      expect(entry.isDeleted).toBe(false);
    });

    // Mixed-size endpoints: only `after` trips the cap. The discriminated
    // union must still narrow `.exists` when the two sides return different
    // `kind`s.
    //
    // 日本語
    // サイズの混在した両端: 変更後だけが上限を超える。両側が異なる `kind` を返しても、判別可能な
    // ユニオン型（discriminated union）で `.exists` を正しく絞り込めなければならない。
    // 【補足】判別可能なユニオン型は、共通の `kind` フィールドの値で型を区別する TypeScript の手法
    // （Java の sealed interface + パターンマッチに近い）。
    it('handles mixed-size endpoints (small before, oversized after)', async () => {
      // Grow past the cap *before* snapshot p2 captures it as a backup. （スナップショット p2 がバックアップとして取得する「前に」上限を超えるまで大きくする）
      const file = await trackAndEdit(
        'mixed-big.txt',
        'tiny seed\n',
        'x'.repeat(1_500_000),
      );

      const entry = await fileEntry(file);
      expect(entry.oversized).toBe(true);
      // Before existed (tiny content), so neither new nor a deletion even
      // though after is oversized.
      // 変更前は存在した（小さな内容）ので、変更後がサイズ超過でも、新規ファイルでも削除でもない。
      expect(entry.isNewFile).toBe(false);
      expect(entry.isDeleted).toBe(false);
    });

    // filesOmitted must be 0 on the happy path and present on every TurnDiff
    // (regression: a forgotten field default would leave the dialog's
    // truncation indicator silent under cap pressure).
    //
    // 日本語
    // filesOmitted は正常系では 0 で、すべての TurnDiff に含まれていなければならない（回帰: フィールドの
    // 既定値を入れ忘れると、上限に達したときにダイアログの「省略あり」表示が出なくなる）。
    it('reports stats.filesOmitted === 0 when below the per-turn cap', async () => {
      await trackAndEdit('omit-baseline.txt', 'a\n', 'a\nb\n');

      expect((await turnDiff()).stats.filesOmitted).toBe(0);
    });
  });
});
