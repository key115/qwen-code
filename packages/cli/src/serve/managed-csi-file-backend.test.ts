/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import fsSync, { constants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ManagedCsiFileBackend } from './managed-csi-file-backend.js';
import { composeManagedCsiFiles } from './managed-csi-file-composer.js';
import { CSI_FILES_RETIREMENT_CAPABILITY_DIGEST } from './managed-csi-file-profile.js';
import type { ManagedCsiMount } from './managed-csi-mount.js';
import type { ManagedCsiMountReceipt } from './managed-csi-envelope.js';
import { readCsiFileHistoryObservation } from './managed-csi-file-history-protocol.js';
import { formatRecordArtifactReminder } from '@qwen-code/qwen-code-core/tools/artifact/workspace-auto-record.js';
import { isModifiableDeclarativeTool } from '@qwen-code/qwen-code-core/tools/modifiable-tool.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';

// 【補足】このファイルの役割: managed-csi-file-backend.ts の ManagedCsiFileBackend（CSI マウント上で
// AI ツール read_file / write_file / edit のファイル I/O と編集履歴のバックアップを「すり替え・改ざんに強く」
// 行う実装）と、それを組み立てる managed-csi-file-composer.ts の composeManagedCsiFiles() の結合テスト。
// 実際の一時ディレクトリ上で本物のファイル・inode・ファイルハンドルを使い、
//   - パスを 1 段ずつディレクトリ FD（/proc/self/fd/<fd>/<name>）経由で開くこと
//   - バックアップの差し替え・ハードリンク別名・途中失敗を検出して「故障状態」に入ること
//   - 途中で失敗した書き込みが元のバイト列と inode を復元すること
//   - 本物のツール実装を通しても、パス名ベースの同期 fs API（existsSync 等）を使わないこと
// などを確認する。同じテスト群 cases() を「疑似 /proc マッピング版」と「Linux ネイティブ版」の 2 通りで実行する（ファイル末尾）。
//
// 【補足】native は fs.promises の元の関数を退避したもの。後で vi.spyOn(fs, 'open') 等で差し替えても、
// テスト自身が本物の操作をしたいときはこちらを使う。signal は中断されない AbortSignal（既定値として渡すだけ）。
const native = {
  open: fs.open,
  mkdir: fs.mkdir,
  lstat: fs.lstat,
  readdir: fs.readdir,
  unlink: fs.unlink,
};
const signal = new AbortController().signal;

// 【補足】外から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 「処理をある地点で止めておき、テスト側の操作を挟んでから再開させる」並行性テストで使う。
// let resolve!: の ! は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

