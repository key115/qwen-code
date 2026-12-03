/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  closeSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { BigIntStats, Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  isUnverifiableIdentityError,
  openNoFollow,
  openSyncNoFollow,
  UNVERIFIABLE_IDENTITY_CODE,
} from './no-follow-open.js';

// 【補足】このファイルの役割: no-follow-open.ts の openNoFollow()（非同期）/ openSyncNoFollow()（同期）の
// 単体テスト。これらは「シンボリックリンク（symlink）を辿らずにファイルを開く」ためのヘルパーで、
// 攻撃者がパスを symlink に差し替えて別ファイル（秘密情報など）を読ませる攻撃を防ぐ。
// 呼び出し元の例: tools/readManyFiles.ts、services/sessionService.ts、mods/store.ts など。
// テストは 2 部構成:
//   1. OS が O_NOFOLLOW フラグをサポートする通常経路（Linux/macOS）
//   2. O_NOFOLLOW が無い環境（Windows）向けの代替経路: lstat → open → fstat で
//      「開く前に見たファイル」と「実際に開いたファイル」の同一性（dev/ino）を照合する。
//      後者は fs モジュールをモックして O_NOFOLLOW を消し、競合状態（TOCTOU）などを人工的に再現する。

// 【補足】テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
let tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'no-follow-open-'));
  tmpDirs.push(dir);
  return dir;
}

/** Writes `content` to data.txt in a fresh temp dir; returns its path. （新しい一時ディレクトリの data.txt に `content` を書き込み、そのパスを返す） */
function writeTempFile(content: string): string {
  const filePath = join(makeTempDir(), 'data.txt');
  writeFileSync(filePath, content);
  return filePath;
}

/** Plants link.txt -> target.txt ('secret'); returns the link path. （link.txt → target.txt（中身 'secret'）の symlink を仕掛け、リンク側のパスを返す） */
function plantSymlink(): string {
  const dir = makeTempDir();
  const targetPath = join(dir, 'target.txt');
  const linkPath = join(dir, 'link.txt');
  writeFileSync(targetPath, 'secret');
  symlinkSync(targetPath, linkPath);
  return linkPath;
}

// 【補足】開いたファイルハンドルから先頭 16 バイトを読み、必ず close してから文字列を返す。
// 「正しいファイルが読み取り可能な状態で開けたか」を確認するためのヘルパー。
async function readAndClose(handle: FileHandle): Promise<string> {
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, 16, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function readSyncAndClose(fd: number): string {
  try {
    // readFileSync(fd) reads from offset 0 without closing the fd, so it
    // proves the fd is a live read descriptor for the right file.
    // readFileSync(fd) は fd を閉じずにオフセット 0 から読むので、
    // その fd が正しいファイルを指す有効な読み取り用ディスクリプタであることを証明できる。
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

// 【補足】以下 3 つは、エラーの code（'ELOOP' や 'ENOENT' など Node のエラーコード）を取り出して
// 検証するための小さなヘルパー。同期版は例外、非同期版は Promise の reject を扱う。
const expectThrowsCode = (open: () => unknown, code: string) =>
  expect(open).toThrow(expect.objectContaining({ code }));

const rejectionCode = async (promise: Promise<unknown>) =>
  ((await promise.catch((e) => e)) as NodeJS.ErrnoException).code;

function thrownBy(open: () => unknown): NodeJS.ErrnoException | undefined {
  try {
    open();
    return undefined;
  } catch (e) {
    return e as NodeJS.ErrnoException;
  }
}

afterEach(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tmpDirs = [];
  vi.restoreAllMocks();
});

// Symlink creation needs developer mode on Windows; skip there like the
// other symlink planting tests in this repo.
// Windows では symlink の作成に開発者モードが必要なので、このリポジトリの他の symlink テストと
// 同様に Windows ではスキップする。
const itNoSymlink = process.platform === 'win32' ? it.skip : it;

// Copy a Stats object with identity fields patched, keeping the prototype
// so isSymbolicLink()/isFile() keep working on the perturbed result.
// Stats オブジェクトを複製し、同一性を表すフィールド（dev/ino）だけを書き換える。
// プロトタイプを維持するので、書き換え後も isSymbolicLink()/isFile() が動く。
// 【補足】dev = デバイス番号、ino = inode 番号。この 2 つの組でファイルを一意に識別する。
// 単純なスプレッド構文 {...stats} だとメソッドを持つプロトタイプが失われるため Object.create を使う。
function perturbedStats<T extends BigIntStats | Stats>(
  stats: T,
  patch: Partial<Pick<T, 'dev' | 'ino'>>,
): T {
  return Object.assign(
    Object.create(Object.getPrototypeOf(stats)),
    stats,
    patch,
  );
}

// 【補足】与えられた値と必ず異なる値（1 なら 2、それ以外なら 1）を返す。number/bigint 両対応。
function differentIdentity<T extends bigint | number>(value: T): T {
  return (
    typeof value === 'bigint' ? (value === 1n ? 2n : 1n) : value === 1 ? 2 : 1
  ) as T;
}

type FsOverrides = (
  actual: typeof import('node:fs'),
) => Record<string, unknown>;

// Install a node:fs mock with O_NOFOLLOW removed so the module under test
// takes the lstat/open/fstat fallback path. The `default` member is
// LOAD-BEARING: no-follow-open.ts binds node:fs through a DEFAULT import,
// so a mock without it hands the helper the real O_NOFOLLOW and the
// fallback tests would silently pass on the native branch.
//
// 日本語
// O_NOFOLLOW を取り除いた node:fs のモックを組み込み、テスト対象モジュールが
// lstat/open/fstat の代替経路を通るようにする。`default` メンバーは必須（LOAD-BEARING）:
// no-follow-open.ts は node:fs を default import で取り込んでいるため、これが無いと
// ヘルパーには本物の O_NOFOLLOW が渡り、代替経路のテストが実は通常経路で（気付かれずに）通ってしまう。
// 【補足】build には、本物の fs（actual）を受け取って一部の関数だけ差し替えるオブジェクトを返す関数を渡す。
// vi.resetModules() + vi.doMock() は、vi.mock と違い巻き上げられず、その後の動的 import にだけ効く。
function mockNoFollowFs(build: FsOverrides = () => ({})): void {
  vi.resetModules();
  vi.doMock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    const modified = {
      ...actual,
      ...build(actual),
      constants: { ...actual.constants, O_NOFOLLOW: undefined },
    };
    return { ...modified, default: modified };
  });
}

