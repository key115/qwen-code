/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: file-history.ts の FileHistoryManager（AI がツールでファイルを編集する前に
// 元の内容をバックアップし、「あるメッセージ時点」へ巻き戻す（rewind）チェックポイント機能）のテスト。
// 本物のファイルシステムを一時ディレクトリ上で使い、失敗させたい箇所だけ fs の関数を spy で差し替える。
// 主な検証テーマ:
//   1. バックアップ取得（capture）の途中失敗: 不完全なバックアップを公開せず「取得失敗」として記録し、
//      巻き戻し時は推測で別の版を使わずに失敗ファイルとして報告する
//   2. プレビュー（getDiffStats）と実際の巻き戻し（rewindDetailed）で同じ失敗内容を報告する
//   3. 作業ディレクトリ（checkout / worktree）の切り替え・セッション再開（resume）・fork 時の扱い
//   4. バックアップの版管理、権限（mode）の復元、新規ファイルの削除、transcript への記録タイミング
// テスト名の一部は中国語なので、各テストの直前に【補足】で日本語の意味を書いている。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  deleteFileCheckpointSession,
  FileHistoryManager,
} from './file-history.js';

// 【補足】node:fs/promises を「本物の実装をそのまま展開したモジュール」としてモックする。ESM の名前空間
// オブジェクトは読み取り専用で vi.spyOn できないため、こうしておくと各テストで fs.copyFile などを spy で差し替えられる。
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

