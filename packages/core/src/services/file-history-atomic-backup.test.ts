/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FileHistoryService（fileHistoryService.ts）のバックアップ作成が
// 「アトミックに公開（publish）される」ことを検証するテスト。
// バックアップは次の手順で作られる想定:
//   1. 元ファイルを一意な一時ファイル（*.tmp）へ copyFile
//   2. chmod で元ファイルと同じ権限にする
//   3. fsync（handle.sync）でディスクへ書き出す
//   4. rename で最終名（<パスのハッシュ>@v<版>）へ置き換える（ここで初めて「公開」される）
// どの段階で失敗・クラッシュしても、途中までしか書かれていないバックアップが最終名で残らないこと、
// 一時ファイルのゴミが残らないこと、確定済みのバックアップを壊さないことを、障害注入（vi.spyOn）で確認する。
// 背景: issue #16896（同時バックアップのクラッシュで確定済みバックアップが途中で切られた不具合）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Make node:fs/promises spy-able for failure injection; all functions keep
// their real implementations unless a test spies on them.
// 障害注入のために node:fs/promises を spy 可能にする。テストが spy しない限り、すべての関数は本物の実装のまま。
// 【補足】ESM の名前空間オブジェクトは読み取り専用で、そのままでは vi.spyOn で差し替えられない。
// スプレッドで通常のオブジェクトに包み直すことで spy 可能にしている。
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

// 【補足】バックアップ保存先の基準ディレクトリ（~/.qwen）をテストごとの一時ディレクトリに差し替えるモック。
// デバッグロガーも無効化し、テスト出力を汚さないようにしている。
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
} from './fileHistoryService.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