// 【補足】通常経路: 普通のファイルは読め、symlink は ELOOP で拒否、存在しないパスは ENOENT をそのまま返す。
describe('openNoFollow (native O_NOFOLLOW available)', () => {
  it('opens a regular file for reading', async () => {
    const filePath = writeTempFile('payload');
    expect(await readAndClose(await openNoFollow(filePath))).toBe('payload');
  });

  it('opens a regular file synchronously', () => {
    const filePath = writeTempFile('sync-payload');
    expect(readSyncAndClose(openSyncNoFollow(filePath))).toBe('sync-payload');
  });

  itNoSymlink('refuses a symlinked path (async)', async () => {
    const error = await openNoFollow(plantSymlink()).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as NodeJS.ErrnoException).code).toBe('ELOOP');
  });

  itNoSymlink('refuses a symlinked path (sync)', () => {
    const linkPath = plantSymlink();
    expectThrowsCode(() => openSyncNoFollow(linkPath), 'ELOOP');
  });

  it('propagates ENOENT for missing paths', async () => {
    const dir = makeTempDir();
    expect(await rejectionCode(openNoFollow(join(dir, 'missing.txt')))).toBe(
      'ENOENT',
    );
    expectThrowsCode(
      () => openSyncNoFollow(join(dir, 'missing.txt')),
      'ENOENT',
    );
  });
});