// 【補足】fixture(mapped) はテスト 1 件ぶんの環境を作って返す:
//   1. 一時ディレクトリを作り、作業ルートとして O_DIRECTORY | O_NOFOLLOW で開く（root）。
//   2. fs.open をスパイし、開いたハンドルとその実パス・要求パス（rawAddress）を opened に記録する。
//      close もスパイして、テスト終了時に「全ハンドルがちょうど 1 回閉じられたか」を検査できるようにする。
//   3. mapped=true なら process.platform を 'linux' に偽装し、/proc/self/fd/<fd>/... 形式のパスを
//      記録済みの FD → 実パスの対応表で読み替える。これにより /proc が無い macOS でも
//      Linux 向けのコードパスを走らせられる（ただし本物の /proc の意味論の検証ではない）。
//   4. ManagedCsiMount の代わりのモック mount を作る。withVerifiedRoot は操作の前後でルートの inode が
//      変わっていないかを確認し、本物の「検証済みルートの中でだけ操作する」契約を模倣する。
//   5. onTestFinished で後始末: 生成したバックエンド/コンポジションを閉じ、ハンドルが漏れていないこと
//      （close 1 回・以後の stat が EBADF）を確認し、モックと platform を元に戻して一時ディレクトリを消す。
// 戻り値のヘルパー: file(name) は作業ルート配下のパス、backup(name) は履歴バックアップの保存先
// （<root>/.qwen-csi-file-history/<owner>/<name>）、open() はバックエンド単体、compose() はツール一式を組み立てる。
// This mapping fixture exercises real inodes and handles on Darwin. Only the
// separately labelled Linux group exercises actual /proc/self/fd addressing.
// （訳）このマッピング用フィクスチャは Darwin（macOS）上でも本物の inode とハンドルを使って動く。
// 実際の /proc/self/fd によるアドレス解決を検証するのは、別ラベルの Linux 用グループだけである。
async function fixture(mapped: boolean) {
  const directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'csi-file-backend-')),
  );
  const root = await native.open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  const rootStats = await root.stat({ bigint: true });
  const receipt = {
    rootDevice: rootStats.dev.toString(),
    rootInode: rootStats.ino.toString(),
  } as ManagedCsiMountReceipt;
  const owner = randomUUID();
  const addresses = new Map<number, { handle: FileHandle; address: string }>([
    [root.fd, { handle: root, address: directory }],
  ]);
  const opened: Array<{
    handle: FileHandle;
    address: string;
    rawAddress: string;
    close: ReturnType<typeof vi.spyOn>;
  }> = [];
  const backends: ManagedCsiFileBackend[] = [];
  const compositions: Array<
    Awaited<ReturnType<typeof composeManagedCsiFiles>>
  > = [];
  let onOpened: ((handle: FileHandle, address: string) => void) | undefined;
  const oldPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  if (mapped)
    Object.defineProperty(process, 'platform', {
      value: 'linux',
      configurable: true,
    });
  // 【補足】/proc/self/fd/<fd>[/<相対パス>] を、その FD を開いたときの実パスに変換する。
  // mapped でないとき、または該当しない形式のときは入力をそのまま返す。
  const address = (input: Parameters<typeof fs.lstat>[0]) => {
    if (!mapped || typeof input !== 'string') return input;
    const match = /^\/proc\/self\/fd\/(\d+)(?:\/(.*))?$/.exec(input);
    if (!match) return input;
    const parent = addresses.get(Number(match[1]));
    if (!parent) throw new Error('Fixture received an unknown fd.');
    return match[2] ? path.join(parent.address, match[2]) : parent.address;
  };
  // 【補足】fs.open の差し替え。パスを読み替えて本物の open を呼び、FD と実パスを対応表に登録する。
  // close 時には対応表から外す（FD 番号は再利用されるため、同じハンドルのときだけ消す）。
  // onOpened が設定されていれば、テストが特定ファイルのハンドルに追加のモックを仕込めるよう通知する。
  vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
    const resolved = address(file);
    const handle = await native.open(resolved, flags, mode);
    const fd = handle.fd;
    addresses.set(fd, { handle, address: String(resolved) });
    const actualClose = handle.close.bind(handle);
    opened.push({
      handle,
      address: String(resolved),
      rawAddress: String(file),
      close: vi.spyOn(handle, 'close').mockImplementation(async () => {
        await actualClose();
        if (addresses.get(fd)?.handle === handle) addresses.delete(fd);
      }),
    });
    onOpened?.(handle, String(file));
    return handle;
  });
  // 【補足】lstat / mkdir / readdir / unlink も同じ読み替えを通す（本物の Linux なら /proc で解決される部分）。
  if (mapped) {
    vi.spyOn(fs, 'lstat').mockImplementation(((file, options) =>
      native.lstat(address(file), options)) as typeof fs.lstat);
    vi.spyOn(fs, 'mkdir').mockImplementation(((file, options) =>
      native.mkdir(address(file), options)) as typeof fs.mkdir);
    vi.spyOn(fs, 'readdir').mockImplementation(((file) =>
      native.readdir(address(file))) as typeof fs.readdir);
    vi.spyOn(fs, 'unlink').mockImplementation((file) =>
      native.unlink(address(file)),
    );
  }
  let rootClosed = false;
  let closing: Promise<void> | undefined;
  const mount = {
    rootDirectory: vi.fn(async () => directory),
    withVerifiedRoot: vi.fn(
      async <T>(
        operation: (
          handle: FileHandle,
          value: ManagedCsiMountReceipt,
        ) => Promise<T>,
      ) => {
        if (rootClosed) throw new Error('Fixture original mount is closed.');
        const check = async () => {
          const named = await native.lstat(directory, { bigint: true });
          const current = await root.stat({ bigint: true });
          if (named.ino !== rootStats.ino || current.ino !== rootStats.ino)
            throw new Error('Fixture original mount changed.');
        };
        await check();
        try {
          return await operation(root, receipt);
        } finally {
          await check();
        }
      },
    ),
    close: vi.fn(() => {
      rootClosed = true;
      closing ??= root.close();
      return closing;
    }),
  } as unknown as ManagedCsiMount;
  // 【補足】onTestFinished は「このテストが終わったら実行する」後始末の登録（afterEach をテスト内から登録する感覚）。
  // syncBuiltinESMExports は、CommonJS 側の fs に施したスパイを ESM の名前付き import 側へも同期/復元する Node の API。
  onTestFinished(async () => {
    try {
      await Promise.allSettled([
        ...compositions.map((composition) => composition.close()),
        ...backends.map((backend) => backend.close()),
      ]);
      for (const entry of opened) {
        expect(entry.close).toHaveBeenCalledTimes(1);
        await expect(entry.handle.stat()).rejects.toMatchObject({
          code: 'EBADF',
        });
      }
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      if (mapped) Object.defineProperty(process, 'platform', oldPlatform);
      if (!rootClosed) await root.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
  return {
    onOpened: (operation: (handle: FileHandle, address: string) => void) => {
      onOpened = operation;
    },
    directory,
    owner,
    mount,
    opened,
    file: (name: string) => path.join(directory, name),
    backup: (name: string) =>
      path.join(directory, '.qwen-csi-file-history', owner, name),
    async open() {
      const backend = await ManagedCsiFileBackend.open(mount, owner);
      backends.push(backend);
      return backend;
    },
    async compose() {
      const composition = await composeManagedCsiFiles({
        mount,
        ownerSessionId: owner,
        runtimeSessionId: owner,
        profile: 'csi-files-retirement/1',
        capabilityDigest: CSI_FILES_RETIREMENT_CAPABILITY_DIGEST,
      });
      compositions.push(composition);
      return composition;
    },
  };
}

// 【補足】mapped の値を変えて 2 回登録される共通テスト群。
function cases(mapped: boolean) {
  // 【補足】存在しないファイルの調査（inspect）は 'missing' を返すだけで、途中の親ディレクトリ 'missing' を作らないこと。
  // また開かれたハンドルは「予約ディレクトリ .qwen-csi-file-history」と「所有者ディレクトリ」の 2 つだけで、
  // どちらも /proc/self/fd/<親の fd>/<名前> の形で 1 段ずつ開かれていること（パス文字列で一気に辿らない）を確認する。
  it('creates one owner and inspects genuine absence without creating working parents', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    expect(
      await backend.textFileIo.inspect(owned.file('missing/leaf')),
    ).toEqual({ kind: 'missing' });
    await expect(native.lstat(owned.file('missing'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await backend.observeRetained()).toMatchObject({
      retainedBackups: [],
      backupDirectory: {
        volumeDevice: expect.any(String),
        directoryInode: expect.any(String),
      },
    });
    expect(owned.opened).toHaveLength(2);
    expect(owned.opened[0].rawAddress).toMatch(
      /^\/proc\/self\/fd\/\d+\/\.qwen-csi-file-history$/,
    );
    expect(owned.opened[1].rawAddress).toBe(
      `/proc/self/fd/${owned.opened[0].handle.fd}/${owned.owner}`,
    );
    expect(
      await Promise.all(
        owned.opened.map((entry) => fs.realpath(entry.address)),
      ),
    ).toEqual([
      owned.file('.qwen-csi-file-history'),
      owned.file(`.qwen-csi-file-history/${owned.owner}`),
    ]);
  });

  // 【補足】履歴の準備（prepare）で、UTF-16 風の生バイト列とパーミッション 0o640 を持つファイルのバックアップが
  // 1 つ作られ、ダイジェスト・長さ・モードが記録される（＝pin）。内容が変わらないまま 2 回目の prepare をしても
  // 新しいバックアップは作られず、同じバックアップを再利用する。rewind（巻き戻し）はこのプロファイルでは未対応で失敗する。
  it('retains raw original pins, permissions and unchanged backups across real history reuse', async () => {
    const owned = await fixture(mapped);
    const file = owned.file('raw');
    const bytes = Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x0d, 0x00, 0x0a, 0x00]);
    await fs.writeFile(file, bytes, { mode: 0o640 });
    await fs.chmod(file, 0o640);
    const composed = await owned.compose();
    expect([...composed.tools.tools.keys()].sort()).toEqual([
      'edit',
      'read_file',
      'write_file',
    ]);
    await composed.history.prepare('first', ['raw']);
    const first = await composed.observe();
    expect(first.storage.retainedBackups).toHaveLength(1);
    const pin = first.storage.retainedBackups[0];
    expect(pin).toMatchObject({
      digest: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.length,
      mode: 0o640,
    });
    expect(await fs.readFile(owned.backup(pin.name))).toEqual(bytes);
    await composed.history.prepare('second', ['raw']);
    const second = await composed.observe();
    expect(second.storage.retainedBackups).toEqual(
      first.storage.retainedBackups,
    );
    expect(second.history.snapshots[1].trackedFileBackups['raw']).toEqual(
      first.history.snapshots[0].trackedFileBackups['raw'],
    );
    await expect(composed.history.rewind('first')).rejects.toThrow(
      'cannot rewind',
    );
  });

  // 【補足】書き込みは「元の inode を開いたハンドル経由」で行われ、ファイルが置き換わらない（inode 番号が同じ）。
  // 新規ファイルでは足りない親ディレクトリを作成する。一方、スコープ外の従来 API（writeTextFile）や
  // glob 検索（findFiles）は使えないよう明示的に拒否されることも確認する。
  it('writes through the scoped original inode and creates new parents exclusively', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    const file = owned.file('a');
    await fs.writeFile(file, 'before');
    const original = await fs.stat(file, { bigint: true });
    const stats = await backend.textFileIo.withMutation(
      file,
      signal,
      async (mutation) => {
        expect(mutation.original).toMatchObject({
          kind: 'file',
          response: { content: 'before' },
        });
        return mutation.write({ path: file, content: 'after' });
      },
    );
    expect(BigInt(stats.ino)).toBe(original.ino);
    expect(await fs.readFile(file, 'utf8')).toBe('after');
    const created = owned.file('one/two/new');
    await backend.textFileIo.withMutation(created, signal, (mutation) =>
      mutation.write({ path: created, content: 'new' }),
    );
    expect(await fs.readFile(created, 'utf8')).toBe('new');
    await expect(
      backend.writeTextFile({ path: file, content: 'fallback' }),
    ).rejects.toThrow('scoped');
    expect(() => backend.findFiles('*', [owned.directory])).toThrow('glob');
  });

  // 【補足】作成済みバックアップに対する外部からの改ざん 3 種:
  //   replace: 別名へ退避して同じ内容の新ファイルを置く（inode が変わる）
  //   change: 内容を書き換える
  //   hardlink: 別名のハードリンクを作る（他の経路から書き換えられうる）
  // いずれもバックアップを使おうとした時点で検出され、バックエンドが故障状態（blocked）になり、
  // close も以後の読み取りも失敗する（フェイルクローズド）。黙って新しい状態を受け入れ直さない（repin しない）。
  it.each(['replace', 'change', 'hardlink'])(
    'refuses %s of an original backup without repinning',
    async (change) => {
      const owned = await fixture(mapped);
      const backend = await owned.open();
      const file = owned.file('a');
      await fs.writeFile(file, 'original');
      const backup = await backend.createBackup(file, 1);
      const leaf = owned.backup(backup.backupFileName!);
      if (change === 'replace') {
        await fs.rename(leaf, owned.file('saved-original'));
        await fs.writeFile(leaf, 'original');
      } else if (change === 'change') await fs.writeFile(leaf, 'changed!');
      else await fs.link(leaf, owned.file('alias'));
      await expect(
        backend.withBackupFile(backup.backupFileName!, async () => 'adopted'),
      ).rejects.toThrow();
      expect(backend.getDrainInspection().blocked).toBe(true);
      await expect(backend.close()).rejects.toThrow();
      await expect(backend.readTextFile({ path: file })).rejects.toThrow();
    },
  );

  // 【補足】作業ファイル同士の普通のハードリンクは許可されるが、バックアップファイルへのハードリンクを
  // 作業ツリー側に作って読ませようとすると「別名（alias）」として拒否される。
  // バックアップの中身がツール経由で読まれたり書き換えられたりするのを防ぐ。バックアップ自体は無傷のまま。
  it('denies original backup aliases before working bytes and allows ordinary hardlinks', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    const file = owned.file('a');
    await fs.writeFile(file, 'original');
    await fs.link(file, owned.file('ordinary-alias'));
    expect((await backend.readTextFile({ path: file })).content).toBe(
      'original',
    );
    const backup = await backend.createBackup(file, 1);
    await fs.link(
      owned.backup(backup.backupFileName!),
      owned.file('backup-alias'),
    );
    await expect(
      backend.textFileIo.inspect(owned.file('backup-alias')),
    ).rejects.toThrow('alias');
    await expect(backend.close()).rejects.toThrow();
    expect(
      await fs.readFile(owned.backup(backup.backupFileName!), 'utf8'),
    ).toBe('original');
  });

  // 【補足】バックアップファイル（名前に '@v' を含む）への書き込みが 3 バイト書いたところで失敗するよう細工する。
  // 途中まで書かれたバックアップ（'ori'）は削除されずに残り、取得済みの FD は閉じられ、
  // バックエンドは故障状態となって以後の観測も失敗することを確認する。中途半端な状態を「正常」と報告しない。
  it('retains a failed partial backup and closes its acquired fd after the group fails', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    await fs.writeFile(owned.file('a'), 'original bytes');
    owned.onOpened((handle, address) => {
      if (address.includes('@v')) {
        const actualWrite = handle.write.bind(handle);
        let count = 0;
        vi.spyOn(handle, 'write').mockImplementation((async (
          bytes: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          if (count++) throw new Error('partial copy failed');
          return actualWrite(bytes, offset, Math.min(3, length), position);
        }) as typeof handle.write);
      }
    });
    await expect(backend.createBackup(owned.file('a'), 1)).rejects.toThrow(
      'partial copy failed',
    );
    await expect(backend.close()).rejects.toThrow();
    const names = await native.readdir(
      owned.file(`.qwen-csi-file-history/${owned.owner}`),
    );
    expect(names).toHaveLength(1);
    expect(await fs.readFile(owned.backup(names[0]), 'utf8')).toBe('ori');
    await expect(backend.observeRetained()).rejects.toThrow();
  });

  // 【補足】withMutation のコールバック内で await せずに開始した書き込み（void で投げっぱなし）も、
  // withMutation の完了前に待ち合わせ（join）される。また、コールバックの外へ持ち出した write 関数を
  // 後から呼んでも「利用不可」で拒否される（フェンス）。スコープ外からの書き込みを防ぐ仕組みの確認。
  it('joins a writer started without awaiting it and fences escaped writers', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    const file = owned.file('a');
    let escaped!: Parameters<
      Parameters<typeof backend.textFileIo.withMutation>[2]
    >[0]['write'];
    await backend.textFileIo.withMutation(file, signal, async (mutation) => {
      escaped = mutation.write;
      void mutation.write({ path: file, content: 'joined' });
    });
    expect(await fs.readFile(file, 'utf8')).toBe('joined');
    await expect(escaped({ path: file, content: 'escaped' })).rejects.toThrow(
      'not available',
    );
    expect(await fs.readFile(file, 'utf8')).toBe('joined');
  });

  // 【補足】withWorkingFile のコールバック実行中に close() を呼んだ場合:
  //   - close はコールバックの完了を待ってから実際に閉じる（途中でハンドルを奪わない）。
  //   - 2 回目の close() は同じ Promise を返す（冪等）。
  //   - close 開始後の新しい操作は 'unavailable' で拒否される。
  //   - コールバック完了後に初めて各ハンドルが閉じられ、最終状態は pending 0・closed。
  // deferred() で処理を途中で止めて、この順序を決定的に再現している。
  it('joins close behind the complete callback and closes retained handles once', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    const file = owned.file('a');
    await fs.writeFile(file, 'original');
    const entered = deferred();
    const release = deferred();
    const operation = backend.withWorkingFile(file, async (source) => {
      expect(source).not.toBeNull();
      entered.resolve();
      await release.promise;
      expect((await source!.fileHandle.stat()).size).toBe(8);
    });
    await entered.promise;
    const closing = backend.close();
    expect(backend.close()).toBe(closing);
    await expect(backend.withWorkingFile(file, async () => {})).rejects.toThrow(
      'unavailable',
    );
    expect(
      owned.opened.every((entry) => entry.close.mock.calls.length === 0),
    ).toBe(true);
    release.resolve();
    await operation;
    await closing;
    expect(backend.getDrainInspection()).toEqual({
      pendingOperations: 0,
      blocked: false,
      closed: true,
    });
  });

  // 【補足】シンボリックリンク・ディレクトリ・予約ディレクトリ配下のパスは「普通のファイルではない」として拒否する。
  // ただしこれは要求単位のエラーであり、バックエンド全体は故障状態にならず、他のファイルは引き続き使える。
  it.each(['symlink', 'directory', 'reserved'])(
    'refuses %s paths without legacy fallback',
    async (kind) => {
      const owned = await fixture(mapped);
      const backend = await owned.open();
      const file =
        kind === 'reserved'
          ? owned.file(`.qwen-csi-file-history/${owned.owner}/x`)
          : owned.file('a');
      if (kind === 'symlink') await fs.symlink(owned.directory, file);
      if (kind === 'directory') await fs.mkdir(file);
      await expect(async () =>
        backend.textFileIo.inspect(file),
      ).rejects.toThrow(kind === 'reserved' ? 'reserved' : 'ordinary file');
      expect(backend.getDrainInspection().blocked).toBe(false);
      await fs.writeFile(owned.file('healthy'), 'still usable');
      expect(
        await backend.readTextFile({ path: owned.file('healthy') }),
      ).toMatchObject({ content: 'still usable' });
    },
  );

  // 【補足】ファイルが存在しない・親がファイル（ENOTDIR）といった普通のエラーも要求単位に留まり、
  // バックエンドを止めない。ユーザーの入力ミスで作業全体が止まらないようにするための区別。
  it('keeps ordinary missing-file and non-directory-parent errors local to the request', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    await fs.writeFile(owned.file('healthy'), 'still usable');
    await expect(
      backend.withReadFile(
        { path: owned.file('missing'), mediaDelivery: 'inline' },
        async () => {},
      ),
    ).rejects.toMatchObject({ name: 'FileReadOpenError' });
    await expect(
      backend.textFileIo.inspect(owned.file('healthy/child')),
    ).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(
      await backend.readTextFile({ path: owned.file('healthy') }),
    ).toMatchObject({ content: 'still usable' });
    expect(backend.getDrainInspection()).toMatchObject({
      blocked: false,
      closed: false,
    });
  });

  // 【補足】一方、EIO（デバイスの I/O エラー）は本物の障害なので、バックエンドを故障状態にして新規受付を止める。
  it('closes admission after a genuine read I/O failure', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    const file = owned.file('unavailable');
    await fs.writeFile(file, 'original bytes');
    owned.onOpened((handle, address) => {
      if (address.endsWith('/unavailable'))
        vi.spyOn(handle, 'read').mockRejectedValueOnce(
          Object.assign(new Error('Device I/O failure'), { code: 'EIO' }),
        );
    });
    await expect(backend.readTextFile({ path: file })).rejects.toMatchObject({
      code: 'EIO',
    });
    expect(backend.getDrainInspection().blocked).toBe(true);
    await expect(backend.close()).rejects.toThrow();
  });

  // 【補足】同じパスを 3 回の prepare で追跡しても、ready() 時の作業ファイル検証（withWorkingFile）は
  // パスごとに 1 回（'a' と 'new' の 2 回）で済むこと。また存在しない 'new' は「ファイル無し（null）」として
  // 履歴に記録され、観測値の検証（readCsiFileHistoryObservation）も通ることを確認する。
  it('validates a repeated working path once across retained snapshots', async () => {
    const owned = await fixture(mapped);
    await fs.writeFile(owned.file('a'), 'unchanged');
    const composed = await owned.compose();
    for (const prompt of ['first', 'second', 'third'])
      await composed.history.prepare(prompt, ['a', 'new']);
    const calls = vi.spyOn(
      composed.tools.retainedFileHistory!,
      'withWorkingFile',
    );
    await composed.history.ready();
    expect(calls).toHaveBeenCalledTimes(2);
    expect(composed.history.state().snapshots).toHaveLength(3);
    const observed = await composed.observe();
    const parsed = readCsiFileHistoryObservation(
      { state: observed.history, ...observed.storage },
      owned.owner,
    );
    expect(parsed.state.files['new']).toBeNull();
    expect(
      parsed.state.snapshots[0].trackedFileBackups['new'].backupFileName,
    ).toBeNull();
  });

  // 【補足】書き込みが途中で失敗したときの復元テスト。最初の write は 1 バイトだけ書いて止める細工をし、
  //   abort: 中断シグナル（AbortSignal）で取り消し
  //   enospc: 2 回目の write でディスク容量不足（ENOSPC）
  //   enospc-with-abort: ENOSPC と中断が同時に発生
  // どの場合も元のバイト列・inode・パーミッションが完全に復元されることを確認する。
  // 利用者による中断（abort）は正常な取り消しなのでバックエンドは使い続けられるが、
  // ENOSPC は環境の障害なので故障状態に入る、という扱いの違いも検証する。
  it.each(['abort', 'enospc', 'enospc-with-abort'])(
    'restores exact original bytes and inode after a partial %s write',
    async (failure) => {
      const owned = await fixture(mapped);
      const file = owned.file('original');
      const original = Buffer.from([0xff, 0x00, 0x41, 0x41, 0x41, 0x41]);
      await fs.writeFile(file, original);
      await fs.chmod(file, 0o640);
      const before = await native.lstat(file);
      const backend = await owned.open();
      const controller = new AbortController();
      const reason = new DOMException('Cancelled', 'AbortError');
      owned.onOpened((handle, address) => {
        if (!address.endsWith('/original')) return;
        const write = handle.write.bind(handle);
        let calls = 0;
        vi.spyOn(handle, 'write').mockImplementation((async (
          bytes: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          if (calls++ === 0) {
            const result = await write(bytes, offset, 1, position);
            if (failure === 'abort') controller.abort(reason);
            return result;
          }
          if (failure !== 'abort' && calls === 2) {
            if (failure === 'enospc-with-abort') controller.abort(reason);
            throw Object.assign(new Error('Quota exhausted'), {
              code: 'ENOSPC',
            });
          }
          return write(bytes, offset, length, position);
        }) as typeof handle.write);
      });
      await expect(
        backend.textFileIo.withMutation(file, controller.signal, (mutation) =>
          mutation.write({ path: file, content: 'BB' }),
        ),
      ).rejects.toThrow();
      expect(await fs.readFile(file)).toEqual(original);
      const after = await native.lstat(file);
      expect(after.ino).toBe(before.ino);
      expect(after.mode).toBe(before.mode);
      if (failure === 'abort') {
        expect(backend.getDrainInspection()).toMatchObject({
          blocked: false,
          closed: false,
        });
        expect(await backend.readTextFile({ path: file })).toHaveProperty(
          'content',
        );
      } else {
        expect(backend.getDrainInspection().blocked).toBe(true);
        await expect(backend.close()).rejects.toThrow();
      }
    },
  );

  // 【補足】所有者ディレクトリが既に（空で）存在する場合は、他者が先に作った可能性があるので open を拒否し、
  // 既存ディレクトリには何も書き込まない。途中まで開いた予約ディレクトリの FD もリークしない（fixture の後始末で検査）。
  it('refuses an existing empty owner and closes a prefix acquired before owner bind fails', async () => {
    const owned = await fixture(mapped);
    await fs.mkdir(owned.file(`.qwen-csi-file-history/${owned.owner}`), {
      recursive: true,
    });
    await expect(owned.open()).rejects.toThrow();
    expect(
      await native.readdir(owned.file(`.qwen-csi-file-history/${owned.owner}`)),
    ).toEqual([]);
  });

  // 【補足】予約ディレクトリを開いた直後の stat が失敗しても、そのハンドルが確実に 1 回閉じられること（FD リーク防止）。
  it('closes an acquired directory when its initial fstat fails', async () => {
    const owned = await fixture(mapped);
    owned.onOpened((handle, address) => {
      if (address.endsWith('/.qwen-csi-file-history'))
        vi.spyOn(handle, 'stat').mockRejectedValue(
          new Error('initial directory fstat failed'),
        );
    });
    await expect(owned.open()).rejects.toThrow();
    vi.mocked(owned.opened[0].handle.stat).mockRestore();
    expect(owned.opened[0].close).toHaveBeenCalledTimes(1);
  });

  // 【補足】read / write が要求より少ないバイト数（ここでは最大 2 バイト）しか処理しない「短い読み書き」でも、
  // ループで繰り返して最後まで処理し、バックアップが途中で切れないこと。OS の read/write は
  // 要求量より少なく返すことがあるため、この繰り返しが無いと黙ってデータが欠ける。
  it('joins short source reads and destination writes without truncating the backup', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    const bytes = Buffer.from('complete raw bytes');
    await fs.writeFile(owned.file('a'), bytes);
    owned.onOpened((handle, address) => {
      if (address.endsWith('/a')) {
        const read = handle.read.bind(handle);
        vi.spyOn(handle, 'read').mockImplementation((async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) =>
          read(
            buffer,
            offset,
            Math.min(length, 2),
            position,
          )) as typeof handle.read);
      }
      if (address.includes('@v')) {
        const write = handle.write.bind(handle);
        vi.spyOn(handle, 'write').mockImplementation((async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) =>
          write(
            buffer,
            offset,
            Math.min(length, 2),
            position,
          )) as typeof handle.write);
      }
    });
    const result = await backend.createBackup(owned.file('a'), 1);
    expect(await fs.readFile(owned.backup(result.backupFileName!))).toEqual(
      bytes,
    );
    expect((await backend.observeRetained()).retainedBackups[0].digest).toBe(
      createHash('sha256').update(bytes).digest('hex'),
    );
  });

  // 【補足】競合状態（race condition）のテスト:
  //   1. バックアップ作成を開始し、バックアップファイルの stat で一時停止させる（opened / release で制御）。
  //   2. その隙に、作成途中のバックアップへのハードリンク 'alias' を作業ツリーに作り、inspect を要求する。
  //   3. inspect はバックアップ登録の完了を待たされ、すぐには決着しない（settled が false）。
  //   4. 再開後、inspect はバックアップの別名として拒否され、作成側も失敗してバックエンドは故障状態になる。
  // 「登録前の一瞬の隙」に別名が受け入れられないことを保証する。
  it('joins original backup registration before another operation admits an inode alias', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    await fs.writeFile(owned.file('a'), 'raw');
    const opened = deferred();
    const release = deferred();
    owned.onOpened((handle, address) => {
      if (address.includes('@v')) {
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation((async (
          options?: Parameters<typeof handle.stat>[0],
        ) => {
          opened.resolve();
          await release.promise;
          return stat(options);
        }) as typeof handle.stat);
      }
    });
    const copy = backend.createBackup(owned.file('a'), 1);
    void copy.catch(() => {});
    await opened.promise;
    const names = await native.readdir(
      owned.file(`.qwen-csi-file-history/${owned.owner}`),
    );
    await fs.link(owned.backup(names[0]), owned.file('alias'));
    let settled = false;
    const alias = backend.textFileIo
      .inspect(owned.file('alias'))
      .finally(() => {
        settled = true;
      });
    void alias.catch(() => {});
    await Promise.resolve();
    expect(settled).toBe(false);
    release.resolve();
    await expect(alias).rejects.toThrow();
    await expect(copy).rejects.toThrow();
    await expect(backend.close()).rejects.toThrow();
  });

  // 【補足】バックアップの fsync（sync）が失敗した場合: ディスクへの永続化が保証できないので失敗扱いにし、
  // 書いたバイト列は残したまま、バックエンドは故障状態となって観測（observeRetained）も拒否する。
  it('retains the original raw bytes after sync fails and refuses qualification', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    await fs.writeFile(owned.file('a'), 'raw');
    owned.onOpened((handle, address) => {
      if (address.includes('@v'))
        vi.spyOn(handle, 'sync').mockRejectedValue(
          new Error('backup sync failed'),
        );
    });
    await expect(backend.createBackup(owned.file('a'), 1)).rejects.toThrow(
      'backup sync failed',
    );
    await expect(backend.close()).rejects.toThrow();
    const names = await native.readdir(
      owned.file(`.qwen-csi-file-history/${owned.owner}`),
    );
    expect(names).toHaveLength(1);
    expect(await fs.readFile(owned.backup(names[0]), 'utf8')).toBe('raw');
    await expect(backend.observeRetained()).rejects.toThrow();
  });

  // 【補足】コールバック中に親ディレクトリを別名へ移動し、同じ名前で偽物の親とファイルを作り直す攻撃。
  // 操作後の再検証で親の inode が変わったことを検出して失敗し、故障状態になる。元のファイルは移動先に無傷で残る。
  it('refuses a renamed parent after the complete callback', async () => {
    const owned = await fixture(mapped);
    const backend = await owned.open();
    await fs.mkdir(owned.file('parent'));
    await fs.writeFile(owned.file('parent/a'), 'original');
    await expect(
      backend.withWorkingFile(owned.file('parent/a'), async () => {
        await fs.rename(owned.file('parent'), owned.file('moved-parent'));
        await fs.mkdir(owned.file('parent'));
        await fs.writeFile(owned.file('parent/a'), 'replacement');
      }),
    ).rejects.toThrow();
    await expect(backend.close()).rejects.toThrow();
    expect(await fs.readFile(owned.file('moved-parent/a'), 'utf8')).toBe(
      'original',
    );
  });

  // 【補足】composeManagedCsiFiles に不正なプロファイル名を渡すと、マウントの検証（withVerifiedRoot）や
  // ファイルを 1 つも開く前に 'identity' エラーで拒否されること（副作用前の早期拒否）。
  it('rejects a mismatched profile before any mount observation', async () => {
    const owned = await fixture(mapped);
    await expect(
      composeManagedCsiFiles({
        mount: owned.mount,
        ownerSessionId: owned.owner,
        runtimeSessionId: owned.owner,
        profile: 'wrong',
        capabilityDigest: CSI_FILES_RETIREMENT_CAPABILITY_DIGEST,
      }),
    ).rejects.toThrow('identity');
    expect(owned.mount.withVerifiedRoot).not.toHaveBeenCalled();
    expect(owned.opened).toEqual([]);
  });

  // 【補足】本物の write_file / edit ツールの「変更プレビュー」（getModifyContext: 現在の内容と提案後の内容を返す。
  // 承認ダイアログで差分を見せるのに使われる）が、存在しないファイルに対して空文字を返し、
  // プレビューのためだけに親ディレクトリを作ったりバックアップを残したりしないこと。
  it('previews actual Write/Edit without creating missing parents', async () => {
    const owned = await fixture(mapped);
    const composed = await owned.compose();
    const file = owned.file('missing/leaf');
    for (const name of ['write_file', 'edit']) {
      const tool = composed.tools.tools.get(name)!;
      if (!isModifiableDeclarativeTool(tool))
        throw new Error('Expected the actual modifiable file tool.');
      const context = tool.getModifyContext(signal);
      const params =
        name === 'write_file'
          ? { file_path: file, content: 'new' }
          : { file_path: file, old_string: '', new_string: 'new' };
      expect(await context.getCurrentContent(params)).toBe('');
      expect(await context.getProposedContent(params)).toBe(
        name === 'write_file' ? 'new' : '',
      );
    }
    await expect(native.lstat(owned.file('missing'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await composed.observe()).storage.retainedBackups).toEqual([]);
  });

  // 【補足】UTF-16LE の BOM（先頭の 0xFF 0xFE）と CRLF 改行を持つファイルを本物の edit ツールで編集しても、
  // エンコーディングと改行コードが保たれること。履歴バックアップには編集前の生バイト列がそのまま残ること。
  it('preserves actual UTF-16 BOM/CRLF edits and the original raw history bytes', async () => {
    const owned = await fixture(mapped);
    const file = owned.file('encoded.txt');
    const before = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('alpha\r\nsecond\r\n', 'utf16le'),
    ]);
    await fs.writeFile(file, before);
    const composed = await owned.compose();
    await composed.history.prepare('prompt', ['encoded.txt']);
    const result = await composed.history.execute('encoded.txt', () =>
      composed.tools.tools
        .get('edit')!
        .build({ file_path: file, old_string: 'alpha', new_string: 'beta' })
        .execute(signal),
    );
    expect(result.error).toBeUndefined();
    expect(await fs.readFile(file)).toEqual(
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('beta\r\nsecond\r\n', 'utf16le'),
      ]),
    );
    const observation = await composed.observe();
    expect(
      await fs.readFile(
        owned.backup(observation.storage.retainedBackups[0].name),
      ),
    ).toEqual(before);
  });

  // 【補足】2 回目の prepare でバックアップの sync を失敗させたとき、履歴のメタデータ（state）は失敗前の状態に戻る。
  // 一方でディスク上のバックアップファイル（成功分・途中分）は削除せず残す（leaves が 3 つ）。
  // 1 回目のバックアップの中身も 'one' のまま無事で、バックエンドは故障状態となり close は失敗する。
  it('restores history metadata after failed preparation while keeping successful and partial originals', async () => {
    const owned = await fixture(mapped);
    await fs.writeFile(owned.file('a'), 'one');
    await fs.writeFile(owned.file('b'), 'two');
    const composed = await owned.compose();
    await composed.history.prepare('first', ['a']);
    const first = composed.history.state();
    await composed.history.execute('a', () =>
      composed.tools.tools
        .get('write_file')!
        .build({ file_path: owned.file('a'), content: 'changed' })
        .execute(signal),
    );
    const previous = composed.history.state();
    let count = 0;
    owned.onOpened((handle, address) => {
      if (address.includes('@v') && ++count === 2)
        vi.spyOn(handle, 'sync').mockRejectedValue(
          new Error('new backup sync failed'),
        );
    });
    await expect(composed.history.prepare('second', ['b'])).rejects.toThrow();
    expect(composed.history.state()).toEqual(previous);
    expect(composed.history.state().snapshots).toEqual(first.snapshots);
    const leaves = await native.readdir(
      owned.file(`.qwen-csi-file-history/${owned.owner}`),
    );
    expect(leaves).toHaveLength(3);
    expect(
      await fs.readFile(
        owned.backup(
          first.snapshots[0].trackedFileBackups['a'].backupFileName!,
        ),
        'utf8',
      ),
    ).toBe('one');
    await expect(composed.close()).rejects.toThrow();
  });

  // 【補足】QWEN_CODE_ENABLE_ARTIFACT 環境変数が空でも '1' でも、ツール結果に「成果物として記録した」という
  // 案内文（formatRecordArtifactReminder）や artifacts が含まれないこと。実際には記録されないのに
  // モデルへ記録済みと伝えると、モデルが誤った前提で動いてしまうため。vi.stubEnv は環境変数の一時差し替え。
  // The profile declares no record_artifact and the Worker forwards no
  // artifact metadata, so nothing records these files.
  // （訳）このプロファイルは record_artifact ツールを宣言しておらず、ワーカーも成果物（artifact）の
  // メタデータを転送しないので、これらのファイルを記録するものは何もない。
  it.each(['', '1'])(
    'does not claim an actual Write or Edit was recorded as an artifact (QWEN_CODE_ENABLE_ARTIFACT=%j)',
    async (flag) => {
      vi.stubEnv('QWEN_CODE_ENABLE_ARTIFACT', flag);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const owned = await fixture(mapped);
      const composed = await owned.compose();
      const file = owned.file('report.md');
      const written = await composed.tools.tools
        .get('write_file')!
        .build({ file_path: file, content: '# Report\n' })
        .execute(signal);
      const edited = await composed.tools.tools
        .get('edit')!
        .build({
          file_path: file,
          old_string: '# Report',
          new_string: '# Final report',
        })
        .execute(signal);
      expect(written.error).toBeUndefined();
      expect(edited.error).toBeUndefined();
      expect(await fs.readFile(file, 'utf8')).toBe('# Final report\n');
      const claim = formatRecordArtifactReminder('report.md');
      expect(String(written.llmContent)).not.toContain(claim);
      expect(String(edited.llmContent)).not.toContain(claim);
      expect(written.artifacts).toBeUndefined();
      expect(edited.artifacts).toBeUndefined();
    },
  );

  // 【補足】チームメモリ（.qwen/team-memory/ 配下、チームで共有されるメモ）に GitHub トークン風の秘密情報
  // （ghp_ + 36 文字）を書こうとすると、本物のツールの秘密情報ガードでツール構築時に拒否されること。
  // 安全な内容は普通に書け、履歴バックアップは作られない（新規ファイルのため）。
  it('keeps the actual team-memory secret guard without private pathname discovery', async () => {
    const owned = await fixture(mapped);
    const composed = await owned.compose();
    const file = owned.file('.qwen/team-memory/feedback.md');
    const secret = `ghp_${'a'.repeat(36)}`;
    for (const name of ['write_file', 'edit']) {
      const tool = composed.tools.tools.get(name)!;
      const params =
        name === 'write_file'
          ? { file_path: file, content: secret }
          : { file_path: file, old_string: '', new_string: secret };
      expect(() => tool.build(params)).toThrow(/team memory is shared/i);
    }
    const result = await composed.tools.tools
      .get('write_file')!
      .build({ file_path: file, content: 'safe note' })
      .execute(signal);
    expect(result.error).toBeUndefined();
    expect(await fs.readFile(file, 'utf8')).toBe('safe note');
    expect((await composed.observe()).storage.retainedBackups).toEqual([]);
  });

  // 【補足】本物の read_file / write_file / edit を、権限確認（getDefaultPermission が 'ask'）や確認詳細の取得も含めて
  // 通常どおり実行する総合テスト。重要なのは最後の検査で、同期 fs API（existsSync / lstatSync / statSync /
  // realpathSync / mkdirSync / readlinkSync）が作業ディレクトリ配下のパスで一度も呼ばれないこと。
  // パス名ベースの API は検査と使用の間にすり替えられる（TOCTOU）おそれがあるため、すべてハンドル経由で
  // 処理していることを保証する。冒頭でスパイが ESM の名前付き import 側にも効いていることを
  // （existsSync / realpathSync を 1 回呼んで）確認してから、記録をクリアして本番の検査に入る。
  it('uses actual Read, Write and Edit with prepared history and no pathname mkdir or post-stat', async () => {
    const owned = await fixture(mapped);
    const composed = await owned.compose();
    const file = owned.file('nested/created.html');
    await composed.history.prepare('prompt', ['nested/created.html']);
    const tools = composed.tools.tools;
    const metadata = [
      vi.spyOn(fsSync, 'existsSync').mockName('existsSync'),
      vi.spyOn(fsSync, 'lstatSync').mockName('lstatSync'),
      vi.spyOn(fsSync, 'statSync').mockName('statSync'),
      vi.spyOn(fsSync, 'realpathSync').mockName('realpathSync'),
      vi.spyOn(fsSync, 'mkdirSync').mockName('mkdirSync'),
      vi.spyOn(fsSync, 'readlinkSync').mockName('readlinkSync'),
    ];
    syncBuiltinESMExports();
    const namedFs = await import('node:fs');
    namedFs.existsSync(file);
    namedFs.realpathSync(owned.directory);
    expect(metadata[0]).toHaveBeenCalledWith(file);
    expect(metadata[3]).toHaveBeenCalledWith(owned.directory);
    for (const observation of metadata) observation.mockClear();
    const run = async (tool: AnyDeclarativeTool, params: object) => {
      const invocation = tool.build(params);
      expect(await invocation.getDefaultPermission()).toBe('ask');
      if (tool.name !== 'read_file')
        await invocation.getConfirmationDetails(signal);
      return invocation.execute(signal);
    };
    const first = await composed.history.execute('nested/created.html', () =>
      run(tools.get('write_file')!, {
        file_path: file,
        content: 'alpha\r\nsecond\r\n',
      }),
    );
    expect(first.error).toBeUndefined();
    const before = await run(tools.get('read_file')!, { file_path: file });
    expect(before.error).toBeUndefined();
    expect(JSON.stringify(before.llmContent)).toContain('alpha');
    const edited = await composed.history.execute('nested/created.html', () =>
      run(tools.get('edit')!, {
        file_path: file,
        old_string: 'alpha',
        new_string: 'beta',
      }),
    );
    expect(edited.error).toBeUndefined();
    expect(await fs.readFile(file, 'utf8')).toBe('beta\r\nsecond\r\n');
    await composed.history.prepare('next', ['nested/created.html']);
    expect((await composed.observe()).storage.retainedBackups).toHaveLength(1);
    expect(
      (await composed.history.history.service.getDiffStats('prompt'))
        ?.filesChanged,
    ).toEqual([file]);
    expect(
      (await composed.history.history.service.getTurnDiff('prompt'))?.files[0]
        ?.isNewFile,
    ).toBe(true);
    for (const observation of metadata)
      expect(
        observation.mock.calls.filter(([candidate]) => {
          const value = String(candidate);
          return (
            value === owned.directory || value.startsWith(owned.directory + '/')
          );
        }),
      ).toEqual([]);
  });
}

// 【補足】describe.runIf(条件) は条件が真のときだけ実行する。Windows 以外では /proc を読み替える疑似版を、
// Linux では本物の /proc/self/fd を使うネイティブ版も実行する。どちらも本番の CSI ディスクでの適格性検証ではない。
describe.runIf(process.platform !== 'win32')(
  'CSI backend mapped inode fixture (not Linux/CSI qualification)',
  () => {
    cases(true);
  },
);
describe.runIf(process.platform === 'linux')(
  'CSI backend native Linux directory-fd fixture (not CSI qualification)',
  () => {
    cases(false);
  },
);
