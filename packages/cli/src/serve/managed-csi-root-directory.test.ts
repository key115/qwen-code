/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ManagedCsiRootDirectory } from './managed-csi-root-directory.js';

// 【補足】このファイルの役割: managed-csi-root-directory.ts の ManagedCsiRootDirectory の単体テスト。
// CSI マウントのルートディレクトリを FD（ファイルディスクリプタ）として開きっぱなしにし、パス名で引いた
// ディレクトリと同一（dev/ino 一致）かを検証し続ける仕組みについて、以下を実ファイルシステムで確認する:
// - FD は 1 つだけ開き、close は何度呼ばれても 1 回だけ実際に閉じる。
// - 別デバイス・シンボリックリンク・通常ファイル・すり替えられたディレクトリは受け入れない。
// - すり替えを一度でも検知したら、元に戻しても二度と使えない（フェンス）。
// - close は実行中の検証・コールバックの完了を待ってから FD を閉じ、新しいコールバックは即座に拒否する。
// fs.open / fs.lstat を spyOn で差し替え、「開く途中にすり替える」などの競合状態を人工的に作っている。

afterEach(() => vi.restoreAllMocks());

// 【補足】外から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 非同期処理を任意の地点で一時停止・再開させ、処理の順序を制御するのに使う。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

// 【補足】一時ディレクトリ配下に root を作り、その lstat 情報（dev/ino を bigint で）と、root を開く関数 open() を返す。
// realpath を取るのは macOS の /var → /private/var のようなシンボリックリンクを先祖から除くため（先祖にリンクがあると拒否される）。
// onTestFinished で、開いたディレクトリの close と一時ディレクトリの削除をテスト終了時に必ず行う。
async function fixture() {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-csi-fd-'));
  const parent = await fs.realpath(temporary);
  const root = path.join(parent, 'root');
  await fs.mkdir(root);
  const stats = await fs.lstat(root, { bigint: true });
  const directories: ManagedCsiRootDirectory[] = [];
  onTestFinished(async () => {
    await Promise.all(directories.map((directory) => directory.close()));
    await fs.rm(parent, { recursive: true, force: true });
  });
  return {
    parent,
    root,
    stats,
    async open() {
      const directory = await ManagedCsiRootDirectory.open(
        root,
        stats.dev.toString(),
      );
      directories.push(directory);
      return directory;
    },
  };
}