// 【補足】代替経路（O_NOFOLLOW が無い環境）。lstat で「開く前のファイル」を記録 → open →
// 開いた fd を fstat して dev/ino を照合、という手順の各段階が正しく働くことを検証する。
describe('openNoFollow without O_NOFOLLOW (Windows flag set)', () => {
  // 【補足】fs をモックした状態で no-follow-open.js を改めて動的 import し、代替経路版の関数を得る。
  async function importWithoutNoFollow(build?: FsOverrides) {
    mockNoFollowFs(build);
    const mockedFs = await import('node:fs');
    const { openNoFollow: openFallback, openSyncNoFollow: openSyncFallback } =
      await import('./no-follow-open.js');
    return { mockedFs, openFallback, openSyncFallback };
  }

  afterEach(() => {
    vi.doUnmock('node:fs');
    vi.resetModules();
  });

  it('opens a regular file through the lstat/open/fstat fallback', async () => {
    const filePath = writeTempFile('fallback-payload');
    const { openFallback } = await importWithoutNoFollow();
    expect(await readAndClose(await openFallback(filePath))).toBe(
      'fallback-payload',
    );
  });

  itNoSymlink('refuses a symlinked path via the pre-open lstat', async () => {
    const linkPath = plantSymlink();
    const { openFallback, openSyncFallback } = await importWithoutNoFollow();
    expect(await rejectionCode(openFallback(linkPath))).toBe('ELOOP');
    expectThrowsCode(() => openSyncFallback(linkPath), 'ELOOP');
  });

  it('refuses when the file identity changes between lstat and open', async () => {
    // Simulates the TOCTOU race the fallback exists for: the path passes
    // the lstat check, then gets swapped before the identity re-check on
    // the opened fd. A real race is impractical to schedule in a unit
    // test, so the re-check is fed a mismatched identity directly through
    // the fs mock (the async FileHandle.stat() path bypasses fs.fstatSync
    // and cannot be intercepted this way; the identity predicate is shared
    // between the two variants).
    //
    // 日本語
    // 代替経路が対策している TOCTOU（チェック時と使用時のずれ）競合を模擬する: パスが lstat の
    // チェックを通過した後、開いた fd での同一性再確認より前に差し替えられるケース。本物の競合を
    // 単体テストで狙って起こすのは現実的でないため、fs モックで再確認側に不一致の同一性を直接渡す
    // （非同期版の FileHandle.stat() は fs.fstatSync を経由しないのでこの方法では差し替えられないが、
    // 同一性判定のロジックは同期・非同期で共通）。
    const filePath = writeTempFile('payload');
    const closeSpy = vi.fn();
    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      fstatSync: ((fd: number) => {
        const stats = actual.fstatSync(fd);
        return perturbedStats(stats, { ino: differentIdentity(stats.ino) });
      }) as typeof actual.fstatSync,
      // Pin the rejection-path fd close: without it every sync fallback
      // refusal leaks the raw fd it opened for the identity re-check.
      // 拒否時に fd を close することを固定（検証）する: これが無いと、同期版の拒否のたびに
      // 同一性再確認のために開いた生の fd がリーク（閉じられずに残る）する。
      closeSync: ((fd: number) => {
        closeSpy();
        return actual.closeSync(fd);
      }) as typeof actual.closeSync,
    }));

    expectThrowsCode(() => openSyncFallback(filePath), 'ELOOP');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses when the device identity changes between lstat and open', async () => {
    // dev half of the dev/ino identity re-check: inode numbers are unique
    // only per-device, so a path swapped to a DIFFERENT device carrying a
    // colliding inode (attacker-controlled second mount, bind mount) must
    // still be refused. Mirrors the ino-mismatch variant with dev + 1.
    //
    // 日本語
    // dev/ino 同一性再確認のうち dev 側の検証。inode 番号はデバイスごとにしか一意でないため、
    // 偶然同じ inode を持つ「別デバイス」上のファイル（攻撃者が用意した別マウントや bind mount）に
    // 差し替えられた場合も拒否しなければならない。ino 不一致版のテストを dev で行ったもの。
    const filePath = writeTempFile('payload');
    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      fstatSync: ((fd: number) => {
        const stats = actual.fstatSync(fd);
        return perturbedStats(stats, { dev: differentIdentity(stats.dev) });
      }) as typeof actual.fstatSync,
    }));

    expectThrowsCode(() => openSyncFallback(filePath), 'ELOOP');
  });

  it('refuses an identity that differs only above 2^53 (NTFS file index)', async () => {
    // NTFS reports a 64-bit file index that Node rounds at the JS number
    // boundary, so these ids are distinct as bigints yet the SAME double. A
    // number-backed comparison waves the swap through; `{ bigint: true }` at
    // the stat call sites is the only thing keeping the re-check exact on
    // such a volume, and only this case observes it (Linux and macOS inodes
    // are small, so every other test passes with it removed).
    //
    // The offsets sit above 2^60, where double spacing is 256: both round to
    // 2^60. 2^53+1 and 2^53+2 would NOT collapse (spacing there is 2).
    //
    // The mock mirrors Node: a BigIntStats with the exact id for the bigint
    // call, a Stats with the rounded one otherwise. ELOOP (not EUNVERIFIABLE)
    // pins the mismatch branch: core's hasVerifiableInode is
    // `Number(ino) !== 0`, so this id is still verifiable and compared.
    //
    // 日本語
    // NTFS は 64 ビットのファイルインデックスを返すが、Node は JS の number（倍精度浮動小数点）の
    // 範囲で丸めてしまう。そのためこれらの ID は bigint としては別物なのに、double としては同じ値になる。
    // number で比較すると差し替えを見逃してしまう。stat 呼び出し箇所の `{ bigint: true }` だけが
    // そうしたボリュームでの再確認を正確に保っており、それを観測できるのはこのケースだけ
    // （Linux/macOS の inode は小さいので、bigint 指定を外しても他のテストはすべて通ってしまう）。
    //
    // 値は 2^60 より上に置いている。そこでは double の間隔が 256 なので、両方とも 2^60 に丸まる。
    // 2^53+1 と 2^53+2 では間隔が 2 なので同じ値にはならない（テストにならない）。
    //
    // モックは Node の挙動をまねる: bigint 指定の呼び出しには正確な ID の BigIntStats を、
    // それ以外には丸めた ID の Stats を返す。EUNVERIFIABLE ではなく ELOOP を期待することで
    // 「不一致」分岐を固定する: core の hasVerifiableInode は `Number(ino) !== 0` なので、
    // この ID は「検証可能」と判定され、比較まで進む。
    // 【補足】Java の long は 64 ビット整数だが、JS の number は 53 ビットまでしか整数を正確に表せない点に注意。
    const filePath = writeTempFile('payload');

    const PRE_OPEN_INO = 2n ** 60n + 1n;
    const SWAPPED_INO = 2n ** 60n + 2n;
    // Fixture guard: without it, editing the constants could silently turn
    // the case into a no-op (they must collapse as doubles, not as bigints).
    // テストデータの前提チェック: これが無いと、定数を編集した際にこのケースが気付かれずに
    // 無意味なテストになり得る（double としては同じ、bigint としては別、でなければならない）。
    expect(PRE_OPEN_INO).not.toBe(SWAPPED_INO);
    expect(Number(PRE_OPEN_INO)).toBe(Number(SWAPPED_INO));

    const wantsBigint = (opts: unknown): boolean =>
      typeof opts === 'object' &&
      opts !== null &&
      (opts as { bigint?: boolean }).bigint === true;

    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
        if (wantsBigint(args[1])) {
          return perturbedStats(actual.lstatSync(args[0], { bigint: true }), {
            ino: PRE_OPEN_INO,
          });
        }
        return perturbedStats(actual.lstatSync(args[0]), {
          ino: Number(PRE_OPEN_INO),
        });
      }) as typeof actual.lstatSync,
      fstatSync: ((...args: Parameters<typeof actual.fstatSync>) => {
        if (wantsBigint(args[1])) {
          return perturbedStats(actual.fstatSync(args[0], { bigint: true }), {
            ino: SWAPPED_INO,
          });
        }
        return perturbedStats(actual.fstatSync(args[0]), {
          ino: Number(SWAPPED_INO),
        });
      }) as typeof actual.fstatSync,
    }));

    expectThrowsCode(() => openSyncFallback(filePath), 'ELOOP');
  });

  it('refuses when the file identity changes between lstat and open (async)', async () => {
    // Async counterpart of the sync identity-change test. The opened
    // FileHandle's stat() cannot be intercepted through fs mocks, so the
    // pre-open lstat is doctored instead (same prototype trick, ino + 1).
    // This pins openNoFollow's try/assertSameIdentity/catch-and-close block:
    // the symlink tests all reject earlier at isSymbolicLink(), so deleting
    // that block keeps them green while leaking the rejection-path handle.
    //
    // 日本語
    // 同期版の「同一性が変わった」テストの非同期版。開いた FileHandle の stat() は fs モックでは
    // 差し替えられないので、代わりに開く前の lstat の結果を改ざんする（同じプロトタイプ維持の手法で ino を変える）。
    // これにより openNoFollow 内の try/assertSameIdentity/catch して close する処理を固定する:
    // symlink 系のテストはすべてそれより前の isSymbolicLink() で拒否されるため、その処理を消しても
    // 他のテストは通ったまま、拒否時のハンドルがリークしてしまう。
    const filePath = writeTempFile('payload');
    let closeSpy: ReturnType<typeof vi.spyOn> | undefined;
    const { openFallback } = await importWithoutNoFollow((actual) => ({
      promises: {
        ...actual.promises,
        lstat: (async (p: string) => {
          const stats = await actual.promises.lstat(p);
          return perturbedStats(stats, { ino: differentIdentity(stats.ino) });
        }) as typeof actual.promises.lstat,
        open: (async (...args: Parameters<typeof actual.promises.open>) => {
          const handle = await actual.promises.open(...args);
          closeSpy = vi.spyOn(handle, 'close');
          return handle;
        }) as typeof actual.promises.open,
      },
    }));

    expect(await rejectionCode(openFallback(filePath))).toBe('ELOOP');
    expect(closeSpy).toBeDefined();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  // The identity re-check must compare the opened fd against the PRE-OPEN
  // lstat snapshot. These tests perturb every lstat AFTER the first call,
  // so an implementation re-basing the comparison on a fresh post-open
  // lstat would see the perturbed stats, mismatch the fd, and throw ELOOP;
  // the correct single-lstat implementation opens and reads the payload.
  //
  // 日本語
  // 同一性の再確認は、開いた fd と「開く前」の lstat スナップショットを比較しなければならない。
  // ここでのテストは 2 回目以降の lstat 結果をすべて改ざんする。そのため、開いた後に lstat し直して
  // 比較する（誤った）実装は改ざん値を見て fd と不一致になり ELOOP を投げる。
  // lstat を 1 回だけ行う正しい実装なら、ファイルを開いて中身を読める。
  function perturbedSnapshotFs(): FsOverrides {
    let lstatCalls = 0;
    return (actual) => {
      const snapshotStats = <T extends BigIntStats | Stats>(stats: T): T => {
        lstatCalls += 1;
        return lstatCalls === 1
          ? stats
          : perturbedStats(stats, { ino: differentIdentity(stats.ino) });
      };
      return {
        lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
          const stats = actual.lstatSync(...args);
          return stats ? snapshotStats(stats) : stats;
        }) as typeof actual.lstatSync,
        promises: {
          ...actual.promises,
          lstat: (async (...args: Parameters<typeof actual.promises.lstat>) =>
            snapshotStats(
              await actual.promises.lstat(...args),
            )) as typeof actual.promises.lstat,
        },
      };
    };
  }

  it('compares the opened fd against the PRE-OPEN lstat snapshot (sync)', async () => {
    const filePath = writeTempFile('snapshot-payload');
    const { openSyncFallback } = await importWithoutNoFollow(
      perturbedSnapshotFs(),
    );
    expect(readSyncAndClose(openSyncFallback(filePath))).toBe(
      'snapshot-payload',
    );
  });

  it('compares the opened handle against the PRE-OPEN lstat snapshot (async)', async () => {
    const filePath = writeTempFile('snapshot-payload');
    const { openFallback } = await importWithoutNoFollow(perturbedSnapshotFs());
    expect(await readAndClose(await openFallback(filePath))).toBe(
      'snapshot-payload',
    );
  });

  it('refuses when the filesystem cannot prove identity (inode 0)', async () => {
    // FAT/exFAT/SMB volumes report ino 0 for every file; the comparison
    // would be vacuous there, so the helper fails closed (#8290 posture).
    // FAT/exFAT/SMB のボリュームはすべてのファイルで ino 0 を返す。そこでは比較が無意味になるため、
    // ヘルパーは安全側に倒して拒否する（fail closed、#8290 の方針）。
    const filePath = writeTempFile('payload');
    const closeSpy = vi.fn();
    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      lstatSync: ((p: string) =>
        perturbedStats(actual.lstatSync(p), {
          ino: 0,
        })) as typeof actual.lstatSync,
      // Same rejection-path fd close pin as the identity-change test.
      // 同一性変化テストと同じく、拒否時に fd を close することを固定する。
      closeSync: ((fd: number) => {
        closeSpy();
        return actual.closeSync(fd);
      }) as typeof actual.closeSync,
    }));

    // Distinct from a genuine symlink refusal: the code must NOT be
    // 'ELOOP', or consumers' ELOOP-specific handling (symlink-escape
    // flags, "not a regular file" errors, binary-row collapses) misfires
    // on legitimate files that merely live on an inode-0 volume.
    // 本物の symlink 拒否とは区別する: コードは 'ELOOP' であってはならない。さもないと、呼び出し側の
    // ELOOP 専用の処理（symlink 脱出フラグ、「通常ファイルではない」エラー、バイナリ行の折りたたみ）が、
    // 単に inode 0 のボリューム上にあるだけの正当なファイルに対して誤作動する。
    const error = thrownBy(() => openSyncFallback(filePath));
    expect(error).toBeDefined();
    expect(error?.code).toBe(UNVERIFIABLE_IDENTITY_CODE);
    expect(error?.code).not.toBe('ELOOP');
    expect(isUnverifiableIdentityError(error)).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('still rejects with ELOOP when the rejection-path close fails (sync)', async () => {
    // The identity-mismatch close is best-effort: if closeSync itself
    // throws, the pinned ELOOP refusal must still surface, not the close
    // error (deleting the swallow around fs.closeSync fails this test).
    // 同一性不一致時の close はベストエフォート: closeSync 自体が例外を投げても、表に出るべきは
    // close のエラーではなく ELOOP の拒否（fs.closeSync を囲む例外の握りつぶしを消すとこのテストが落ちる）。
    const filePath = writeTempFile('payload');
    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      fstatSync: ((fd: number) => {
        const stats = actual.fstatSync(fd);
        return perturbedStats(stats, { ino: differentIdentity(stats.ino) });
      }) as typeof actual.fstatSync,
      closeSync: (() => {
        throw Object.assign(new Error('close failed'), { code: 'EBADF' });
      }) as typeof actual.closeSync,
    }));

    expectThrowsCode(() => openSyncFallback(filePath), 'ELOOP');
  });

  it('still rejects with EUNVERIFIABLE when the rejection-path close fails (inode 0)', async () => {
    // Same best-effort-close pin for the inode-0 refusal: a throwing
    // closeSync must not mask the UNVERIFIABLE_IDENTITY_CODE error.
    // inode 0 による拒否でも同様: closeSync が例外を投げても UNVERIFIABLE_IDENTITY_CODE のエラーを隠してはならない。
    const filePath = writeTempFile('payload');
    const { openSyncFallback } = await importWithoutNoFollow((actual) => ({
      lstatSync: ((p: string) =>
        perturbedStats(actual.lstatSync(p), {
          ino: 0,
        })) as typeof actual.lstatSync,
      closeSync: (() => {
        throw Object.assign(new Error('close failed'), { code: 'EBADF' });
      }) as typeof actual.closeSync,
    }));

    const error = thrownBy(() => openSyncFallback(filePath));
    expect(error).toBeDefined();
    expect(error?.code).toBe(UNVERIFIABLE_IDENTITY_CODE);
  });

  it('still rejects with ELOOP when the rejection-path close fails (async)', async () => {
    // Async best-effort-close pin: a rejecting handle.close() must not mask
    // the pinned ELOOP refusal (deleting the .catch(() => {}) on
    // handle.close() in openNoFollow fails this test with the rejection).
    // 非同期版のベストエフォート close の固定: handle.close() が reject しても ELOOP の拒否を隠してはならない
    // （openNoFollow 内の handle.close() に付いた .catch(() => {}) を消すと、このテストは close の reject で落ちる）。
    const filePath = writeTempFile('payload');
    const { openFallback } = await importWithoutNoFollow((actual) => ({
      promises: {
        ...actual.promises,
        lstat: (async (p: string) => {
          const stats = await actual.promises.lstat(p);
          return perturbedStats(stats, { ino: differentIdentity(stats.ino) });
        }) as typeof actual.promises.lstat,
        open: (async (...args: Parameters<typeof actual.promises.open>) => {
          const handle = await actual.promises.open(...args);
          vi.spyOn(handle, 'close').mockRejectedValue(
            Object.assign(new Error('close failed'), { code: 'EIO' }),
          );
          return handle;
        }) as typeof actual.promises.open,
      },
    }));

    expect(await rejectionCode(openFallback(filePath))).toBe('ELOOP');
  });

  it('propagates ENOENT for missing paths', async () => {
    const dir = makeTempDir();
    const { openFallback, openSyncFallback } = await importWithoutNoFollow();
    expect(await rejectionCode(openFallback(join(dir, 'missing.txt')))).toBe(
      'ENOENT',
    );
    expectThrowsCode(
      () => openSyncFallback(join(dir, 'missing.txt')),
      'ENOENT',
    );
  });
});