describe('atomic backup publication', () => {
  let projectDir: string;
  let storageDir: string;
  let backupDir: string;
  let service: FileHistoryService;

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(join(tmpdir(), 'fh-atomic-project-'));
    storageDir = await fs.mkdtemp(join(tmpdir(), 'fh-atomic-storage-'));
    backupDir = join(storageDir, 'file-history', 'test-session');
    // Pre-create so injected copyFile failures are plain Errors, not
    // ENOENTs that safeCopyFile would retry via its mkdir branch.
    // 事前にディレクトリを作っておく。そうすれば、注入した copyFile の失敗は普通の Error になり、
    // safeCopyFile が mkdir 分岐で再試行する ENOENT にはならない。
    await fs.mkdir(backupDir, { recursive: true });
    mockStorageDir.mockReturnValue(storageDir);
    service = new FileHistoryService('test-session', true, projectDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(projectDir, { recursive: true, force: true });
    await fs.rm(storageDir, { recursive: true, force: true });
  });

  // 【補足】a.txt を作り、ターン 'p1' のスナップショットを開始しておくヘルパー。trackEdit はこの後に呼ぶ。
  const primeTracked = async (content: string) => {
    const file = join(projectDir, 'a.txt');
    await fs.writeFile(file, content);
    await service.makeSnapshot('p1');
    return file;
  };

  // 【補足】指定した段階（copyFile / chmod / rename）で 1 回だけ失敗させる。copyFile の場合は
  // 「一部だけ書いてからクラッシュ」を再現するため、先に 'partial' を書き込んでから例外を投げる。
  const injectCaptureFailure = (phase: 'copyFile' | 'chmod' | 'rename') => {
    if (phase === 'copyFile') {
      // Simulate a crash mid-copy: some bytes landed, then the operation
      // died.
      // コピー途中のクラッシュを模擬する: 一部のバイトは書かれ、その後に処理が死んだ。
      vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (_src, target) => {
        await fs.writeFile(target as string, 'partial');
        throw new Error('simulated crash mid-copyFile');
      });
    } else {
      vi.spyOn(fs, phase).mockRejectedValueOnce(
        new Error(`simulated ${phase} failure`),
      );
    }
  };

  // 【補足】trackEdit 中にどの段階で失敗しても、不完全なバックアップを公開せず、一時ファイルも残さないこと。
  it.each(['copyFile', 'chmod', 'rename'] as const)(
    'does not publish incomplete contents when %s fails during trackEdit',
    async (phase) => {
      const file = await primeTracked('original-content');
      injectCaptureFailure(phase);
      await service.trackEdit(file);

      // trackEdit swallows capture failures and records nothing. （trackEdit は取得の失敗を握りつぶし、何も記録しない）
      expect(
        service.getSnapshots()[0].trackedFileBackups['a.txt'],
      ).toBeUndefined();
      // No final blob and no temporary leftover. （最終的なバックアップも一時ファイルの残骸も無いこと）
      expect(await fs.readdir(backupDir)).toEqual([]);
      expect(await fs.readFile(file, 'utf8')).toBe('original-content');
    },
  );

  // 【補足】makeSnapshot（ターン開始時の再取得）で失敗した場合は failed フラグが立ち、
  // rewind 時に filesFailed として報告されること。古い v1 の内容を「現在のもの」として黙って復元しない。
  it.each(['copyFile', 'chmod', 'rename'] as const)(
    'surfaces a failed %s capture through the failed flag and filesFailed',
    async (phase) => {
      const file = await primeTracked('original-content');
      await service.trackEdit(file);
      const v1Name =
        service.getSnapshots()[0].trackedFileBackups['a.txt']!.backupFileName!;
      await fs.writeFile(file, 'edited-content');

      injectCaptureFailure(phase);
      await service.makeSnapshot('p2');

      const entry = service.getSnapshots()[1].trackedFileBackups['a.txt']!;
      expect(entry.failed).toBe(true);
      // Only the confirmed v1 blob remains; nothing incomplete published. （確定済みの v1 だけが残り、不完全なものは公開されていない）
      expect(await fs.readdir(backupDir)).toEqual([v1Name]);

      const result = await service.rewind('p2');
      expect(result.filesFailed).toEqual([file]);
      expect(await fs.readFile(file, 'utf8')).toBe('edited-content');
    },
  );

  // 【補足】Windows ではウイルス対策ソフト等が一時的にファイルを掴み、rename が EPERM で失敗することがある。
  // 一時的なものなら再試行（renameWithRetry）で成功し、完全なバックアップが公開されること。
  it('retries a transient EPERM rename and publishes the complete backup', async () => {
    const file = await primeTracked('original-content');
    vi.spyOn(fs, 'rename').mockImplementationOnce(async () => {
      throw Object.assign(new Error('transient lock'), { code: 'EPERM' });
    });
    await service.trackEdit(file);

    const entry = service.getSnapshots()[0].trackedFileBackups['a.txt']!;
    expect(entry.failed).toBeUndefined();
    expect(entry.backupFileName).toEqual(expect.any(String));
    expect(await fs.readdir(backupDir)).toEqual([entry.backupFileName]);
    expect(
      await fs.readFile(join(backupDir, entry.backupFileName!), 'utf8'),
    ).toBe('original-content');
  });

  // 【補足】EPERM が続いて再試行を使い切った場合は、取得失敗として扱い何も記録しないこと。
  it('surfaces a persistent EPERM rename as a failed capture after retries exhaust', async () => {
    const file = await primeTracked('original-content');
    vi.spyOn(fs, 'rename').mockImplementation(async () => {
      throw Object.assign(new Error('persistent lock'), { code: 'EPERM' });
    });
    await service.trackEdit(file);

    expect(
      service.getSnapshots()[0].trackedFileBackups['a.txt'],
    ).toBeUndefined();
    expect(await fs.readdir(backupDir)).toEqual([]);
  });

  /**
   * The confirmed crash window from issue #16896: two concurrent trackEdit
   * calls target the same deterministic hash@v1 path (trackEdit's own
   * comment acknowledges this). The first copy completes and its snapshot
   * entry is confirmed; the second copy is interrupted mid-write. The
   * interrupted copy must land on its own temporary file, never truncate
   * the blob the confirmed entry already references.
   *
   * 日本語
   * issue #16896 で確認されたクラッシュの時間窓: 2 つの trackEdit 呼び出しが同時に、決定的に同じ
   * hash@v1 パスを対象にする（trackEdit 自身のコメントもこれを認めている）。1 つ目のコピーは完了して
   * スナップショットのエントリーが確定し、2 つ目のコピーは書き込み途中で中断される。中断されたコピーは
   * 自分専用の一時ファイルに書かれていなければならず、確定済みエントリーが参照しているバックアップを
   * 決して途中で切ってはならない。
   * 【補足】手順: 1 回目の copyFile は本物で完了させ、2 回目は「開始を通知 → 解放まで待機 → 'partial' を
   * 書いて例外」とする。1 つ目の trackEdit が終わってから 2 つ目のクラッシュを起こす順序を Promise で制御している。
   */
  const raceCaptureWithCrash = async (file: string) => {
    const realCopyFile = fs.copyFile;
    let calls = 0;
    let signalSecond!: () => void;
    let releaseSecond!: () => void;
    const secondStarted = new Promise<void>((r) => (signalSecond = r));
    const secondReleased = new Promise<void>((r) => (releaseSecond = r));
    const spy = vi
      .spyOn(fs, 'copyFile')
      .mockImplementation(async (src, dst, mode) => {
        calls += 1;
        if (calls === 1) {
          await realCopyFile(src, dst, mode);
          return;
        }
        signalSecond();
        await secondReleased;
        await fs.writeFile(dst as string, 'partial');
        throw new Error('simulated crash mid-copyFile (concurrent overwrite)');
      });

    const first = service.trackEdit(file);
    const second = service.trackEdit(file);
    await secondStarted;
    // Let the successful capture record its confirmed entry before the
    // crash lands.
    // クラッシュが起きる前に、成功した方の取得が確定エントリーを記録できるようにする。
    await Promise.race([first, second]);
    releaseSecond();
    await Promise.all([first, second]);
    spy.mockRestore();
  };

  // 【補足】同時取得の片方がクラッシュしても、確定済みエントリーが指すバックアップの中身は元のまま、
  // 一時ファイルも残らないこと。
  it('a concurrent capture crash must not truncate the blob referenced by a confirmed snapshot entry', async () => {
    const file = await primeTracked('original-content');
    await raceCaptureWithCrash(file);

    const entry = service.getSnapshots()[0].trackedFileBackups['a.txt']!;
    expect(entry.backupFileName).toEqual(expect.any(String));
    expect(entry.failed).toBeUndefined();
    expect(
      await fs.readFile(join(backupDir, entry.backupFileName!), 'utf8'),
    ).toBe('original-content');
    expect(await fs.readdir(backupDir)).toEqual([entry.backupFileName]);
  });

  // 【補足】さらにプロセス再起動（スナップショットのシリアライズ → 復元 → 検証）を経ても、
  // rewind で切り詰められた内容を黙って復元しない（正しい元内容に戻せる）こと。
  it('rewind after a concurrent capture crash must not silently restore truncated content', async () => {
    const file = await primeTracked('original-content');
    await raceCaptureWithCrash(file);

    // Simulate process restart: persist + reload the snapshot history. （プロセス再起動を模擬する: スナップショット履歴を永続化して再読み込みする）
    const persisted = JSON.parse(
      JSON.stringify(service.getSnapshots().map(serializeSnapshot)),
    );
    const resumed = new FileHistoryService('test-session', true, projectDir);
    resumed.restoreFromSnapshots(deserializeSnapshots(persisted));
    await resumed.validateRestoredSnapshots();
    expect(
      resumed.getSnapshots()[0].trackedFileBackups['a.txt']!.failed,
    ).toBeUndefined();

    await fs.writeFile(file, 'edited-after-crash');
    const result = await resumed.rewind('p1');
    expect(result.filesFailed).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).toBe('original-content');
  });

  // 【補足】後のターンの取得が失敗しても、前のターンの完全なバックアップ（v1）は残り、p1 へ戻せること。
  it('preserves the previous complete checkpoint when a later capture fails', async () => {
    const file = await primeTracked('v1-content');
    await service.trackEdit(file);
    const v1Name =
      service.getSnapshots()[0].trackedFileBackups['a.txt']!.backupFileName!;
    await fs.writeFile(file, 'v2-content');

    vi.spyOn(fs, 'rename').mockRejectedValueOnce(
      new Error('simulated rename failure'),
    );
    await service.makeSnapshot('p2');
    expect(service.getSnapshots()[1].trackedFileBackups['a.txt']!.failed).toBe(
      true,
    );
    expect(await fs.readdir(backupDir)).toEqual([v1Name]);
    expect(await fs.readFile(join(backupDir, v1Name), 'utf8')).toBe(
      'v1-content',
    );

    await fs.writeFile(file, 'v3-content');
    const result = await service.rewind('p1');
    expect(result.filesFailed).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).toBe('v1-content');
  });

  // 【補足】同じファイルを同時に 2 回取得しても、完成したバックアップが 1 つだけ公開され、一時ファイルは残らないこと。
  it('concurrent captures of the same file publish one complete backup without temporary leftovers', async () => {
    const file = await primeTracked('original-content');
    await Promise.all([service.trackEdit(file), service.trackEdit(file)]);

    const entry = service.getSnapshots()[0].trackedFileBackups['a.txt']!;
    expect(entry.failed).toBeUndefined();
    expect(await fs.readdir(backupDir)).toEqual([entry.backupFileName]);
    expect(
      await fs.readFile(join(backupDir, entry.backupFileName!), 'utf8'),
    ).toBe('original-content');
  });

  // Windows synthesizes st_mode from file attributes and chmod only toggles
  // the read-only bit, so permission assertions are meaningless there;
  // guarded like sessionService.test.ts's forked-session mode sibling.
  //
  // 日本語
  // Windows はファイル属性から st_mode を合成し、chmod は読み取り専用ビットを切り替えるだけなので、
  // 権限に関する検証は意味を持たない。sessionService.test.ts のフォークしたセッションのモード検証と
  // 同じようにガードしている。
  // 【補足】it.runIf(条件) は条件が true のときだけテストを実行する vitest の機能。
  it.runIf(process.platform !== 'win32')(
    'publishes the backup with the source file permissions',
    async () => {
      const file = await primeTracked('original-content');
      await fs.chmod(file, 0o744);
      await service.trackEdit(file);

      const entry = service.getSnapshots()[0].trackedFileBackups['a.txt']!;
      const backupStats = await fs.stat(join(backupDir, entry.backupFileName!));
      expect(backupStats.mode & 0o777).toBe(0o744);
    },
  );

  // 【補足】rename（公開）より前に一時ファイルを fsync していること。順序が逆だと、停電などで
  // 「名前は最終名だが中身が空」のバックアップが残りうる。fs.open を spy して返したハンドルの sync と
  // rename の呼び出し順を記録し、開いたのが .tmp ファイル 1 つだけであることも確認する。
  it('fsyncs the temporary file before the publication rename', async () => {
    const file = await primeTracked('original-content');
    const order: string[] = [];
    const openedPaths: string[] = [];
    const realOpen = fs.open;
    const realRename = fs.rename;
    vi.spyOn(fs, 'open').mockImplementation(async (path, flags, mode) => {
      openedPaths.push(String(path));
      const handle = await realOpen(path, flags, mode);
      const boundSync = handle.sync.bind(handle);
      handle.sync = async () => {
        order.push('sync');
        return boundSync();
      };
      return handle;
    });
    vi.spyOn(fs, 'rename').mockImplementation(async (src, dst) => {
      order.push('rename');
      return realRename(src, dst);
    });
    await service.trackEdit(file);

    expect(order).toEqual(['sync', 'rename']);
    expect(openedPaths).toHaveLength(1);
    expect(openedPaths[0]!.endsWith('.tmp')).toBe(true);
    const entry = service.getSnapshots()[0].trackedFileBackups['a.txt']!;
    expect(entry.failed).toBeUndefined();
    expect(await fs.readdir(backupDir)).toEqual([entry.backupFileName]);
  });

  // copyFile carries the source's mode onto the temporary; the flush must
  // still work when that mode is read-only, and the published blob must
  // keep the exact source mode. Guarded by the kernel probe because a
  // uid-0 runner ignores 0444 and would make the witness vacuous.
  //
  // 日本語
  // copyFile は元ファイルのモードを一時ファイルにも引き継ぐ。そのモードが読み取り専用でもフラッシュは
  // 動かなければならず、公開されたバックアップは元ファイルと全く同じモードを保たなければならない。
  // カーネルの挙動を調べる関数でガードしているのは、uid 0（root）で動く実行環境では 0444 が無視され、
  // この検証が意味を持たなくなるため。
  it.runIf(arePermissionBitsEnforced())(
    'captures a read-only source file and publishes its exact mode',
    async () => {
      const file = await primeTracked('original-content');
      await fs.chmod(file, 0o444);
      await service.trackEdit(file);

      const entry = service.getSnapshots()[0].trackedFileBackups['a.txt']!;
      expect(entry.failed).toBeUndefined();
      expect(entry.backupFileName).toEqual(expect.any(String));
      const blob = join(backupDir, entry.backupFileName!);
      expect(await fs.readFile(blob, 'utf8')).toBe('original-content');
      expect((await fs.stat(blob)).mode & 0o777).toBe(0o444);
      expect(await fs.readdir(backupDir)).toEqual([entry.backupFileName]);
    },
  );

  // 【補足】fsync が失敗した場合でもファイルハンドルを閉じ（リーク防止）、一時ファイルを削除し、何も記録しないこと。
  it('cleans up and closes the handle when the flush fails', async () => {
    const file = await primeTracked('original-content');
    const realOpen = fs.open;
    let closed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (path, flags, mode) => {
      const handle = await realOpen(path, flags, mode);
      handle.sync = async () => {
        throw new Error('simulated fsync failure');
      };
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        closed = true;
        return realClose();
      };
      return handle;
    });

    await service.trackEdit(file);

    expect(
      service.getSnapshots()[0].trackedFileBackups['a.txt'],
    ).toBeUndefined();
    expect(await fs.readdir(backupDir)).toEqual([]);
    expect(closed).toBe(true);
  });

  // 【補足】同時取得がそれぞれ別の一時ファイル名にコピーし、最終名へ直接書かないこと。
  it('concurrent captures copy into distinct temporary files', async () => {
    const file = await primeTracked('original-content');
    const realCopyFile = fs.copyFile;
    const destinations: string[] = [];
    let count = 0;
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((r) => (releaseBoth = r));
    const spy = vi
      .spyOn(fs, 'copyFile')
      .mockImplementation(async (src, dst, mode) => {
        destinations.push(dst as string);
        count += 1;
        if (count === 2) releaseBoth();
        // Hold both copies until both have started, so a shared temporary
        // name fails on every run instead of on an unlucky interleaving.
        // 両方のコピーが開始するまで両方を止めておく。そうすれば一時ファイル名が共有されている不具合は、
        // たまたま不運な実行順になったときだけでなく、毎回の実行で失敗として現れる。
        await bothStarted;
        await realCopyFile(src, dst, mode);
      });
    await Promise.all([service.trackEdit(file), service.trackEdit(file)]);
    spy.mockRestore();

    expect(destinations).toHaveLength(2);
    expect(destinations[0]).not.toBe(destinations[1]);
    const entry = service.getSnapshots()[0].trackedFileBackups['a.txt']!;
    const finalPath = join(backupDir, entry.backupFileName!);
    expect(destinations[0]).not.toBe(finalPath);
    expect(destinations[1]).not.toBe(finalPath);
    expect(entry.failed).toBeUndefined();
    expect(await fs.readdir(backupDir)).toEqual([entry.backupFileName]);
    expect(await fs.readFile(finalPath, 'utf8')).toBe('original-content');
  });

  // 【補足】コピー直前に元ファイルが消えた（ENOENT）場合は「ファイルが存在しなかった」（backupFileName: null）
  // として記録し、失敗扱いにはしないこと。巻き戻し時はファイル削除として扱われる。
  it('records a null backup when the source vanishes before the copy', async () => {
    const file = await primeTracked('original-content');
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async () => {
      await fs.rm(file);
      throw Object.assign(new Error('source gone'), { code: 'ENOENT' });
    });
    await service.trackEdit(file);

    const entry = service.getSnapshots()[0].trackedFileBackups['a.txt']!;
    expect(entry.backupFileName).toBeNull();
    expect(entry.failed).toBeUndefined();
    expect(await fs.readdir(backupDir)).toEqual([]);
  });

  // 【補足】コピー途中で元ファイルが消えた場合も、書きかけの一時ファイルを削除し、null バックアップとして記録すること。
  it('cleans up a partial temporary file when the source vanishes mid-copy', async () => {
    const file = await primeTracked('original-content');
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (_src, target) => {
      await fs.writeFile(target as string, 'partial');
      await fs.rm(file);
      throw Object.assign(new Error('source gone'), { code: 'ENOENT' });
    });
    await service.trackEdit(file);

    const entry = service.getSnapshots()[0].trackedFileBackups['a.txt']!;
    expect(entry.backupFileName).toBeNull();
    expect(entry.failed).toBeUndefined();
    expect(await fs.readdir(backupDir)).toEqual([]);
  });
});