describe.runIf(process.platform !== 'win32')('CSI root directory fd', () => {
  // 【補足】正常系: O_RDONLY | O_DIRECTORY | O_NOFOLLOW で 1 回だけ open され、dev/ino が記録される。
  // withVerifiedDirectory のコールバックには同じ FD が貸し出され、verify を繰り返しても再 open しない。
  // close を同時に 2 回呼んでも実 close は 1 回で、その後の FD は EBADF（閉じられた FD）、verify は 'unavailable'。
  it('retains one real descriptor and closes it once after repeated verification', async () => {
    const owned = await fixture();
    const nativeOpen = fs.open;
    let handle: FileHandle | undefined;
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      handle = await nativeOpen(...args);
      return handle;
    });
    const directory = await owned.open();
    expect(open).toHaveBeenCalledExactlyOnceWith(
      owned.root,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    expect(directory.rootDevice).toBe(owned.stats.dev.toString());
    expect(directory.rootInode).toBe(owned.stats.ino.toString());
    expect(directory.isAvailable).toBe(true);
    await directory.withVerifiedDirectory(async (borrowed) => {
      expect(borrowed).toBe(handle);
      expect((await borrowed.stat({ bigint: true })).ino).toBe(owned.stats.ino);
    });
    await directory.verify();
    await directory.verify();
    expect(open).toHaveBeenCalledTimes(1);
    const close = vi.spyOn(handle!, 'close');
    await Promise.all([directory.close(), directory.close()]);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(handle!.stat()).rejects.toMatchObject({ code: 'EBADF' });
    await expect(directory.verify()).rejects.toThrow('unavailable');
    expect(directory.isAvailable).toBe(false);
  });

  // 【補足】期待するデバイス番号と違う（別ディスクがマウントされている等）場合、FD を開く前に拒否する。
  it('refuses another device before opening a descriptor', async () => {
    const owned = await fixture();
    const open = vi.spyOn(fs, 'open');
    await expect(
      ManagedCsiRootDirectory.open(
        owned.root,
        (owned.stats.dev + 1n).toString(),
      ),
    ).rejects.toThrow('unavailable');
    expect(open).not.toHaveBeenCalled();
  });

  // 【補足】root を rename して同名の新ディレクトリを作る（すり替え）と verify が失敗し、
  // 元のディレクトリを戻しても回復しない（一度フェンスしたら終わり）ことを検証。
  it('does not adopt a replacement after the original root is renamed', async () => {
    const owned = await fixture();
    const directory = await owned.open();
    const original = path.join(owned.parent, 'original');
    await fs.rename(owned.root, original);
    await fs.mkdir(owned.root);
    await expect(directory.verify()).rejects.toThrow('unavailable');
    await fs.rmdir(owned.root);
    await fs.rename(original, owned.root);
    await expect(directory.verify()).rejects.toThrow('unavailable');
  });

  // 【補足】root 自体がシンボリックリンクの場合も、先祖ディレクトリがシンボリックリンクの場合も拒否する
  // （リンク経由だと、リンク先の差し替えで別の場所を指させられるため）。
  it('refuses a root symlink and a symlinked ancestor', async () => {
    const owned = await fixture();
    const alias = path.join(owned.parent, 'alias');
    await fs.symlink(owned.root, alias);
    await expect(
      ManagedCsiRootDirectory.open(alias, owned.stats.dev.toString()),
    ).rejects.toThrow('unavailable');
    const ancestor = path.join(owned.parent, 'ancestor');
    await fs.symlink(owned.parent, ancestor);
    await expect(
      ManagedCsiRootDirectory.open(
        path.join(ancestor, 'root'),
        owned.stats.dev.toString(),
      ),
    ).rejects.toThrow('unavailable');
  });

  // 【補足】開いた後で root がシンボリックリンクに置き換わった／消えた場合に verify が失敗し、
  // 元に戻しても 'unavailable' のまま（フェンス済み）であることを、2 パターンのループで検証。
  it('fences and closes when a directory becomes a symlink or disappears', async () => {
    for (const replacement of ['symlink', 'missing']) {
      const owned = await fixture();
      const directory = await owned.open();
      const original = path.join(owned.parent, 'original');
      await fs.rename(owned.root, original);
      if (replacement === 'symlink') await fs.symlink(original, owned.root);
      await expect(directory.verify()).rejects.toThrow();
      if (replacement === 'symlink') await fs.unlink(owned.root);
      await fs.rename(original, owned.root);
      await expect(directory.verify()).rejects.toThrow('unavailable');
    }
  });

  // 【補足】通常ファイルを root に指定すると、open する前に拒否されることを検証。
  it('refuses ordinary files before opening them', async () => {
    const owned = await fixture();
    const file = path.join(owned.parent, 'file');
    await fs.writeFile(file, 'ordinary file');
    const open = vi.spyOn(fs, 'open');
    await expect(
      ManagedCsiRootDirectory.open(file, owned.stats.dev.toString()),
    ).rejects.toThrow('unavailable');
    expect(open).not.toHaveBeenCalled();
  });

  // 【補足】競合状態の再現: fs.open をラップし、本物の open 直後にパス上の root をすり替える。
  // open() は（パス名と FD の不一致を検知して）失敗し、開いてしまった FD は閉じられている（EBADF）ことを確認。
  // FD を閉じ忘れると、プロセスの FD リークになる。
  it('closes the original fd when the named root changes during opening', async () => {
    const owned = await fixture();
    const nativeOpen = fs.open;
    let handle: FileHandle | undefined;
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      handle = await nativeOpen(...args);
      await fs.rename(owned.root, path.join(owned.parent, 'original'));
      await fs.mkdir(owned.root);
      return handle;
    });
    await expect(owned.open()).rejects.toThrow('unavailable');
    expect(open).toHaveBeenCalledTimes(1);
    await expect(handle!.stat()).rejects.toMatchObject({ code: 'EBADF' });
  });

  // 【補足】逆順の競合: 事前に lstat した後、open の「直前」に同じデバイス上の別ディレクトリへすり替える。
  // 開いた FD の ino が事前の ino と違うので拒否し、FD も閉じることを検証（デバイス一致だけでは不十分）。
  it('refuses a same-device replacement planted before the root is opened', async () => {
    const owned = await fixture();
    const nativeOpen = fs.open;
    let handle: FileHandle | undefined;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      await fs.rename(owned.root, path.join(owned.parent, 'original'));
      await fs.mkdir(owned.root);
      handle = await nativeOpen(...args);
      expect((await handle.stat({ bigint: true })).ino).not.toBe(
        owned.stats.ino,
      );
      return handle;
    });
    await expect(owned.open()).rejects.toThrow('unavailable');
    await expect(handle!.stat()).rejects.toMatchObject({ code: 'EBADF' });
  });

  // 【補足】FD を取得した後、公開（インスタンスとして返す）前に fstat が失敗した場合でも、
  // その FD がちょうど 1 回 close されることを検証（エラー経路での FD リーク防止）。
  it('closes an acquired fd when fstat fails before the pin is published', async () => {
    const owned = await fixture();
    const nativeOpen = fs.open;
    let handle: FileHandle | undefined;
    let close: ReturnType<typeof vi.spyOn> | undefined;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      handle = await nativeOpen(...args);
      close = vi.spyOn(handle, 'close');
      vi.spyOn(handle, 'stat').mockRejectedValue(new Error('fstat failed'));
      return handle;
    });
    await expect(owned.open()).rejects.toThrow('fstat failed');
    expect(close).toHaveBeenCalledTimes(1);
    vi.mocked(handle!.stat).mockRestore();
    await expect(handle!.stat()).rejects.toMatchObject({ code: 'EBADF' });
  });

  // 【補足】パス名側の lstat が一時的に失敗しただけでも、以後は回復させない（フェイルクローズド）ことを検証。
  // 「一時的な失敗」と「すり替え」を確実に区別できないため、安全側に倒している。
  it('does not recover after a transient named-root inspection failure', async () => {
    const owned = await fixture();
    const directory = await owned.open();
    const lstat = vi
      .spyOn(fs, 'lstat')
      .mockRejectedValue(new Error('inspection failed'));
    await expect(directory.verify()).rejects.toThrow('inspection failed');
    lstat.mockRestore();
    await expect(directory.verify()).rejects.toThrow('unavailable');
  });

  // 【補足】verify が lstat の途中で止まっている間に close を呼んだ場合の順序を検証する。手順:
  // 1. lstat を 1 回だけ差し替え、entered で「lstat に入った」ことを通知し、release まで待たせる。
  // 2. その間に close() を呼ぶ → setImmediate で 1 周イベントループを回しても close は完了せず、FD はまだ有効。
  // 3. close 開始後の新しい verify は即 'unavailable'。
  // 4. release すると待っていた verify も 'unavailable' で終わり、その後に close が完了して FD が閉じる。
  // 実行中の処理が使っている FD を途中で閉じない（閉じた FD 番号が別ファイルに再利用される事故を防ぐ）ための性質。
  it('joins verification already waiting on named metadata before closing the real fd', async () => {
    const owned = await fixture();
    const nativeOpen = fs.open;
    let handle!: FileHandle;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      handle = await nativeOpen(...args);
      return handle;
    });
    const directory = await owned.open();
    const entered = deferred();
    const release = deferred();
    const nativeLstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementationOnce(async (...args) => {
      const stats = await nativeLstat(...args);
      entered.resolve();
      await release.promise;
      return stats;
    });
    const verifying = directory.verify().catch((error: unknown) => error);
    try {
      await entered.promise;
      let closed = false;
      const closing = directory.close().then(() => {
        closed = true;
      });
      await new Promise(setImmediate);
      expect(closed).toBe(false);
      expect((await handle.stat()).isDirectory()).toBe(true);
      await expect(directory.verify()).rejects.toThrow('unavailable');
      release.resolve();
      await expect(verifying).resolves.toMatchObject({
        message: expect.stringContaining('unavailable'),
      });
      await closing;
      await expect(handle.stat()).rejects.toMatchObject({ code: 'EBADF' });
    } finally {
      release.resolve();
      await verifying;
    }
  });

  // 【補足】2 つのコールバックが実行中のときに close した場合:
  // - close() を再度呼ぶと同じ Promise が返る（close は 1 つにまとめられる）。
  // - close 開始後の新しいコールバック（late）は呼ばれずに 'unavailable' で拒否される。
  // - 1 つ目が終わってもまだ FD は閉じず、2 つ目まで全部終わってから 1 回だけ close される。
  // - 実行中だったコールバックも、close が始まった以上 'unavailable' で終わる。
  it('joins every full callback and immediately fences new callbacks on close', async () => {
    const owned = await fixture();
    const nativeOpen = fs.open;
    let handle!: FileHandle;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      handle = await nativeOpen(...args);
      return handle;
    });
    const directory = await owned.open();
    const close = vi.spyOn(handle, 'close');
    const gates = [deferred(), deferred()];
    const entered = gates.map(() => deferred());
    const operations = gates.map((gate, index) =>
      expect(
        directory.withVerifiedDirectory(async () => {
          entered[index].resolve();
          await gate.promise;
        }),
      ).rejects.toThrow('unavailable'),
    );
    try {
      await Promise.all(entered.map((gate) => gate.promise));
      const closing = directory.close();
      expect(directory.close()).toBe(closing);
      const late = vi.fn(async () => {});
      await expect(directory.withVerifiedDirectory(late)).rejects.toThrow(
        'unavailable',
      );
      expect(late).not.toHaveBeenCalled();
      gates[0].resolve();
      await operations[0];
      expect(close).not.toHaveBeenCalled();
      expect((await handle.stat()).isDirectory()).toBe(true);
      gates[1].resolve();
      await operations[1];
      await closing;
      expect(close).toHaveBeenCalledTimes(1);
      await expect(handle.stat()).rejects.toMatchObject({ code: 'EBADF' });
    } finally {
      gates.forEach((gate) => gate.resolve());
      await Promise.all(operations);
    }
  });

  // 【補足】コールバック実行中にすり替えを検知した場合、フェンスはするが、実行中コールバックの完了を
  // 自分で待ってデッドロックすることも、そのコールバックの FD を先に閉じることもしないことを検証。
  // コールバックは 'unavailable' で終わり、その後の close で FD が閉じられる。
  it('fences a replacement without self-waiting or closing an admitted callback early', async () => {
    const owned = await fixture();
    const nativeOpen = fs.open;
    let handle!: FileHandle;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      handle = await nativeOpen(...args);
      return handle;
    });
    const directory = await owned.open();
    const entered = deferred();
    const release = deferred();
    const operation = directory
      .withVerifiedDirectory(async () => {
        entered.resolve();
        await release.promise;
      })
      .catch((error: unknown) => error);
    try {
      await entered.promise;
      const original = path.join(owned.parent, 'original');
      await fs.rename(owned.root, original);
      await fs.mkdir(owned.root);
      await expect(directory.verify()).rejects.toThrow('unavailable');
      expect((await handle.stat()).isDirectory()).toBe(true);
      await fs.rmdir(owned.root);
      await fs.rename(original, owned.root);
      await expect(directory.verify()).rejects.toThrow('unavailable');
      release.resolve();
      await expect(operation).resolves.toMatchObject({
        message: expect.stringContaining('unavailable'),
      });
      await directory.close();
      await expect(handle.stat()).rejects.toMatchObject({ code: 'EBADF' });
    } finally {
      release.resolve();
      await operation;
    }
  });

  // 【補足】コールバックが例外を投げても、ディレクトリが同一のままなら引き続き使える（フェンスしない）。
  // 一方、コールバック内ですり替えが起きた場合は、コールバック自身のエラーより 'unavailable' が優先されることを検証。
  // つまり、コールバック終了後にも必ず同一性チェックが行われている。
  it('checks identity after a failing callback and retains a usable original owner', async () => {
    const owned = await fixture();
    const directory = await owned.open();
    await expect(
      directory.withVerifiedDirectory(async () => {
        throw new Error('callback failed');
      }),
    ).rejects.toThrow('callback failed');
    await expect(directory.verify()).resolves.toBeUndefined();
    await expect(
      directory.withVerifiedDirectory(async () => 'original'),
    ).resolves.toBe('original');
    await expect(
      directory.withVerifiedDirectory(async () => {
        await fs.rename(owned.root, path.join(owned.parent, 'original'));
        await fs.mkdir(owned.root);
        throw new Error('callback failed');
      }),
    ).rejects.toThrow('unavailable');
    await expect(directory.verify()).rejects.toThrow('unavailable');
  });

  // 【補足】コールバックの中から close() を呼んでも自己待ちでデッドロックせず、コールバックが返った後に
  // close が完了すること（コールバック自体は 'unavailable' 扱い）を検証。
  it('joins a callback-issued close after the callback returns', async () => {
    const owned = await fixture();
    const directory = await owned.open();
    let closing!: Promise<void>;
    await expect(
      directory.withVerifiedDirectory(async () => {
        closing = directory.close();
      }),
    ).rejects.toThrow('unavailable');
    await closing;
    expect(directory.close()).toBe(closing);
  });

  // 【補足】（Linux のみ）貸し出された FD を /proc/self/fd/<fd>/... の形で使えば、パス名を引き直さずに
  // 「開いたときのディレクトリ」配下を辿れることを実証する。child を開いた後でパス上の child を
  // すり替えても、FD 経由で読む marker は元の 'original' のまま＝すり替えの影響を受けない。
  it.runIf(process.platform === 'linux')(
    'lends a real Linux procfd root without reopening its pathname',
    async () => {
      const owned = await fixture();
      await fs.mkdir(path.join(owned.root, 'child'));
      await fs.writeFile(path.join(owned.root, 'child', 'marker'), 'original');
      const directory = await owned.open();
      await directory.withVerifiedDirectory(async (root) => {
        const child = await fs.open(
          `/proc/self/fd/${root.fd}/child`,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          await fs.rename(
            path.join(owned.root, 'child'),
            path.join(owned.root, 'old-child'),
          );
          await fs.mkdir(path.join(owned.root, 'child'));
          await fs.writeFile(
            path.join(owned.root, 'child', 'marker'),
            'replacement',
          );
          const marker = await fs.open(
            `/proc/self/fd/${child.fd}/marker`,
            constants.O_RDONLY | constants.O_NOFOLLOW,
          );
          try {
            expect(await marker.readFile('utf8')).toBe('original');
          } finally {
            await marker.close();
          }
        } finally {
          await child.close();
        }
      });
    },
  );
});