// 【補足】テストごとに一意の一時ディレクトリを作り、Storage.getGlobalConfigDir()（本来は ~/.qwen 等の
// 設定ディレクトリ）をそこへ向ける。バックアップは <tempDir>/file-history/<sessionId>/ に作られる。
// 各テスト後に spy を戻してディレクトリごと削除する。
let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'file-history-'));
  vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(tempDir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('FileHistoryManager', () => {
  // 【補足】バックアップ取得の 3 段階（copyFile = 一時ファイルへコピー、chmod = 権限設定、rename = 正式名へ
  // 公開）のどこで失敗しても、(1) trackEdit は例外を投げずに完了し（編集自体は止めない）、
  // (2) captureFailed: true が記録され、(3) バックアップディレクトリに中途半端なファイルが残らず、
  // (4) 巻き戻しのプレビューと実行が同じ「使えるバックアップがない」エラーを返すことを確認する。
  // copyFile の場合は「途中まで書いてから失敗する」状況を再現している。
  it.each(['copyFile', 'chmod', 'rename'] as const)(
    'does not publish incomplete contents when %s fails',
    async (phase) => {
      const file = path.join(tempDir, 'file.txt');
      const backupDir = path.join(tempDir, 'file-history', 'session-1');
      const manager = new FileHistoryManager({
        cwd: tempDir,
        sessionId: 'session-1',
      });
      await fs.writeFile(file, 'original');
      await fs.mkdir(backupDir, { recursive: true });
      await manager.makeSnapshot('m1');
      if (phase === 'copyFile') {
        vi.spyOn(fs, 'copyFile').mockImplementationOnce(
          async (_source, target) => {
            await fs.writeFile(target, 'partial');
            throw new Error('copy interrupted');
          },
        );
      } else
        vi.spyOn(fs, phase).mockRejectedValueOnce(
          new Error('capture interrupted'),
        );
      await expect(manager.trackEdit(file, 'm1')).resolves.toBeUndefined();
      const backup = manager.getSnapshots()[0].trackedFileBackups['file.txt'];
      expect(backup.captureFailed).toBe(true);
      expect(typeof backup.backupFileName).toBe('string');
      expect(await fs.readdir(backupDir)).toEqual([]);
      expect(await fs.readFile(file, 'utf8')).toBe('original');
      const preview = await manager.getDiffStats('m1');
      const result = await manager.rewindDetailed('m1');
      expect(preview?.failedFiles).toEqual(result.failedFiles);
      expect(result.failedFiles).toEqual([
        {
          path: file,
          error: 'No usable backup was captured for this checkpoint.',
        },
      ]);
    },
  );

  // 【補足】m1 では正常にバックアップを取り、m2 のスナップショット作成時（変更済みファイルの再バックアップ）に
  // chmod を失敗させる。m2 は失敗扱いとなり、古い m1 のバックアップで代用して巻き戻したりしない
  // （m2 への巻き戻しはファイルを変えずに失敗報告）。その後 m3 で成功しても m2 は修復されず、
  // m1 への巻き戻しは引き続き成功する（新規ファイルだった場合は削除、既存なら 'A' に戻る）。
  it.each([false, true])(
    'preserves the old checkpoint without substituting it for a failed capture (new file: %s)',
    async (newFile) => {
      const file = path.join(tempDir, 'file.txt');
      const manager = new FileHistoryManager({
        cwd: tempDir,
        sessionId: 'session-1',
      });
      if (!newFile) await fs.writeFile(file, 'A');
      await manager.makeSnapshot('m1');
      await manager.trackEdit(file, 'm1');
      await fs.writeFile(file, 'accepted B');
      vi.spyOn(fs, 'chmod').mockRejectedValueOnce(
        Object.assign(new Error('backup disappeared'), { code: 'ENOENT' }),
      );
      await expect(manager.makeSnapshot('m2')).resolves.toBeUndefined();
      await manager.trackEdit(file, 'm2');
      await fs.writeFile(file, 'edited C');

      expect(
        manager.getSnapshots()[1].trackedFileBackups['file.txt'].captureFailed,
      ).toBe(true);
      expect(await manager.hasAnyChanges('m2')).toBe(true);
      expect(await manager.getDiffStats('m2')).toMatchObject({
        filesChanged: [],
        failedFiles: [{ path: file }],
      });
      expect(await manager.rewindDetailed('m2')).toMatchObject({
        filesChanged: [],
        failedFiles: [{ path: file }],
      });
      expect(await fs.readFile(file, 'utf8')).toBe('edited C');

      // A later successful capture is a new checkpoint, not a repair of m2.
      // 日本語: 後から成功したバックアップは新しいチェックポイントであって、m2 の修復ではない。
      await manager.makeSnapshot('m3');
      await manager.trackEdit(file, 'm3');
      await fs.writeFile(file, 'D');
      expect((await manager.rewindDetailed('m3')).failedFiles).toEqual([]);
      expect(await fs.readFile(file, 'utf8')).toBe('edited C');
      expect((await manager.rewindDetailed('m2')).failedFiles).toHaveLength(1);
      expect((await manager.rewindDetailed('m1')).failedFiles).toEqual([]);
      if (newFile)
        await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await fs.readFile(file, 'utf8')).toBe('A');
    },
  );

  // 【補足】最初のバックアップ取得に失敗したファイルについて:
  //   - 同じターン内でさらに編集しても再取得しない（chmod は 1 回しか呼ばれない。後の内容を元の内容と誤認しないため）
  //   - recordSnapshot（transcript への記録）にも captureFailed: true が残る
  //   - JSON 化して別セッションへ厳密コピー（strictBackupCopy）で fork しても失敗状態が引き継がれ、
  //     巻き戻しでは健全なファイルだけ復元し、失敗ファイルは報告して触らない
  it('keeps a failed first capture through same-turn edits, JSON resume and strict fork', async () => {
    const file = path.join(tempDir, 'failed.txt');
    const healthy = path.join(tempDir, 'healthy.txt');
    const recordSnapshot = vi.fn();
    const manager = new FileHistoryManager({
      cwd: tempDir,
      sessionId: 'source',
      recordSnapshot,
    });
    await fs.writeFile(file, 'original A');
    await fs.writeFile(healthy, 'healthy before');
    await manager.makeSnapshot('earlier');
    await manager.makeSnapshot('m1');
    await manager.trackEdit(healthy, 'm1');
    const capture = vi
      .spyOn(fs, 'chmod')
      .mockRejectedValueOnce(new Error('capture failed'));
    await expect(manager.trackEdit(file, 'm1')).resolves.toBeUndefined();
    await fs.writeFile(file, 'B');
    await manager.trackEdit(file, 'm1');
    await fs.writeFile(file, 'C');
    expect(capture).toHaveBeenCalledTimes(1);
    expect(
      recordSnapshot.mock.calls.at(-1)?.[0].snapshot.trackedFileBackups[
        'failed.txt'
      ].captureFailed,
    ).toBe(true);
    expect((await manager.rewindDetailed('earlier')).failedFiles).toHaveLength(
      1,
    );
    expect(await fs.readFile(file, 'utf8')).toBe('C');

    const fork = new FileHistoryManager({ cwd: tempDir, sessionId: 'fork' });
    await expect(
      fork.rehydrateFromResume({
        snapshots: JSON.parse(JSON.stringify(manager.getSnapshots())),
        sourceSessionId: 'source',
        strictBackupCopy: true,
      }),
    ).resolves.toBeUndefined();
    await fs.writeFile(healthy, 'healthy edited');
    const result = await fork.rewindDetailed('m1');
    expect(result.filesChanged).toEqual([healthy]);
    expect(result.failedFiles).toEqual([
      { path: file, error: expect.stringContaining('No usable backup') },
    ]);
    expect(await fs.readFile(file, 'utf8')).toBe('C');
    expect(await fs.readFile(healthy, 'utf8')).toBe('healthy before');
  });

  // 【補足】スナップショット準備中に元ファイルの stat（存在・状態の確認）が EACCES で失敗した場合も、
  // 「取得不能（captureFailed）」として記録する。
  it('records unavailable when source inspection fails while preparing a snapshot', async () => {
    const file = path.join(tempDir, 'file.txt');
    const manager = new FileHistoryManager({
      cwd: tempDir,
      sessionId: 'session-1',
    });
    await fs.writeFile(file, 'A');
    await manager.makeSnapshot('m1');
    await manager.trackEdit(file, 'm1');
    vi.spyOn(fs, 'stat').mockRejectedValueOnce(
      Object.assign(new Error('denied'), { code: 'EACCES' }),
    );
    await manager.makeSnapshot('m2');
    expect(
      manager.getSnapshots()[1].trackedFileBackups['file.txt'].captureFailed,
    ).toBe(true);
  });

  // 【補足】バックアップディレクトリごと消えた場合、巻き戻しとプレビューが同じ
  // 「The checkpoint backup is missing.」を返す。元ファイルが無い場合も同じで、既存ファイルは変更されない。
  it.each([false, true])(
    'reports the same missing backup error in preview and rewind (source missing: %s)',
    async (sourceMissing) => {
      const file = path.join(tempDir, 'file.txt');
      const manager = new FileHistoryManager({
        cwd: tempDir,
        sessionId: 'session-1',
      });
      await fs.writeFile(file, 'before');
      await manager.makeSnapshot('m1');
      await manager.trackEdit(file, 'm1');
      await fs.rm(path.join(tempDir, 'file-history', 'session-1'), {
        recursive: true,
      });
      if (sourceMissing) await fs.unlink(file);
      const expected = [
        { path: file, error: 'The checkpoint backup is missing.' },
      ];
      expect((await manager.rewindDetailed('m1')).failedFiles).toEqual(expected);
      expect((await manager.getDiffStats('m1'))?.failedFiles).toEqual(expected);
      if (!sourceMissing) expect(await fs.readFile(file, 'utf8')).toBe('before');
    },
  );

  // 【補足】読み取り時の権限エラー（EACCES）は「バックアップが無い」と言い換えず、元のエラーメッセージ
  // （permission denied）のまま報告する。原因を誤解させないため。
  it('preserves permission errors instead of reporting a missing backup', async () => {
    const file = path.join(tempDir, 'file.txt');
    const manager = new FileHistoryManager({
      cwd: tempDir,
      sessionId: 'session-1',
    });
    await fs.writeFile(file, 'before');
    await manager.makeSnapshot('m1');
    await manager.trackEdit(file, 'm1');
    const denied = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    vi.spyOn(fs, 'readFile').mockRejectedValueOnce(denied);
    expect((await manager.getDiffStats('m1'))?.failedFiles).toEqual([
      { path: file, error: 'permission denied' },
    ]);
    vi.spyOn(fs, 'stat').mockRejectedValueOnce(denied);
    expect((await manager.rewindDetailed('m1')).failedFiles).toEqual([
      { path: file, error: 'permission denied' },
    ]);
    expect(await fs.readFile(file, 'utf8')).toBe('before');
  });

  // 【補足】m2 時点で「ファイルが存在しない」と明示的に記録されていれば、m2 への巻き戻しは（m1 の
  // 最初の内容に戻すのではなく）ファイルを削除した状態にする。
  it('honors an explicit absent-file checkpoint instead of falling back to the first contents', async () => {
    const file = path.join(tempDir, 'file.txt');
    const manager = new FileHistoryManager({
      cwd: tempDir,
      sessionId: 'session-1',
    });
    await fs.writeFile(file, 'before');
    await manager.makeSnapshot('m1');
    await manager.trackEdit(file, 'm1');
    await fs.unlink(file);
    await manager.makeSnapshot('m2');
    await fs.writeFile(file, 'recreated');
    expect((await manager.rewindDetailed('m2')).failedFiles).toEqual([]);
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】transcript への記録（recordSnapshot）が例外（例: ディスクフル）を投げても、編集は継続でき、
  // メモリ上の「取得失敗」状態は保持される（巻き戻しで失敗が報告され、ファイルは変更されない）。
  it('keeps editing and in-process failure state when checkpoint recording fails', async () => {
    const file = path.join(tempDir, 'file.txt');
    const manager = new FileHistoryManager({
      cwd: tempDir,
      sessionId: 'session-1',
      recordSnapshot: () => {
        throw new Error('disk full');
      },
    });
    await fs.writeFile(file, 'before');
    await manager.makeSnapshot('m1');
    vi.spyOn(fs, 'chmod').mockRejectedValueOnce(new Error('capture failed'));
    await expect(manager.trackEdit(file, 'm1')).resolves.toBeUndefined();
    await fs.writeFile(file, 'after');
    expect((await manager.rewindDetailed('m1')).failedFiles).toHaveLength(1);
    expect(await fs.readFile(file, 'utf8')).toBe('after');
  });

  // 【補足】checkpointRoot を指定しなければ、バックアップはグローバル設定ディレクトリ配下
  // （<設定ディレクトリ>/file-history/<sessionId>）に置かれる。
  it('keeps the default checkpoint root under the global config directory', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const filePath = path.join(workspaceDir, 'existing.txt');
    await fs.writeFile(filePath, 'before');
    const manager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });

    await manager.makeSnapshot('message-1');
    await manager.trackEdit(filePath, 'message-1');

    expect(
      await fs.readdir(path.join(tempDir, 'file-history', 'session-1')),
    ).not.toHaveLength(0);
  });

  // 【補足】checkpointRoot を明示すると、別インスタンス（再起動後の再開を想定）でも同じ場所のバックアップを
  // 使って巻き戻せる。restoreStateFromSnapshots は永続化されたスナップショットからメモリ状態を復元するメソッド。
  it('keeps checkpoint blobs in an explicit persistent root across manager instances', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const checkpointRoot = path.join(tempDir, 'persistent-checkpoints');
    const filePath = path.join(workspaceDir, 'existing.txt');
    await fs.writeFile(filePath, 'before');

    const first = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
      checkpointRoot,
    });
    await first.makeSnapshot('message-1');
    await first.trackEdit(filePath, 'message-1');
    await fs.writeFile(filePath, 'after');

    const resumed = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
      checkpointRoot,
    });
    resumed.restoreStateFromSnapshots(first.getSnapshots());
    await resumed.rewind('message-1');

    expect(await fs.readFile(filePath, 'utf8')).toBe('before');
    expect(await fs.readdir(path.join(checkpointRoot, 'session-1'))).not.toHaveLength(0);
  });

  // 【補足】永続化されるスナップショットには、それを作った作業ディレクトリ（cwd）の絶対パスが記録される。
  it('records the checkout that produced each persisted snapshot', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const filePath = path.join(workspaceDir, 'existing.txt');
    await fs.writeFile(filePath, 'before');
    const manager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });

    await manager.makeSnapshot('message-1');
    await manager.trackEdit(filePath, 'message-1');

    expect(manager.getSnapshots()[0]).toMatchObject({
      cwd: path.resolve(workspaceDir),
    });
  });

  // 【補足】別の checkout（cwd が異なる）で作られたスナップショットは復元しない。相対パスが別の
  // ディレクトリのファイルを指してしまい、無関係なファイルを巻き戻す危険があるため。
  it('does not restore snapshots produced by a different checkout', () => {
    const manager = new FileHistoryManager({
      cwd: path.join(tempDir, 'worktree'),
      sessionId: 'session-1',
    });

    manager.restoreStateFromSnapshots([
      {
        messageId: 'message-original',
        cwd: path.join(tempDir, 'original'),
        trackedFileBackups: {
          'src/example.ts': {
            backupFileName: 'backup',
            version: 1,
            backupTime: new Date(),
          },
        },
        timestamp: new Date(),
      },
    ]);

    expect(manager.getSnapshots()).toEqual([]);
  });

  // 【補足】cwd を持たない旧形式（legacy）のスナップショットは、acceptLegacySnapshots: false
  // （Worktree セッション）では復元しない。どの checkout で作られたか判別できないため。
  it('does not restore legacy snapshots in a Worktree session', () => {
    const manager = new FileHistoryManager({
      cwd: path.join(tempDir, 'worktree'),
      sessionId: 'session-1',
      acceptLegacySnapshots: false,
    });

    manager.restoreStateFromSnapshots([
      {
        messageId: 'message-legacy',
        trackedFileBackups: {
          'src/example.ts': {
            backupFileName: 'backup',
            version: 1,
            backupTime: new Date(),
          },
        },
        timestamp: new Date(),
      },
    ]);

    expect(manager.getSnapshots()).toEqual([]);
  });

  // 【補足】同じターンの途中で rebaseCwd() により作業ディレクトリ（worktree）を切り替えた場合:
  //   - 追跡中ファイルの集合はリセットされ、旧 checkout のバックアップを新 checkout のファイルに流用しない
  //   - 新 checkout 側の編集は巻き戻せ、旧 checkout のファイルには触れない
  //   - 再起動後（新インスタンスで復元）も新 checkout 側の巻き戻しができる
  it('keeps same-turn edits rewindable after changing checkout without reusing old backups', async () => {
    const originalCwd = await fs.mkdtemp(path.join(tempDir, 'original-'));
    const worktreeCwd = await fs.mkdtemp(path.join(tempDir, 'worktree-'));
    const filePath = path.join(originalCwd, 'existing.txt');
    const worktreeFilePath = path.join(worktreeCwd, 'existing.txt');
    await fs.writeFile(filePath, 'original before');
    await fs.writeFile(worktreeFilePath, 'worktree before');
    const manager = new FileHistoryManager({
      cwd: originalCwd,
      sessionId: 'session-1',
    });

    await manager.makeSnapshot('message-1');
    await manager.trackEdit(filePath, 'message-1');
    await fs.writeFile(filePath, 'original after');
    manager.rebaseCwd(worktreeCwd);

    expect(manager.getState().trackedFiles).toEqual(new Set());
    await manager.trackEdit(worktreeFilePath, 'message-1');
    await fs.writeFile(worktreeFilePath, 'worktree after');
    await manager.rewind('message-1');

    expect(await fs.readFile(worktreeFilePath, 'utf8')).toBe('worktree before');
    expect(await fs.readFile(filePath, 'utf8')).toBe('original after');

    const resumed = new FileHistoryManager({
      cwd: worktreeCwd,
      sessionId: 'session-1',
    });
    resumed.restoreStateFromSnapshots(manager.getSnapshots());
    await fs.writeFile(worktreeFilePath, 'changed after restart');
    await resumed.rewind('message-1');
    expect(await fs.readFile(worktreeFilePath, 'utf8')).toBe('worktree before');
  });

  // 【補足】旧 checkout のファイルのバックアップ（copyFile）が実行中の間に rebaseCwd() した場合、
  // その進行中のバックアップを切り替え後に公開してはならないことを確認する。
  // startCopy / releaseCopy は外から resolve できる Promise の resolve 関数で、
  // 「コピー開始を待つ → 切り替え → コピー再開」という競合状態（race condition）を意図的に作り出している。
  it('does not publish an in-flight backup from the old checkout after rebinding', async () => {
    const originalCwd = await fs.mkdtemp(path.join(tempDir, 'original-'));
    const worktreeCwd = await fs.mkdtemp(path.join(tempDir, 'worktree-'));
    const originalFile = path.join(originalCwd, 'existing.txt');
    const worktreeFile = path.join(worktreeCwd, 'existing.txt');
    await fs.writeFile(originalFile, 'original content');
    await fs.writeFile(worktreeFile, 'worktree content');
    const manager = new FileHistoryManager({
      cwd: originalCwd,
      sessionId: 'session-1',
    });
    await manager.makeSnapshot('message-1');
    let startCopy!: () => void;
    let releaseCopy!: () => void;
    const copyStarted = new Promise<void>((resolve) => {
      startCopy = resolve;
    });
    const copyReleased = new Promise<void>((resolve) => {
      releaseCopy = resolve;
    });
    const copyFile = fs.copyFile;
    vi.spyOn(fs, 'copyFile').mockImplementation(async (source, target, mode) => {
      if (source === originalFile) {
        startCopy();
        await copyReleased;
      }
      await copyFile(source, target, mode);
    });
    const edit = manager.trackEdit(originalFile, 'message-1');
    await copyStarted;
    manager.rebaseCwd(worktreeCwd);
    releaseCopy();
    await edit;
    await manager.trackEdit(worktreeFile, 'message-1');
    await fs.writeFile(worktreeFile, 'changed');
    await manager.rewind('message-1');
    expect(await fs.readFile(worktreeFile, 'utf8')).toBe('worktree content');
  });

  // 【補足】deleteFileCheckpointSession は指定セッションのディレクトリだけを削除する。
  // '../outside' のようなパストラバーサル（ディレクトリの外を指す ID）は拒否される（セキュリティ対策）。
  it('deletes only the requested Session checkpoint directory', async () => {
    const checkpointRoot = path.join(tempDir, 'persistent-checkpoints');
    await fs.mkdir(path.join(checkpointRoot, 'session-1'), { recursive: true });
    await fs.mkdir(path.join(checkpointRoot, 'session-2'), { recursive: true });

    await deleteFileCheckpointSession(checkpointRoot, 'session-1');

    await expect(fs.stat(path.join(checkpointRoot, 'session-1'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.stat(path.join(checkpointRoot, 'session-2'))).resolves.toBeDefined();
    await expect(
      deleteFileCheckpointSession(checkpointRoot, '../outside'),
    ).rejects.toThrow('Invalid file checkpoint Session id');
  });

  // 【補足】テスト名の訳: 「ファイルがその後変更されていなければ、新しいバックアップ版を重複して作らない」。
  // message-2 で変更後の内容を版 2 として保存し、変更のない message-3 では同じ版・同じバックアップファイルを再利用する。
  it('未继续修改文件时不会重复创建新备份版本', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const manager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });
    const filePath = path.join(workspaceDir, 'existing.txt');

    await fs.writeFile(filePath, 'before');

    await manager.makeSnapshot('message-1');
    await manager.trackEdit(filePath, 'message-1');
    await fs.writeFile(filePath, 'after');
    await manager.makeSnapshot('message-2');
    await manager.makeSnapshot('message-3');

    const snapshots = manager.getSnapshots();
    const prompt2Backup =
      snapshots[1].trackedFileBackups[path.relative(workspaceDir, filePath)];
    const prompt3Backup =
      snapshots[2].trackedFileBackups[path.relative(workspaceDir, filePath)];

    expect(prompt2Backup.version).toBe(2);
    expect(prompt3Backup.version).toBe(2);
    expect(prompt3Backup.backupFileName).toBe(prompt2Backup.backupFileName);
  });

  // 【補足】テスト名の訳: 「作成前のスナップショットへ rewind すると、新規ファイルは削除される」。
  it('rewind 到创建前快照时会删除新文件', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const manager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });
    const filePath = path.join(workspaceDir, 'new-file.txt');

    await manager.makeSnapshot('message-1');
    await manager.trackEdit(filePath, 'message-1');
    await fs.writeFile(filePath, 'hello');
    await manager.makeSnapshot('message-2');

    expect(await fs.readFile(filePath, 'utf8')).toBe('hello');

    await manager.rewind('message-1');

    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】テスト名の訳: 「rewind は既存ファイルの内容と権限を復元する」。mode & 0o777 で権限ビットだけを比較する。
  it('rewind 会恢复已有文件的内容和权限', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const manager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });
    const filePath = path.join(workspaceDir, 'existing.txt');

    await fs.writeFile(filePath, 'before');
    await fs.chmod(filePath, 0o744);

    await manager.makeSnapshot('message-1');
    await manager.trackEdit(filePath, 'message-1');
    await fs.writeFile(filePath, 'after');
    await fs.chmod(filePath, 0o600);
    await manager.makeSnapshot('message-2');

    await manager.rewind('message-1');

    expect(await fs.readFile(filePath, 'utf8')).toBe('before');
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o744);
  });

  // 【補足】テスト名の訳: 「rewind 中に 1 ファイルの復元が失敗しても、他のファイルの処理は続ける」。
  // first のバックアップを消しておき、first は失敗として報告・未変更、second は復元されることを確認。
  it('rewind 遇到单个文件恢复失败时会继续处理其他文件', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const manager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });
    const firstFilePath = path.join(workspaceDir, 'first.txt');
    const secondFilePath = path.join(workspaceDir, 'second.txt');

    await fs.writeFile(firstFilePath, 'first-before');
    await fs.writeFile(secondFilePath, 'second-before');

    await manager.makeSnapshot('message-1');
    await manager.trackEdit(firstFilePath, 'message-1');
    await manager.trackEdit(secondFilePath, 'message-1');
    await fs.writeFile(firstFilePath, 'first-after');
    await fs.writeFile(secondFilePath, 'second-after');
    await manager.makeSnapshot('message-2');

    const snapshots = manager.getSnapshots();
    const missingBackupFileName =
      snapshots[0].trackedFileBackups[
        path.relative(workspaceDir, firstFilePath)
      ].backupFileName;

    await fs.rm(
      path.join(tempDir, 'file-history', 'session-1', missingBackupFileName!),
    );

    const result = await manager.rewindDetailed('message-1');

    expect(result.filesChanged).toEqual([secondFilePath]);
    expect(result.failedFiles).toEqual([
      expect.objectContaining({
        path: firstFilePath,
        error: expect.any(String),
      }),
    ]);
    expect(await fs.readFile(firstFilePath, 'utf8')).toBe('first-after');
    expect(await fs.readFile(secondFilePath, 'utf8')).toBe('second-before');
  });

  // 【補足】テスト名の訳: 「新しいセッションへ resume すると、バックアップを移行し rewind も引き続きできる」。
  // rehydrateFromResume が session-1 のバックアップを session-2 のディレクトリへコピーする。
  it('resume 到新 session 时会迁移备份并继续支持 rewind', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const sourceManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });
    const filePath = path.join(workspaceDir, 'existing.txt');

    await fs.writeFile(filePath, 'before');
    await sourceManager.makeSnapshot('message-1');
    await sourceManager.trackEdit(filePath, 'message-1');
    await fs.writeFile(filePath, 'after');
    await sourceManager.makeSnapshot('message-2');

    const snapshots = sourceManager.getSnapshots();
    const backupFileName =
      snapshots[1].trackedFileBackups[path.relative(workspaceDir, filePath)]
        .backupFileName;

    const resumedManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-2',
    });

    await resumedManager.rehydrateFromResume({
      sourceSessionId: 'session-1',
      snapshots,
    });

    expect(
      await fs.stat(
        path.join(tempDir, 'file-history', 'session-2', backupFileName!),
      ),
    ).toBeDefined();

    await resumedManager.rewind('message-1');

    expect(await fs.readFile(filePath, 'utf8')).toBe('before');
  });

  // 【補足】テスト名の訳: 「copyBackupFiles=false のときはメモリ状態だけ復元し、バックアップはコピーしない」。
  it('copyBackupFiles=false 时只恢复内存状态，不再复制备份', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const sourceManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });
    const filePath = path.join(workspaceDir, 'existing.txt');

    await fs.writeFile(filePath, 'before');
    await sourceManager.makeSnapshot('message-1');
    await sourceManager.trackEdit(filePath, 'message-1');
    const snapshots = sourceManager.getSnapshots();

    const resumedManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-2',
    });
    await resumedManager.rehydrateFromResume({
      sourceSessionId: 'session-1',
      snapshots,
      copyBackupFiles: false,
    });

    expect(resumedManager.getSnapshots()).toHaveLength(snapshots.length);
    await expect(
      fs.stat(path.join(tempDir, 'file-history', 'session-2')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】テスト名の訳: 「resume でバックアップを移行する際、欠けたファイルはスキップして他のバックアップの復元を続ける」。
  // 厳密モードでないので、欠けたバックアップがあっても例外にならず、復元できるものだけ巻き戻せる。
  it('resume 迁移备份时遇到缺失文件会跳过并继续恢复其他备份', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const sourceManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });
    const firstFilePath = path.join(workspaceDir, 'first.txt');
    const secondFilePath = path.join(workspaceDir, 'second.txt');

    await fs.writeFile(firstFilePath, 'first-before');
    await fs.writeFile(secondFilePath, 'second-before');
    await sourceManager.makeSnapshot('message-1');
    await sourceManager.trackEdit(firstFilePath, 'message-1');
    await sourceManager.trackEdit(secondFilePath, 'message-1');
    await fs.writeFile(firstFilePath, 'first-after');
    await fs.writeFile(secondFilePath, 'second-after');
    await sourceManager.makeSnapshot('message-2');

    const snapshots = sourceManager.getSnapshots();
    const missingBackupFileName =
      snapshots[0].trackedFileBackups[
        path.relative(workspaceDir, firstFilePath)
      ].backupFileName;
    const copiedBackupFileName =
      snapshots[0].trackedFileBackups[
        path.relative(workspaceDir, secondFilePath)
      ].backupFileName;

    await fs.rm(
      path.join(tempDir, 'file-history', 'session-1', missingBackupFileName!),
    );

    const resumedManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-2',
    });

    await resumedManager.rehydrateFromResume({
      sourceSessionId: 'session-1',
      snapshots,
    });

    await expect(
      fs.stat(
        path.join(tempDir, 'file-history', 'session-2', copiedBackupFileName!),
      ),
    ).resolves.toBeDefined();
    await expect(
      fs.stat(
        path.join(tempDir, 'file-history', 'session-2', missingBackupFileName!),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    const changedFiles = await resumedManager.rewind('message-1');

    expect(changedFiles).toEqual([secondFilePath]);
    expect(await fs.readFile(firstFilePath, 'utf8')).toBe('first-after');
    expect(await fs.readFile(secondFilePath, 'utf8')).toBe('second-before');
  });

  // 【補足】テスト名の訳: 「Fork の厳密移行（strictBackupCopy）でバックアップが欠けていたら失敗し、
  // 中途半端なコピー先ディレクトリを片付ける」。
  it('Fork 严格迁移遇到缺失备份时失败并清理不完整目标目录', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const sourceManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });
    const filePath = path.join(workspaceDir, 'existing.txt');

    await fs.writeFile(filePath, 'before');
    await sourceManager.makeSnapshot('message-1');
    await sourceManager.trackEdit(filePath, 'message-1');
    const snapshots = sourceManager.getSnapshots();
    const backupFileName =
      snapshots[0].trackedFileBackups[path.relative(workspaceDir, filePath)]
        .backupFileName;
    await fs.rm(
      path.join(tempDir, 'file-history', 'session-1', backupFileName!),
    );

    const resumedManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-2',
    });

    await expect(
      resumedManager.rehydrateFromResume({
        sourceSessionId: 'session-1',
        snapshots,
        strictBackupCopy: true,
      }),
    ).rejects.toThrow('failed to copy 1 checkpoint backup file');
    await expect(
      fs.stat(path.join(tempDir, 'file-history', 'session-2')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】テスト名の訳: 「Fork の厳密移行は、コピー先セッションに残っていた古いバックアップを片付ける」。
  it('Fork 严格迁移会清理目标 Session 的残留备份', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const sourceManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
    });
    const filePath = path.join(workspaceDir, 'existing.txt');

    await fs.writeFile(filePath, 'before');
    await sourceManager.makeSnapshot('message-1');
    await sourceManager.trackEdit(filePath, 'message-1');
    const snapshots = sourceManager.getSnapshots();
    const targetDir = path.join(tempDir, 'file-history', 'session-2');
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'stale-backup'), 'stale');

    const resumedManager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-2',
    });
    await resumedManager.rehydrateFromResume({
      sourceSessionId: 'session-1',
      snapshots,
      strictBackupCopy: true,
    });

    await expect(
      fs.stat(path.join(targetDir, 'stale-backup')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readdir(targetDir)).resolves.not.toHaveLength(0);
  });

  // 【補足】テスト名の訳: 「実際のファイルバックアップがあるときだけ transcript にスナップショットを書く」。
  // makeSnapshot だけでは記録せず、trackEdit で実バックアップができた時点で isSnapshotUpdate: false として記録する。
  it('只在有真实文件备份时写 transcript 快照', async () => {
    const workspaceDir = await fs.mkdtemp(path.join(tempDir, 'workspace-'));
    const recordSnapshot = vi.fn();
    const manager = new FileHistoryManager({
      cwd: workspaceDir,
      sessionId: 'session-1',
      recordSnapshot,
    });
    const filePath = path.join(workspaceDir, 'existing.txt');

    await fs.writeFile(filePath, 'before');
    await manager.makeSnapshot('message-1');
    expect(recordSnapshot).not.toHaveBeenCalled();

    await manager.trackEdit(filePath, 'message-1');

    expect(recordSnapshot).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        messageId: 'message-1',
        isSnapshotUpdate: false,
      }),
    );
  });
});
