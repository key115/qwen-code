/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktreeSessionService.ts のテスト。対象は、セッション履歴（JSONL）
// の隣に置く「サイドカー」JSON（`<sessionId>.worktree.json`）の読み書き・削除と、`--resume` 時に
// worktree の文脈を復元する restoreWorktreeContext()、セッションのプロセスが生きているかを判定する
// getSessionRuntimeLiveness() 系。本番の呼び出し元は packages/cli/src/ui/AppContainer.tsx、
// nonInteractiveCli.ts、acp-integration/acpAgent.ts、cli/src/serve/（デーモン）など。
// テストの観点は大きく 3 つ:
//   1. 壊れた・改ざんされた・途中で差し替えられたサイドカーを安全に扱う（例外で再開を止めない、
//      シンボリックリンクやハードリンクを辿らない、巨大ファイルを読み込まない）。
//   2. 削除・書き込みが他プロセスの更新と競合しても、新しい記録を誤って消さない。
//   3. 生存判定は不確かなら 'unknown'（＝生きているかもしれない）に倒し、他セッションの worktree を奪わない。
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  onTestFinished,
  vi,
} from 'vitest';
import * as fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readWorktreeSession,
  readWorktreeSessionStrict,
  writeWorktreeSession,
  createWorktreeSession,
  clearWorktreeSession,
  clearWorktreeSessionDurable,
  restoreWorktreeContext,
  getSessionRuntimeLiveness,
  inspectSessionRuntimeLiveness,
  isSessionRuntimeActive,
  WorktreeSessionReadInconclusiveError,
  WorktreeRestoreRefusedError,
  type WorktreeSession,
} from './worktreeSessionService.js';
import { readWorktreeSessionMarker } from './gitWorktreeService.js';
import { Storage } from '../config/storage.js';
import { writeRuntimeStatus } from '../utils/runtimeStatus.js';

// 【補足】unlink（ファイル削除）を一時停止させる「ゲート」。テストが active に対象パスを
// 設定すると、そのパス（またはその `.clear-*` 一時名）への unlink は reached() で到達を
// 知らせた後、release の Promise が解決されるまで待たされる。これで「削除の直前に別の書き込みが
// 割り込む」という競合状態を決定的に再現できる。1 回発動すると自動で解除される。
// vi.hoisted() は vi.mock() より先に評価されるため、モックのファクトリから参照できる。
const unlinkGate = vi.hoisted(() => ({
  active: undefined as
    | {
        filePath: string;
        reached: () => void;
        release: Promise<void>;
      }
    | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const wrapped = {
    ...actual,
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      const gate = unlinkGate.active;
      if (
        gate &&
        (String(args[0]) === gate.filePath ||
          String(args[0]).startsWith(`${gate.filePath}.clear-`))
      ) {
        unlinkGate.active = undefined;
        gate.reached();
        await gate.release;
      }
      return actual.unlink(...args);
    },
  };
  return { ...wrapped, default: wrapped };
});

// 【補足】テスト全体で使う正常なサイドカーの内容。必須 6 フィールドがすべて揃っている。
const sample: WorktreeSession = {
  slug: 'my-feature',
  worktreePath: '/repo/.qwen/worktrees/my-feature',
  worktreeBranch: 'worktree-my-feature',
  originalCwd: '/repo',
  originalBranch: 'main',
  originalHeadCommit: 'abc1234',
};

let tmpDir: string;
let filePath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-session-test-'));
  filePath = path.join(tmpDir, 'test.worktree.json');
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// 【補足】短いヘルパー群: 生文字列/JSON の書き込み、厳格読み取り、'invalid' 判定の期待、
// ファイル存在確認（stat が成功すれば true、失敗すれば false に変換）。
const writeRaw = (content: string) => fs.writeFile(filePath, content, 'utf-8');
const writeJson = (value: unknown) => writeRaw(JSON.stringify(value));
const strictRead = () => readWorktreeSessionStrict(filePath);
const expectStrictInvalid = () =>
  expect(strictRead()).resolves.toMatchObject({ state: 'invalid' });
const exists = () =>
  fs.stat(filePath).then(
    () => true,
    () => false,
  );

// 【補足】readWorktreeSession: 寛容な読み取り。問題があれば例外ではなく null を返す
// （呼び出し側は「サイドカー無し」と同じに扱える）。ただし中断（abort）だけは例外で伝える。
describe('readWorktreeSession', () => {
  // 【補足】AbortController で中断済みのシグナルを渡すと、呼び出し側が指定した理由（reason）の
  // Error がそのまま reject される（null に握りつぶされない）ことを確認する。
  it('propagates the caller abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('worktree sidecar read cancelled');
    controller.abort(reason);

    await expect(
      readWorktreeSession(filePath, { signal: controller.signal }),
    ).rejects.toBe(reason);
  });

  it('returns null when file does not exist', async () => {
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('reads back what was written', async () => {
    await writeJson(sample);
    expect(await readWorktreeSession(filePath)).toEqual(sample);
  });

  it('returns null for malformed JSON instead of throwing', async () => {
    // Robustness against partial writes / crashes / manual edits.
    // A throwing read would block --resume on every subsequent attempt.
    // 部分書き込み・クラッシュ・手作業での編集に対する堅牢性。読み取りが例外を投げると、
    // 以後の --resume が毎回止まってしまう。
    await writeRaw('not valid json {');
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  // 【補足】戻り値はどちらも null だが、onInvalid コールバックは「壊れている」場合だけ呼ばれ、
  // 「ファイルが無い」「正常」の場合は呼ばれない。呼び出し側はこれで壊れた記録の掃除などを判断できる。
  it('can distinguish malformed records from genuine absence', async () => {
    const onInvalid = vi.fn();
    await writeRaw('not valid json {');
    await expect(
      readWorktreeSession(filePath, { onInvalid }),
    ).resolves.toBeNull();
    expect(onInvalid).toHaveBeenCalledTimes(1);

    await fs.rm(filePath);
    await expect(
      readWorktreeSession(filePath, { onInvalid }),
    ).resolves.toBeNull();
    expect(onInvalid).toHaveBeenCalledTimes(1);

    onInvalid.mockClear();
    await writeJson(sample);
    await expect(readWorktreeSession(filePath, { onInvalid })).resolves.toEqual(
      sample,
    );
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it('returns null when sidecar is missing required fields', async () => {
    // Partial write or schema drift — must not propagate undefined paths
    // to consumers (removeUserWorktree, git status, Footer rendering).
    // 部分書き込みやスキーマの食い違い ── undefined のパスを利用側（removeUserWorktree、
    // git status、Footer の表示）に流してはいけない。
    await writeJson({ slug: 'x', worktreePath: '/p' }); // missing 4 fields （4 フィールド欠落）
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('returns null when a required field has the wrong type', async () => {
    await writeJson({ ...sample, slug: 42 });
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  // 【補足】上限は 64 KiB。1 バイトでも超えたら中身をメモリに読み込まずに null を返す
  // （巨大ファイルを置かれてもメモリを食い尽くさないため）。
  it('rejects an oversized sidecar without reading it into memory', async () => {
    await fs.writeFile(filePath, 'x'.repeat(64 * 1024 + 1), 'utf8');
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('re-reads and returns the new document when a rename lands during the read', async () => {
    // The daemon's writeWorktreeSession call sites rename a complete,
    // fsync'd document over the sidecar path. A read that observes the swap
    // must not collapse into the corrupt-sidecar null (restoreWorktreeContext
    // deletes that) — it re-reads once and returns the replacement.
    // デーモン側の writeWorktreeSession 呼び出し箇所は、完全で fsync 済みの文書をサイドカーの
    // パスへ rename で差し替える。読み取り中にその差し替えを観測しても、「壊れたサイドカー」の
    // null に潰してはいけない（restoreWorktreeContext はそれを削除してしまう）── 1 回だけ
    // 読み直して新しい内容を返す。
    // 【補足】仕掛け: FileHandle のプロトタイプの stat() をスパイし、初回の stat 直後に
    // 別ファイルをこのパスへ rename する。これで「open した inode とパスが指す inode が食い違う」
    // 状況を作り、読み直しで replacement が返ることを確認する。
    await writeWorktreeSession(filePath, sample);
    const replacement: WorktreeSession = { ...sample, slug: 'slug-b' };
    const stagedPath = path.join(tmpDir, 'staged.worktree.json');
    await writeWorktreeSession(stagedPath, replacement);

    const probe = await fs.open(filePath, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    const originalStat = prototype.stat;
    await probe.close();
    let renamed = false;
    const statSpy = vi
      .spyOn(prototype, 'stat')
      .mockImplementation(async function (this: typeof probe) {
        const stats = await originalStat.call(this);
        if (!renamed) {
          renamed = true;
          await fs.rename(stagedPath, filePath);
        }
        return stats;
      });

    try {
      await expect(readWorktreeSession(filePath)).resolves.toEqual(replacement);
      expect(renamed).toBe(true);
    } finally {
      statSpy.mockRestore();
    }
  });

  it('continues reading a stable sidecar after a short read', async () => {
    // POSIX permits short reads on regular files (FUSE/NFS); a truncated
    // document must not be misread as corrupt JSON and deleted.
    // POSIX では通常ファイルでも短い読み取り（short read: 要求より少ないバイト数しか返らない）が
    // 許される（FUSE/NFS など）。途中で切れた内容を壊れた JSON と誤読して削除してはいけない。
    // 【補足】read() を 1 回最大 5 バイトに制限するモックを入れ、ループで最後まで読み切って
    // 正しい内容が返ること・read が複数回呼ばれたことを確認する。
    await fs.writeFile(filePath, JSON.stringify(sample), 'utf8');
    const probe = await fs.open(filePath, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    const originalRead = prototype.read;
    await probe.close();
    const shortRead = function (
      this: typeof probe,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      return originalRead.call(this, {
        buffer,
        offset,
        length: Math.min(length, 5),
        position,
      });
    };
    const readSpy = vi
      .spyOn(prototype, 'read')
      .mockImplementation(shortRead as typeof prototype.read);

    try {
      await expect(readWorktreeSession(filePath)).resolves.toEqual(sample);
      expect(readSpy.mock.calls.length).toBeGreaterThan(1);
    } finally {
      readSpy.mockRestore();
    }
  });

  // 【補足】サイドカーのパスがシンボリックリンクなら辿らずに null を返し、リンク先も変更しない。
  // 攻撃者がリンクを置いて任意のファイルを読ませる／消させるのを防ぐ。
  // Windows ではシンボリックリンク作成に特権が要るためスキップ。
  it.skipIf(process.platform === 'win32')(
    'does not follow a sidecar symlink',
    async () => {
      const target = path.join(tmpDir, 'target.json');
      await fs.writeFile(target, JSON.stringify(sample), 'utf8');
      await fs.symlink(target, filePath);

      expect(await readWorktreeSession(filePath)).toBeNull();
      expect(await fs.readFile(target, 'utf8')).toBe(JSON.stringify(sample));
    },
  );
});

// 【補足】readWorktreeSessionStrict: 厳格な読み取り。null ではなく
// { state: 'missing' | 'valid' | 'invalid', ... } の判別可能なユニオン型（discriminated union）で
// 結果を返し、invalid の場合は reason で理由も示す。デーモン（cli/src/serve/）が使う。
describe('readWorktreeSessionStrict', () => {
  // 【補足】ファイルの同一性（inode 番号など）を「別物」に見せるための値を作る。
  // stat を bigint モードで呼ぶと bigint が返るため、number と bigint の両方に対応している。
  const differentIdentity = (value: number | bigint): number | bigint =>
    typeof value === 'bigint' ? (value === 1n ? 2n : 1n) : value === 1 ? 2 : 1;

  /** Restores `spy` when the current test finishes, pass or fail. （現在のテストが成功・失敗どちらで終わっても `spy` を元に戻す。） */
  function restoredAfterTest<T extends { mockRestore(): void }>(spy: T): T {
    onTestFinished(() => spy.mockRestore());
    return spy;
  }

  /** Writes `sample` and returns the FileHandle prototype, for spying on. （`sample` を書き込み、スパイ対象にする FileHandle のプロトタイプを返す。） */
  // 【補足】FileHandle クラスは直接 import できないため、一度ファイルを open して得たインスタンスから
  // Object.getPrototypeOf() でプロトタイプを取り出し、そのメソッド（read/stat 等）をスパイする。
  async function sampleHandlePrototype(): Promise<FileHandle> {
    await writeJson(sample);
    const probe = await fs.open(filePath, 'r');
    await probe.close();
    return Object.getPrototypeOf(probe) as FileHandle;
  }

  it('distinguishes missing, valid, and malformed sidecars', async () => {
    await expect(strictRead()).resolves.toEqual({ state: 'missing' });

    await writeJson(sample);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: sample,
    });

    await writeRaw('{broken');
    await expectStrictInvalid();
  });

  // 【補足】シンボリックリンク、ハードリンク（リンク数 > 1）、64 KiB 超のサイドカーはすべて invalid。
  // ハードリンクも拒否するのは、別の場所にある本物のファイルと実体を共有している可能性があるため。
  it('rejects symlinked, hard-linked, and oversized sidecars', async () => {
    const target = path.join(tmpDir, 'target');
    await fs.writeFile(target, JSON.stringify(sample), 'utf8');
    await fs.symlink(target, filePath);
    await expectStrictInvalid();

    await fs.unlink(filePath);
    await fs.link(target, filePath);
    await expectStrictInvalid();

    await fs.unlink(filePath);
    await fs.writeFile(filePath, 'x'.repeat(64 * 1024 + 1));
    await expectStrictInvalid();
  });

  // 【補足】readFile（全体読み込み）は使わず、上限 + 1 バイト（64 KiB + 1）だけを read() で読む
  // ことを確認する。+1 バイト読めたら「上限超過」と判定できる仕組み。
  it('uses a bounded read for sidecar contents', async () => {
    const prototype = await sampleHandlePrototype();
    const readSpy = restoredAfterTest(vi.spyOn(prototype, 'read'));
    const readFileSpy = restoredAfterTest(vi.spyOn(prototype, 'readFile'));

    await expect(strictRead()).resolves.toMatchObject({ state: 'valid' });
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(readSpy).toHaveBeenCalledWith(
      expect.any(Buffer),
      0,
      64 * 1024 + 1,
      0,
    );
  });

  // 【補足】以下 3 つは TOCTOU（検査と使用の間の競合）対策の検証。
  // open したファイルの inode がパスの inode と最初から違う／読み取り中に変わる／読み取り中に
  // ファイルが消える、それぞれで別々の reason 付き invalid を返すことを確認する。
  it('rejects a sidecar whose opened identity differs from its path', async () => {
    const prototype = await sampleHandlePrototype();
    const originalStat = prototype.stat;
    restoredAfterTest(vi.spyOn(prototype, 'stat')).mockImplementationOnce(
      async function (this: FileHandle) {
        const stats = await originalStat.call(this, { bigint: true });
        return Object.assign(stats, {
          ino: differentIdentity(stats.ino),
        });
      },
    );

    await expect(strictRead()).resolves.toEqual({
      state: 'invalid',
      reason: 'sidecar identity changed before read',
    });
  });

  it('rejects a sidecar whose opened identity changes during the read', async () => {
    const prototype = await sampleHandlePrototype();
    const originalStat = prototype.stat;
    let statCalls = 0;
    restoredAfterTest(vi.spyOn(prototype, 'stat')).mockImplementation(
      async function (this: FileHandle) {
        const stats = await originalStat.call(this, { bigint: true });
        statCalls++;
        return statCalls === 2
          ? Object.assign(stats, {
              ino: differentIdentity(stats.ino),
            })
          : stats;
      },
    );

    await expect(strictRead()).resolves.toEqual({
      state: 'invalid',
      reason: 'sidecar identity changed during read',
    });
  });

  it('distinguishes a sidecar that disappears during the read', async () => {
    const prototype = await sampleHandlePrototype();
    const originalRead = prototype.read;
    let removed = false;
    restoredAfterTest(vi.spyOn(prototype, 'read')).mockImplementation(
      async function (
        this: FileHandle,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) {
        const result = await originalRead.call(this, {
          buffer,
          offset,
          length,
          position,
        });
        if (!removed) {
          removed = true;
          await fs.unlink(filePath);
        }
        return result;
      } as typeof prototype.read,
    );

    await expect(strictRead()).resolves.toEqual({
      state: 'invalid',
      reason: 'sidecar disappeared during read',
    });
  });

  it('continues reading a stable sidecar after a short read', async () => {
    const prototype = await sampleHandlePrototype();
    const originalRead = prototype.read;
    const shortRead = function (
      this: FileHandle,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      return originalRead.call(this, {
        buffer,
        offset,
        length: Math.min(length, 5),
        position,
      });
    };
    const readSpy = restoredAfterTest(
      vi.spyOn(prototype, 'read'),
    ).mockImplementation(shortRead as typeof prototype.read);

    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: sample,
    });
    expect(readSpy.mock.calls.length).toBeGreaterThan(1);
  });
});

// 【補足】writeWorktreeSession: サイドカーを（原子的に）書き込む。基本の書き込み・上書き・親
// ディレクトリ作成に加え、任意フィールド（supersedes/supersededBy、worktreeBase、worktreeRemoved、
// carriedEntries、carriedFrom）が往復（round-trip: 書いて読んで同じ値に戻る）すること、
// 型が誤っていれば厳格読み取りで invalid になることを確認する。テスト名の R5-4 / R9-6 / R5-14 は
// 【推測】レビュー指摘の番号で、その指摘に対する修正の回帰テストであることを示す。
describe('writeWorktreeSession', () => {
  it('writes a readable JSON file', async () => {
    await writeWorktreeSession(filePath, sample);
    const raw = await fs.readFile(filePath, 'utf-8');
    expect(JSON.parse(raw)).toEqual(sample);
  });

  it('overwrites existing file', async () => {
    await writeWorktreeSession(filePath, sample);
    const updated = { ...sample, slug: 'updated' };
    await writeWorktreeSession(filePath, updated);
    expect(await readWorktreeSession(filePath)).toEqual(updated);
  });

  it('creates parent directory if missing', async () => {
    const nestedPath = path.join(tmpDir, 'nested', 'deep', 'session.json');
    await writeWorktreeSession(nestedPath, sample);
    expect(await readWorktreeSession(nestedPath)).toEqual(sample);
  });

  // 【補足】worktree のリセットで、旧セッション側に supersededBy（後継の ID）、新セッション側に
  // supersedes（引き継ぎ元の ID）が書かれる。どちらも保存・読み取りで失われないこと。
  it('round-trips the supersede link fields used by worktree reset', async () => {
    const linked: WorktreeSession = { ...sample, supersedes: 'session-old' };
    await writeWorktreeSession(filePath, linked);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: linked,
    });

    const superseded: WorktreeSession = {
      ...sample,
      supersededBy: 'session-new',
    };
    await writeWorktreeSession(filePath, superseded);
    await expect(readWorktreeSession(filePath)).resolves.toEqual(superseded);
  });

  it('rejects sidecars with non-string supersede links', async () => {
    await writeJson({ ...sample, supersededBy: 42 });
    await expectStrictInvalid();

    await writeJson({ ...sample, supersedes: null });
    await expectStrictInvalid();
  });

  it('round-trips the worktreeBase creation-base field (R5-4)', async () => {
    const withBase: WorktreeSession = {
      ...sample,
      worktreeBase: 'c'.repeat(40),
    };
    await writeWorktreeSession(filePath, withBase);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: withBase,
    });
  });

  it('rejects a sidecar with a non-string worktreeBase', async () => {
    await writeJson({ ...sample, worktreeBase: 42 });
    await expectStrictInvalid();
  });

  it('round-trips the snapshot removal binding', async () => {
    const session: WorktreeSession = {
      ...sample,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    };
    await writeWorktreeSession(filePath, session);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session,
    });
  });

  // 【補足】worktreeRemoved.archiveKey は「スナップショット tar.gz のファイル名だけ」でなければならない。
  // null・空オブジェクト・数値・`../` によるディレクトリ脱出（パストラバーサル）・サブディレクトリ付き・
  // 余計なキー（path）・拡張子違いは、すべて invalid として拒否されることを確認する。
  it('rejects malformed snapshot removal bindings', async () => {
    const invalid = [
      null,
      {},
      { archiveKey: 42 },
      { archiveKey: '../escape.worktree-snapshot.tar.gz' },
      { archiveKey: 'nested/archive.worktree-snapshot.tar.gz' },
      { archiveKey: 'archive.worktree-snapshot.tar.gz', path: '/tmp/a' },
      { archiveKey: 'archive.json' },
    ];
    for (const worktreeRemoved of invalid) {
      await writeJson({ ...sample, worktreeRemoved });
      await expectStrictInvalid();
    }
  });

  // 【補足】carriedEntries: worktree 作成時に元のチェックアウトから持ち込んだ未コミット変更の一覧。
  // hash: null は「持ち込み時点で削除されていたファイル」、executable は実行ビットを表す【推測】。
  it('round-trips the carriedEntries overlay field (R9-6)', async () => {
    const withOverlay: WorktreeSession = {
      ...sample,
      carriedEntries: [
        { path: 'README.md', hash: 'a'.repeat(40), executable: false },
        { path: 'sub/a.txt', hash: null, executable: false },
        { path: 'run.sh', hash: 'b'.repeat(40), executable: true },
      ],
    };
    await writeWorktreeSession(filePath, withOverlay);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: withOverlay,
    });
  });

  // 【補足】このフィールド導入前に書かれた古いサイドカー（carriedEntries 無し）も valid として読めること。
  // `if (read.state === 'valid')` は型ガード（type narrowing）で、この中では read.session に安全にアクセスできる。
  it('accepts a sidecar without carriedEntries (legacy back-compat, R9-6)', async () => {
    await writeWorktreeSession(filePath, sample);
    const read = await strictRead();
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      expect(read.session.carriedEntries).toBeUndefined();
    }
  });

  it('rejects a sidecar with a wrong-typed carriedEntries (R9-6)', async () => {
    await writeJson({ ...sample, carriedEntries: 'README.md' });
    await expectStrictInvalid();

    await writeJson({ ...sample, carriedEntries: 42 });
    await expectStrictInvalid();

    await writeJson({ ...sample, carriedEntries: ['README.md', 7] });
    await expectStrictInvalid();

    await writeJson({
      ...sample,
      carriedEntries: [{ path: 'README.md', hash: 7, executable: false }],
    });
    await expectStrictInvalid();

    await writeJson({
      ...sample,
      carriedEntries: [{ path: 'README.md', hash: null }],
    });
    await expectStrictInvalid();
  });

  // 【補足】800 件の carriedEntries を入れるとサイドカーが読み取り上限（64 KiB）を超えてしまう。
  // その場合は carriedEntries だけを捨てて書き込み、サイドカー全体（特に worktreeRemoved の紐付け）が
  // 読めなくなって孤立するのを防ぐ。
  it('drops an oversized carriedEntries so the sidecar stays readable (R9-6)', async () => {
    const entries = Array.from({ length: 800 }, (_, i) => ({
      path: `some/long/path/file-${i}.txt`,
      hash: 'a'.repeat(40),
      executable: false,
    }));
    const big: WorktreeSession = {
      ...sample,
      carriedEntries: entries,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    };
    await writeWorktreeSession(filePath, big);
    const read = await strictRead();
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      // The exemption metadata is dropped (the reaper snapshots the work),
      // but the binding itself stays readable rather than orphaned.
      // 免除用のメタデータ（carriedEntries）は捨てられる（回収処理が作業をスナップショットするので
      // 失われない）が、紐付けそのものは孤立せず読める状態のまま残る。
      expect(read.session.carriedEntries).toBeUndefined();
      expect(read.session.slug).toBe(sample.slug);
      expect(read.session.worktreeRemoved).toEqual(big.worktreeRemoved);
    }
  });

  it('round-trips the carriedFrom carry-source field (R5-14)', async () => {
    const withSource: WorktreeSession = {
      ...sample,
      carriedFrom: '/repo-sibling',
    };
    await writeWorktreeSession(filePath, withSource);
    await expect(strictRead()).resolves.toEqual({
      state: 'valid',
      session: withSource,
    });
  });

  it('rejects a sidecar with a non-string carriedFrom (R5-14)', async () => {
    await writeJson({ ...sample, carriedFrom: 42 });
    await expectStrictInvalid();

    await writeJson({ ...sample, carriedFrom: null });
    await expectStrictInvalid();
  });
});

// 【補足】createWorktreeSession: サイドカーを「新規作成のみ」（既存があれば EEXIST で失敗）で、
// かつ途中状態を他者に見せずに作成する。デーモンが同じセッションに二重に worktree を割り当てるのを防ぐ。
describe('createWorktreeSession', () => {
  // 【補足】FileHandle の stat/writeFile/sync をスパイし、各呼び出しの前後でサイドカーのパスを lstat して
  // サイズを記録する。記録されたサイズが「存在しない」か「完成時のサイズ」のどちらかだけであれば、
  // 空や書きかけのファイルが一瞬でも公開されていない（一時ファイルに書いてから公開している）と言える。
  it('does not publish an empty or partial sidecar', async () => {
    const probe = await fs.open(path.join(tmpDir, 'probe'), 'w');
    const prototype = Object.getPrototypeOf(probe) as Pick<
      typeof probe,
      'stat' | 'writeFile' | 'sync'
    >;
    const originalStat = prototype.stat;
    const originalWriteFile = prototype.writeFile;
    const originalSync = prototype.sync;
    await probe.close();

    const sizes: Array<number | 'absent'> = [];
    const samplePath = async (): Promise<void> => {
      try {
        sizes.push((await fs.lstat(filePath)).size);
      } catch {
        sizes.push('absent');
      }
    };
    const statSpy = vi
      .spyOn(prototype, 'stat')
      .mockImplementation(async function (this: typeof prototype) {
        await samplePath();
        const result = await originalStat.call(this);
        await samplePath();
        return result;
      });
    const writeSpy = vi
      .spyOn(prototype, 'writeFile')
      .mockImplementation(async function (
        this: typeof prototype,
        ...args: Parameters<typeof originalWriteFile>
      ) {
        await samplePath();
        await originalWriteFile.apply(this, args);
        await samplePath();
      });
    const syncSpy = vi
      .spyOn(prototype, 'sync')
      .mockImplementation(async function (this: typeof prototype) {
        await samplePath();
        await originalSync.call(this);
        await samplePath();
      });
    try {
      await createWorktreeSession(filePath, sample);
    } finally {
      statSpy.mockRestore();
      writeSpy.mockRestore();
      syncSpy.mockRestore();
    }

    const fullSize = Buffer.byteLength(`${JSON.stringify(sample, null, 2)}\n`);
    expect(sizes.length).toBeGreaterThan(0);
    expect(
      sizes.filter((size) => size !== 'absent' && size !== fullSize),
    ).toEqual([]);
  });

  // 【補足】2 回目の作成は EEXIST で失敗し、しかも `test.worktree.json.*` という一時ファイルの
  // ゴミがディレクトリに残らないことを確認する。
  it('exclusively creates a durable sidecar', async () => {
    await createWorktreeSession(filePath, sample);
    expect(await readWorktreeSession(filePath)).toEqual(sample);

    await expect(createWorktreeSession(filePath, sample)).rejects.toMatchObject(
      { code: 'EEXIST' },
    );
    expect(
      (await fs.readdir(tmpDir)).filter((name) =>
        name.startsWith('test.worktree.json.'),
      ),
    ).toEqual([]);
  });

  it('drops an oversized carriedEntries overlay so the created sidecar stays readable (round-6)', async () => {
    const entries = Array.from({ length: 800 }, (_, i) => ({
      path: `some/long/path/file-${i}.txt`,
      hash: 'a'.repeat(40),
      executable: false,
    }));
    await createWorktreeSession(filePath, {
      ...sample,
      carriedEntries: entries,
    });
    const read = await readWorktreeSession(filePath);
    expect(read).not.toBeNull();
    expect(read!.carriedEntries).toBeUndefined();
    expect(read!.slug).toBe(sample.slug);
  });
});

// 【補足】clearWorktreeSession: サイドカーの通常の削除（worktree から抜けた時など）。
// ただし worktreeRemoved（スナップショット付き削除の紐付け）を持つサイドカーは、スナップショットの
// 復元手段を失わないよう削除を拒否する（WorktreeRestoreRefusedError）。
describe('clearWorktreeSession', () => {
  it('deletes the file', async () => {
    await writeWorktreeSession(filePath, sample);
    await clearWorktreeSession(filePath);
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('is a no-op when file does not exist', async () => {
    await expect(clearWorktreeSession(filePath)).resolves.not.toThrow();
  });

  it('refuses ordinary clearing of a retained-removal binding', async () => {
    await writeWorktreeSession(filePath, {
      ...sample,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });

    await expect(clearWorktreeSession(filePath)).rejects.toBeInstanceOf(
      WorktreeRestoreRefusedError,
    );
    await expect(readWorktreeSession(filePath)).resolves.toMatchObject({
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });
  });

  // 【補足】競合の再現: 手順は
  //   1. 通常のサイドカーを書き、unlinkGate で削除（unlink）の直前に一時停止させる。
  //   2. 停止中に、別の処理が worktreeRemoved 付きのサイドカーを書き込む（割り込み）。
  //   3. 削除を再開させる。
  // 期待: 削除処理は割り込みで書かれた新しい紐付けを消さず、残っていること。
  // `let reachedUnlink!: ...` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('preserves a binding published during ordinary clearing', async () => {
    await writeWorktreeSession(filePath, sample);
    let reachedUnlink!: () => void;
    let allowUnlink!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reachedUnlink = resolve;
    });
    const continueRemoval = new Promise<void>((resolve) => {
      allowUnlink = resolve;
    });
    unlinkGate.active = {
      filePath,
      reached: reachedUnlink,
      release: continueRemoval,
    };
    try {
      const clearing = clearWorktreeSession(filePath);
      await waiting;
      await writeWorktreeSession(filePath, {
        ...sample,
        worktreeRemoved: {
          archiveKey: 'session.race.1.worktree-snapshot.tar.gz',
        },
      });
      allowUnlink();

      await clearing;
      await expect(readWorktreeSession(filePath)).resolves.toMatchObject({
        worktreeRemoved: {
          archiveKey: 'session.race.1.worktree-snapshot.tar.gz',
        },
      });
    } finally {
      allowUnlink();
      unlinkGate.active = undefined;
    }
  });
});

// 【補足】clearWorktreeSessionDurable: 削除を永続化（ディレクトリの fsync 等）まで行う版。
// 何度呼んでも安全（冪等: idempotent）であること、worktreeRemoved 付きは拒否すること、
// 途中で失敗しても元の状態（リンク数 1、一時ディレクトリ無し）に戻ることを確認する。
describe('clearWorktreeSessionDurable', () => {
  it('deletes the sidecar idempotently', async () => {
    await createWorktreeSession(filePath, sample);
    await clearWorktreeSessionDurable(filePath);
    await expect(clearWorktreeSessionDurable(filePath)).resolves.not.toThrow();
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('is idempotent when the parent directory is absent', async () => {
    await expect(clearWorktreeSessionDurable(filePath)).resolves.not.toThrow();
  });

  it('preserves a retained-removal binding instead of clearing it durably', async () => {
    await createWorktreeSession(filePath, {
      ...sample,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });

    await expect(clearWorktreeSessionDurable(filePath)).rejects.toBeInstanceOf(
      WorktreeRestoreRefusedError,
    );
    await expect(readWorktreeSession(filePath)).resolves.toMatchObject({
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });
  });

  // 【補足】削除処理はサイドカーを `<filePath>.clear-*` という一時ディレクトリへ rename で退避し、
  // 中身を検査してから消す（worktreeRemoved 付きなら link() で元の場所へ戻す）。そこで `.clear-` を
  // 含むパスの open だけに一時的な EIO エラーを注入し、
  // 失敗後にサイドカーのリンク数（nlink）が 1 に戻り、一時ディレクトリが残っていないこと、
  // サイドカーが valid のまま読めることを確認する（リンク数 2 のまま残ると、以後ハードリンク
  // 検査で invalid 扱いになってしまうため）。
  it('restores nlink === 1 and removes the staging directory after a transient read failure', async () => {
    await createWorktreeSession(filePath, sample);
    const realOpen = fs.open.bind(fs);
    let injected = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (!injected && String(args[0]).includes('.clear-')) {
        injected = true;
        throw Object.assign(new Error('injected transient EIO'), {
          code: 'EIO',
        });
      }
      return realOpen(...args);
    });
    try {
      await expect(clearWorktreeSessionDurable(filePath)).rejects.toThrow(
        'injected transient EIO',
      );
      expect(injected).toBe(true);
    } finally {
      openSpy.mockRestore();
    }

    const stat = await fs.lstat(filePath);
    expect(stat.nlink).toBe(1);
    await expect(readWorktreeSessionStrict(filePath)).resolves.toMatchObject({
      state: 'valid',
      session: sample,
    });
    const siblings = await fs.readdir(path.dirname(filePath));
    expect(siblings.some((entry) => entry.includes('.clear-'))).toBe(false);
  });
});

// 【補足】セッションの生存判定（liveness）のテスト群。各セッションのプロセスは起動時に
// runtime.json（pid、プロセス開始トークン proc_start、PID 名前空間 pid_ns、ホスト名など）を書く。
// 判定関数はそれを探して pid が今も同じプロセスかを調べ、次のいずれかを返す:
//   - 'active'   : 生きていると確認できた
//   - 'inactive' : 死んでいると確認できた（worktree を引き継いでよい）
//   - 'unknown'  : 判断できない（安全側＝生きている扱い。isSessionRuntimeActive は true を返す）
//   - 'missing'  : inspectSessionRuntimeLiveness のみ。記録自体が見つからない
// 誤って 'inactive' と判定すると、生きている他セッションの worktree を奪ったり削除したりしてしまう。
// Storage.setRuntimeBaseDir() はランタイム記録の置き場（クラスの static 状態）を差し替える。
// テスト間で漏れないよう前後で null（既定）に戻している。
describe('isSessionRuntimeActive', () => {
  beforeEach(() => {
    Storage.setRuntimeBaseDir(null);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
  });

  // 【補足】複数の候補ルート（リポジトリと worktree）に記録がある場合、先に見つかった「死んだ」記録
  // （pid 2147483647 は実在しない最大値の pid）で判定を打ち切らず、後の「生きている」記録
  // （このテストプロセス自身の pid）が優先されること。
  it('lets active runtime status win over a dead status found in an earlier root', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const worktreePath = path.join(repoRoot, '.qwen', 'worktrees', 'feature');
    await fs.mkdir(worktreePath, { recursive: true });

    Storage.setRuntimeBaseDir(path.join(tmpDir, 'runtime'));
    await writeRuntimeStatus(
      new Storage(repoRoot).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid: 2147483647,
      },
    );
    await writeRuntimeStatus(
      new Storage(worktreePath).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: worktreePath,
        pid: process.pid,
      },
    );

    await expect(
      isSessionRuntimeActive('owner-session', [repoRoot, worktreePath]),
    ).resolves.toBe(true);
  });

  // 【補足】記録が無いだけなら 'unknown'（isSessionRuntimeActive は安全側で true）、
  // 記録があり pid が死んでいると確認できたら 'inactive'。「証拠が無い」と「死亡確認」を区別する。
  it('distinguishes missing evidence from confirmed inactivity', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    await fs.mkdir(repoRoot, { recursive: true });
    Storage.setRuntimeBaseDir(path.join(tmpDir, 'runtime'));

    await expect(
      getSessionRuntimeLiveness('owner-session', repoRoot),
    ).resolves.toBe('unknown');
    await expect(
      isSessionRuntimeActive('owner-session', repoRoot),
    ).resolves.toBe(true);

    await writeRuntimeStatus(
      new Storage(repoRoot).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid: 2147483647,
      },
    );
    await expect(
      getSessionRuntimeLiveness('owner-session', repoRoot),
    ).resolves.toBe('inactive');
  });

  // 【補足】inspectSessionRuntimeLiveness は「記録が全く無い」なら 'missing' を返すが、
  // 検証できない記録（別ホスト名の記録、壊れた JSON、未知の schema_version、別セッション ID）が
  // 1 つでもあれば 'missing' に潰さず 'unknown' を返す。死亡が確認できた記録だけが 'inactive'。
  // A1/A2 は記録が置かれうる別の場所（同じベース内の他プロジェクト、ルートから導かれる候補ベース）
  // まで探索していることの確認。
  it('distinguishes missing evidence from unverifiable records across project dirs and candidate bases', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const worktreeRoot = path.join(tmpDir, 'worktree');
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.mkdir(worktreeRoot, { recursive: true });
    const runtimeBase = path.join(repoRoot, '.qwen-runtime');
    Storage.setRuntimeBaseDir(runtimeBase);

    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot]),
    ).resolves.toBe('missing');
    await expect(
      getSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot]),
    ).resolves.toBe('unknown');

    const foreignRecord = (workDir: string) =>
      JSON.stringify({
        schema_version: 1,
        pid: process.pid,
        proc_start: null,
        pid_ns: null,
        session_id: 'owner-session',
        work_dir: workDir,
        hostname: 'unverifiable-owner.invalid',
        started_at: Date.now() / 1000,
        qwen_version: null,
      });

    // A1: unverifiable record under another project directory in the same base.
    // A1: 同じランタイムベース内の、別のプロジェクトディレクトリにある検証不能な記録。
    const otherProjectRecord = path.join(
      runtimeBase,
      'projects',
      'subdir-project-hash',
      'chats',
      'owner-session.runtime.json',
    );
    await fs.mkdir(path.dirname(otherProjectRecord), { recursive: true });
    await fs.writeFile(otherProjectRecord, foreignRecord(worktreeRoot));
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot]),
    ).resolves.toBe('unknown');
    await fs.rm(otherProjectRecord);

    // A2: unverifiable record under a candidate runtime base derived from roots.
    // A2: 候補ルートから導出したランタイムベースの下にある検証不能な記録。
    const candidateBaseRecord = path.join(
      worktreeRoot,
      '.qwen-runtime',
      'projects',
      'candidate-project-hash',
      'chats',
      'owner-session.runtime.json',
    );
    await fs.mkdir(path.dirname(candidateBaseRecord), { recursive: true });
    await fs.writeFile(candidateBaseRecord, foreignRecord(worktreeRoot));
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot]),
    ).resolves.toBe('unknown');
    await fs.rm(candidateBaseRecord);

    // Corrupt JSON, unknown schema_version, and mismatched session_id must
    // fail closed as 'unknown' rather than collapsing into 'missing'.
    // 壊れた JSON、未知の schema_version、session_id の不一致は、'missing' に潰さず
    // 'unknown' としてフェイルクローズ（安全側に倒す）しなければならない。
    const hashedPath = new Storage(repoRoot).getRuntimeStatusPath(
      'owner-session',
    );
    await fs.mkdir(path.dirname(hashedPath), { recursive: true });
    await fs.writeFile(hashedPath, '{corrupt json');
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot], {
        scanProjectRoots: false,
      }),
    ).resolves.toBe('unknown');

    await fs.writeFile(
      hashedPath,
      JSON.stringify({
        schema_version: 99,
        pid: process.pid,
        session_id: 'owner-session',
        work_dir: repoRoot,
        hostname: os.hostname(),
        started_at: Date.now() / 1000,
      }),
    );
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot], {
        scanProjectRoots: false,
      }),
    ).resolves.toBe('unknown');

    await fs.writeFile(
      hashedPath,
      JSON.stringify({
        schema_version: 1,
        pid: process.pid,
        proc_start: null,
        pid_ns: null,
        session_id: 'different-session',
        work_dir: repoRoot,
        hostname: os.hostname(),
        started_at: Date.now() / 1000,
        qwen_version: null,
      }),
    );
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot], {
        scanProjectRoots: false,
      }),
    ).resolves.toBe('unknown');
    await fs.rm(hashedPath);

    // Confirmed dead record returns inactive, not missing.
    // 死亡が確認できた記録は 'missing' ではなく 'inactive' を返す。
    await writeRuntimeStatus(hashedPath, {
      sessionId: 'owner-session',
      workDir: repoRoot,
      pid: 2147483647,
    });
    await expect(
      inspectSessionRuntimeLiveness('owner-session', [repoRoot, worktreeRoot], {
        scanProjectRoots: false,
      }),
    ).resolves.toBe('inactive');
  });

  // 【補足】ランタイムベースをシンボリックリンク経由のパス（link-repo/...）で固定した状態
  // （Storage.runWithResolvedRuntimeBaseDir のスコープ内）でも、実体パス側にある記録を正しく
  // 見つけて 'active' と判定できること、記録を消せば 'missing' になることを確認する。
  it('finds active owners across symlinked repo roots inside a pinned runtime storage scope', async () => {
    const realRepo = path.join(tmpDir, 'real-repo');
    const linkRepo = path.join(tmpDir, 'link-repo');
    const worktreeRoot = path.join(realRepo, '.qwen', 'worktrees', 'wt-linked');
    await fs.mkdir(worktreeRoot, { recursive: true });
    await fs.symlink(realRepo, linkRepo);

    const pinnedBaseThroughLink = path.join(linkRepo, '.qwen-rel-rt');
    const worktreeLocalBase = path.join(worktreeRoot, '.qwen-rel-rt');
    const statusPath = new Storage(
      worktreeRoot,
      worktreeLocalBase,
    ).getRuntimeStatusPath('owner-session');
    await writeRuntimeStatus(statusPath, {
      sessionId: 'owner-session',
      workDir: worktreeRoot,
      pid: process.pid,
    });

    const liveState = await Storage.runWithResolvedRuntimeBaseDir(
      pinnedBaseThroughLink,
      () =>
        inspectSessionRuntimeLiveness(
          'owner-session',
          [realRepo, worktreeRoot],
          { scanProjectRoots: false },
        ),
    );
    expect(liveState).toBe('active');

    await fs.rm(statusPath);
    const missingState = await Storage.runWithResolvedRuntimeBaseDir(
      pinnedBaseThroughLink,
      () =>
        inspectSessionRuntimeLiveness(
          'owner-session',
          [realRepo, worktreeRoot],
          { scanProjectRoots: false },
        ),
    );
    expect(missingState).toBe('missing');
  });

  // 【補足】process.kill(pid, 0) はシグナルを送らずにプロセスの存在だけを確かめる慣用句。
  // EPERM（権限不足）は「プロセスは存在するが他ユーザーのもの」を意味するので、生きている扱い。
  it('treats EPERM from the local pid probe as active', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    await fs.mkdir(repoRoot, { recursive: true });
    Storage.setRuntimeBaseDir(path.join(tmpDir, 'runtime'));
    await writeRuntimeStatus(
      new Storage(repoRoot).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid: process.pid,
      },
    );
    const error = Object.assign(new Error('operation not permitted'), {
      code: 'EPERM',
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw error;
    });

    try {
      await expect(
        getSessionRuntimeLiveness('owner-session', repoRoot),
      ).resolves.toBe('active');
    } finally {
      killSpy.mockRestore();
    }
  });

  /**
   * Run the runtime-status pid probe against a fake `/proc/<pid>/stat`.
   *
   * A zombie cannot be produced for real inside a Node test process: libuv
   * reaps its own children on SIGCHLD, so a spawned child that exits without
   * being waited on goes `R` and then disappears (ENOENT) within
   * milliseconds instead of parking in `Z`. `Z` is only observable through
   * the `/proc` line the probe reads, so that line is served from a fake —
   * the same technique as `withFakeProc` in `process-liveness.test.ts`. The
   * platform is forced to Linux so the parser is exercised on every CI
   * runner rather than only the Linux one.
   *
   * `state` is field 3 of `/proc/<pid>/stat`; `killImpl`, when given,
   * replaces `process.kill` so the errno branches are reachable.
   *
   * 日本語
   * ランタイム記録の pid 検査を、偽の `/proc/<pid>/stat` に対して実行する。
   *
   * Node のテストプロセス内では本物のゾンビプロセスを作れない: libuv は SIGCHLD を受けて自分の
   * 子プロセスを回収（reap）するため、wait されずに終了した子プロセスは `Z` に留まらず、`R` の後
   * 数ミリ秒で消える（ENOENT）。`Z` は検査処理が読む `/proc` の行を通してしか観測できないので、
   * その行を偽物から返す ── `process-liveness.test.ts` の `withFakeProc` と同じ手法。
   * プラットフォームを Linux に固定し、Linux の CI ランナーだけでなく全ランナーでパーサーが動くようにする。
   *
   * `state` は `/proc/<pid>/stat` の 3 番目のフィールド。`killImpl` を渡すと `process.kill` を
   * 置き換え、errno ごとの分岐に到達できるようにする。
   *
   * 【補足】その他の引数: procStart は記録に書く開始トークン（`<boot_id>:<開始tick>` 形式。偽の
   * boot_id は 'deadbeef'、偽の開始 tick は 1000）、tokenUnreadable=true で stat の読み取りを EACCES に
   * する、recordPidNs は記録に書く PID 名前空間、localNsIno は読み手側の PID 名前空間（null で取得失敗）。
   * vi.resetModules() + vi.doMock() で `node:fs` を差し替えた「新しいモジュールグラフ」を作り、
   * そこから動的 import したサービスを返す。戻り値の liveness()/isActive() で判定結果を得る。
   */
  async function probeWithFakeProc(
    pid: number,
    state: string,
    killImpl?: () => never,
    procStart: string | null = null,
    tokenUnreadable = false,
    recordPidNs: number | null | undefined = undefined,
    localNsIno: number | null = 100,
  ) {
    const repoRoot = path.join(tmpDir, `repo-${state}-${pid}`);
    await fs.mkdir(repoRoot, { recursive: true });

    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      const statPath = `/proc/${pid}/stat`;
      const bootIdPath = '/proc/sys/kernel/random/boot_id';
      // Fields 4..22, so the state token sits at field 3 right after the
      // parenthesised `comm`. The parser anchors on the last ')'.
      // フィールド 4〜22。状態トークンは括弧付きの `comm`（コマンド名）の直後の 3 番目に来る。
      // パーサーは最後の ')' を基準に位置を決める。
      // 【補足】fields 配列の最後の '1000' が 22 番目のフィールド（starttime: プロセス開始 tick）で、
      // 記録の proc_start（`<boot_id>:<tick>`）の tick 部分と比較される。
      // prettier-ignore
      const fields = [
        '1', '2', '3', '4', '-1', '4194304', '100', '0', '200',
        '0', '10', '20', '30', '40', '20', '0', '1', '0', '1000',
      ];
      const statLine = `4242 (node) ${state} ${fields.join(' ')} 1000 2000 3000\n`;
      const readFileSync = ((p: unknown, ...rest: unknown[]) => {
        if (tokenUnreadable && String(p) === statPath) {
          throw Object.assign(new Error('permission denied'), {
            code: 'EACCES',
          });
        }
        if (String(p) === statPath) return statLine;
        if (String(p) === bootIdPath) return 'deadbeef\n';
        return (
          actual.readFileSync as (a: unknown, ...r: unknown[]) => unknown
        )(p, ...rest);
      }) as typeof actual.readFileSync;
      // readPidNamespaceId stats /proc/self/ns/pid; pin the local namespace so
      // the cross-namespace guard is deterministic on every CI platform.
      // readPidNamespaceId は /proc/self/ns/pid を stat する。読み手側の名前空間を固定し、
      // 名前空間をまたぐ場合のガードがどの CI プラットフォームでも決定的に動くようにする。
      const statSync = ((p: unknown, ...rest: unknown[]) => {
        if (String(p) === '/proc/self/ns/pid') {
          if (localNsIno === null) {
            throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
          }
          return { ino: localNsIno };
        }
        return (actual.statSync as (a: unknown, ...r: unknown[]) => unknown)(
          p,
          ...rest,
        );
      }) as typeof actual.statSync;
      return { ...actual, readFileSync, statSync };
    });
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    if (killImpl) {
      vi.spyOn(process, 'kill').mockImplementation(killImpl);
    }
    onTestFinished(() => {
      vi.doUnmock('node:fs');
      vi.resetModules();
      vi.restoreAllMocks();
    });

    // The service must come from the same fresh module graph as the mocked
    // `node:fs`, and so must `Storage`: its runtime base dir is per-class
    // static state that the statically imported copy does not share.
    // サービスはモックした `node:fs` と同じ新しいモジュールグラフから取得しなければならず、
    // `Storage` も同様: そのランタイムベースディレクトリはクラスごとの static 状態であり、
    // ファイル冒頭で静的 import したコピーとは共有されない。
    // 【補足】vi.resetModules() 後の動的 import はモジュールを再評価するので、Java で言えば
    // 別のクラスローダーで読み込んだ同名クラスのように static 状態が別物になる。
    const { Storage: ScopedStorage } = await import('../config/storage.js');
    const service = await import('./worktreeSessionService.js');
    ScopedStorage.setRuntimeBaseDir(path.join(tmpDir, 'runtime'));
    onTestFinished(() => ScopedStorage.setRuntimeBaseDir(null));

    // The writer needs the same module graph for the same reason: the
    // statically imported copy stats the real `/proc/self/ns/pid`, so on a
    // Linux runner it would record the runner's own namespace while the mocked
    // reader sees `localNsIno`, making every record look foreign.
    // 書き込み側も同じ理由で同じモジュールグラフが必要: 静的 import したコピーは本物の
    // `/proc/self/ns/pid` を stat するため、Linux ランナーではランナー自身の名前空間を記録してしまい、
    // モックされた読み手は `localNsIno` を見るので、すべての記録が他所のものに見えてしまう。
    const { writeRuntimeStatus: writeScopedRuntimeStatus } = await import(
      '../utils/runtimeStatus.js'
    );

    await writeScopedRuntimeStatus(
      new ScopedStorage(repoRoot).getRuntimeStatusPath('owner-session'),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid,
        procStart,
        pidNs: recordPidNs,
      },
    );

    return {
      liveness: () =>
        service.getSessionRuntimeLiveness('owner-session', repoRoot),
      isActive: () => service.isSessionRuntimeActive('owner-session', repoRoot),
    };
  }

  it('reports a defunct (zombie) pid as inactive instead of active', async () => {
    // `process.kill(pid, 0)` succeeds for a zombie — the pid still occupies a
    // process-table slot — so the recorded pid has to be a live one for the
    // probe to reach the state check at all. This is the shape reported in
    // #14288: a 48-day-old `[node] <defunct>` child under a still-live parent
    // read back as a live session.
    // ゾンビに対しても `process.kill(pid, 0)` は成功する ── pid はまだプロセステーブルの枠を
    // 占有しているため。よって検査が状態チェックにまで到達するには、記録された pid が生きた
    // ものである必要がある（ここではテストプロセス自身の pid）。これは #14288 で報告された形:
    // 生きている親の下に残った 48 日前の `[node] <defunct>` 子プロセスが、生存セッションと読まれていた。
    const probe = await probeWithFakeProc(process.pid, 'Z');

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  it('still reports a running pid as active', async () => {
    // Guards the harness itself: the same fake `/proc`, one field different.
    // テスト用の仕掛け自体の検証: 同じ偽の `/proc` で、状態フィールドだけ 'S'（スリープ中＝生存）に変える。
    const probe = await probeWithFakeProc(process.pid, 'S');

    await expect(probe.liveness()).resolves.toBe('active');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  it('reports a recycled pid as inactive when proc_start differs', async () => {
    // Same boot prefix, different start ticks: a same-boot PID reuse. Using a
    // different boot here would let a ticks-only comparison pass too, so the
    // boot-id segment of the token must be pinned by a separate case below.
    // 起動 ID の部分は同じで、開始 tick だけ違う: 同一起動中の PID 再利用。ここで別の起動 ID を
    // 使うと tick だけを比べる実装でも通ってしまうので、トークンの起動 ID 部分は下の別ケースで固定する。
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:9999',
    );

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  // 【補足】OS 再起動をまたいだ記録: 開始 tick（1000）は一致しても起動 ID が違えば別プロセス。
  it('reports a cross-boot pid as inactive when the boot prefix differs', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'previous-boot:1000',
    );

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  it('still reports a running pid active when proc_start matches', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:1000',
    );

    await expect(probe.liveness()).resolves.toBe('active');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  it('treats a record from a different PID namespace as unknown, not dead', async () => {
    // The recorded token would match if compared, but the record was written
    // in namespace 200 while the reader lives in 100: its PID names a different
    // process here, so the guard must short-circuit to the safe 'unknown'
    // (active) instead of judging the foreign session dead (#16128 review).
    // 記録のトークンは比較すれば一致するが、記録は名前空間 200 で書かれ、読み手は 100 にいる:
    // その PID はここでは別のプロセスを指すので、ガードは安全側の 'unknown'（生存扱い）で即座に
    // 打ち切らねばならず、他所のセッションを死んだと判定してはいけない（#16128 のレビュー）。
    // 【補足】PID 名前空間はコンテナ（Docker 等）ごとに PID 番号を独立させる Linux の仕組み。
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:1000',
      false,
      200,
      100,
    );

    await expect(probe.liveness()).resolves.toBe('unknown');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  // 【補足】記録に名前空間があるのに、読み手側の名前空間が読めない（localNsIno=null）場合も
  // 同じ名前空間か確かめられないので 'unknown'。
  it('treats a namespaced record as unknown when the local namespace is unreadable', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:1000',
      false,
      200,
      null,
    );

    await expect(probe.liveness()).resolves.toBe('unknown');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  // 【補足】名前空間ガードが効きすぎていないことの確認: 同じ名前空間（100 と 100）で開始 tick が
  // 違えば、従来どおり PID 再利用として 'inactive'。
  it('still judges a same-namespace recycled pid as inactive', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:9999',
      false,
      100,
      100,
    );

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  // 【補足】pid_ns フィールドが無い古い形式の記録（recordPidNs=null）でも、proc_start の比較で判定できること。
  it('falls back to proc_start for a legacy record without pid_ns', async () => {
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:9999',
      false,
      null,
      100,
    );

    await expect(probe.liveness()).resolves.toBe('inactive');
    await expect(probe.isActive()).resolves.toBe(false);
  });

  it('degrades to plain liveness when the identity token is unreadable', async () => {
    // A record written with a real token can be read back where `/proc` is no
    // longer readable (hidepid=2, EIO). Only a readable mismatch proves reuse,
    // so this must stay active instead of declaring a live session dead.
    // 本物のトークン付きで書かれた記録が、`/proc` を読めなくなった環境（hidepid=2、EIO）で
    // 読み戻されることがある。PID 再利用を証明できるのは「読めた上での不一致」だけなので、
    // 生きているセッションを死んだと宣言せず active のままでなければならない。
    const probe = await probeWithFakeProc(
      process.pid,
      'S',
      undefined,
      'deadbeef:1000',
      true,
    );

    await expect(probe.liveness()).resolves.toBe('active');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  it('reports a defunct pid owned by another user as inactive', async () => {
    // The kernel permission-checks signal 0 regardless of the target's state,
    // so a cross-user zombie reaches the EPERM branch too.
    // カーネルは対象の状態にかかわらずシグナル 0 の権限チェックを行うので、他ユーザーのゾンビも
    // EPERM の分岐に到達する。【補足】EPERM でも状態が Z なら 'inactive' と判定されること。
    const probe = await probeWithFakeProc(2147483647, 'Z', () => {
      throw Object.assign(new Error('operation not permitted'), {
        code: 'EPERM',
      });
    });

    await expect(probe.liveness()).resolves.toBe('inactive');
  });

  it('keeps an unexpected errno unknown rather than reporting the session dead', async () => {
    // `unknown` must not collapse into `dead`. That is the direction which
    // declares a live session inactive, so the tri-state answer has to
    // survive the zombie check.
    // `unknown` を `dead` に潰してはいけない。それは生きているセッションを inactive と宣言する方向の
    // 誤りなので、3 値の答え（active/inactive/unknown）はゾンビ判定を経ても保たれなければならない。
    const probe = await probeWithFakeProc(2147483647, 'S', () => {
      throw Object.assign(new Error('input/output error'), { code: 'EIO' });
    });

    await expect(probe.liveness()).resolves.toBe('unknown');
    await expect(probe.isActive()).resolves.toBe(true);
  });

  // 【補足】リポジトリの中（repo/src/projects/...）に置かれた「死んだ」ランタイム記録は、
  // リポジトリの内容として誰でも仕込めるため、非生存の証拠として信用しない（結果は生存扱いの true）。
  // 本物のランタイムベースは外部（external-runtime）に設定されている。
  it('does not trust repo-contained dead runtime status as proof of inactivity', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const fakeRuntimeBase = path.join(repoRoot, 'src');
    await fs.mkdir(fakeRuntimeBase, { recursive: true });
    Storage.setRuntimeBaseDir(path.join(tmpDir, 'external-runtime'));
    await writeRuntimeStatus(
      path.join(
        fakeRuntimeBase,
        'projects',
        'fake-project',
        'chats',
        'owner-session.runtime.json',
      ),
      {
        sessionId: 'owner-session',
        workDir: repoRoot,
        pid: 2147483647,
      },
    );

    await expect(
      isSessionRuntimeActive('owner-session', repoRoot),
    ).resolves.toBe(true);
  });
});

// 【補足】restoreWorktreeContext: `--resume` でセッションを再開する際に、サイドカーを読んで
// worktree の文脈を復元する。戻り値は { session, contextMessage }（contextMessage はモデルに
// 「今は worktree X の中にいる」と伝える文）。復元してよいのは、サイドカーが正常で、worktree パスが
// `<originalCwd>/.qwen/worktrees/<slug>` の構造を満たし、worktree 内のマーカー `.qwen-session` が
// このセッションを所有者として示す場合。壊れた記録は削除するが、競合中など判断できない記録は残す。
describe('restoreWorktreeContext', () => {
  /** `sample` relocated under `<tmpDir>/<cwdName>/.qwen/worktrees/`, with its worktree dir created. （`sample` を `<tmpDir>/<cwdName>/.qwen/worktrees/` 配下に移し、worktree ディレクトリも作成したもの。） */
  async function liveSession(
    cwdName: string,
    extra: Partial<WorktreeSession> = {},
  ): Promise<WorktreeSession> {
    const originalCwd = path.join(tmpDir, cwdName);
    const worktreePath = path.join(
      originalCwd,
      '.qwen',
      'worktrees',
      'my-feature',
    );
    await fs.mkdir(worktreePath, { recursive: true });
    return { ...sample, originalCwd, worktreePath, ...extra };
  }

  // 【補足】第 2 引数の警告コールバックに渡された値を配列に集めつつ復元を実行するヘルパー。
  async function restoreWithWarnings() {
    const warnings: unknown[] = [];
    const result = await restoreWorktreeContext(filePath, (e) =>
      warnings.push(e),
    );
    return { result, warnings };
  }

  it('returns nulls when no sidecar exists', async () => {
    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
  });

  it('returns context message + session when worktree dir is alive', async () => {
    // Build a sidecar where worktreePath sits under the structural
    // invariant `<originalCwd>/.qwen/worktrees/<slug>` enforced by
    // restoreWorktreeContext (Phase C review #3256839787).
    // worktreePath が restoreWorktreeContext の強制する構造上の不変条件
    // `<originalCwd>/.qwen/worktrees/<slug>` の下にあるサイドカーを作る（Phase C レビュー #3256839787）。
    // 【補足】第 3 引数 'session-owner' は再開しようとしているセッション ID で、worktree 内の
    // `.qwen-session` マーカーの内容と一致した場合だけ所有者として復元が許される。
    const live = await liveSession('repo');
    await writeWorktreeSession(filePath, live);
    await fs.writeFile(
      path.join(live.worktreePath, '.qwen-session'),
      'session-owner',
      'utf8',
    );
    const result = await restoreWorktreeContext(
      filePath,
      undefined,
      'session-owner',
    );

    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain(`"${live.slug}"`);
    expect(result.contextMessage).toContain(live.worktreePath);
    expect(result.contextMessage).toContain(live.worktreeBranch);
    // Sidecar should remain on disk so subsequent reads still see it.
    // 後続の読み取りでも見えるよう、サイドカーはディスクに残っているべき。
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  // 【補足】worktreeBranch が空文字＝ブランチ無し（detached HEAD）の worktree では、
  // 文脈メッセージに '(branch: ...)' ではなく '(detached HEAD)' と書かれること。
  it('names detached HEAD in the context message when the branch is empty', async () => {
    const live = await liveSession('repo-detached', { worktreeBranch: '' });
    await writeWorktreeSession(filePath, live);
    await fs.writeFile(
      path.join(live.worktreePath, '.qwen-session'),
      'session-owner',
      'utf8',
    );
    const result = await restoreWorktreeContext(
      filePath,
      undefined,
      'session-owner',
    );

    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain('(detached HEAD)');
    expect(result.contextMessage).not.toContain('(branch:');
  });

  it('restores a sidecar caught in the link-then-unlink publish window', async () => {
    // createWorktreeSession publishes by hard-linking the staged inode onto
    // the sidecar path and only then unlinking the staged name, so a crash
    // (or a concurrent reader) can observe nlink === 2. That state carries
    // complete, fsync'd content — it must restore, not be deleted as stale.
    // createWorktreeSession は、準備した inode をサイドカーのパスへハードリンクし、その後で
    // 準備用の名前を unlink する、という手順で公開する。そのためクラッシュ時（または並行する読み手）は
    // nlink === 2 を観測しうる。その状態でも中身は完全で fsync 済み ── 古いものとして削除せず復元すること。
    // 【補足】`${filePath}.inflight` へのハードリンクを手で作り、この「公開途中」の状態を再現している。
    const liveCwd = path.join(tmpDir, 'repo-inflight');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'inflight');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'inflight',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await createWorktreeSession(filePath, live);
    await fs.writeFile(
      path.join(live.worktreePath, '.qwen-session'),
      'session-owner',
      'utf8',
    );
    const inflight = `${filePath}.inflight`;
    await fs.link(filePath, inflight);
    try {
      const result = await restoreWorktreeContext(
        filePath,
        undefined,
        'session-owner',
      );

      expect(result.session).toEqual(live);
      expect(await readWorktreeSession(filePath)).toEqual(live);
    } finally {
      await fs.unlink(inflight);
    }
  });

  it('preserves a sidecar whose identity keeps changing across reads', async () => {
    // A concurrent atomic rewrite makes every read observe an identity swap.
    // That is not corruption: the sidecar on disk holds a complete document,
    // so restore must refuse inconclusively and leave it for the next resume
    // instead of deleting it as stale.
    // 並行するアトミックな書き換えにより、毎回の読み取りが同一性の入れ替わりを観測する状況。
    // これは破損ではない: ディスク上のサイドカーは完全な文書を持っているので、復元は「判断不能」
    // として拒否し（WorktreeSessionReadInconclusiveError を警告として通知）、古いものとして削除せず
    // 次回の再開のために残さなければならない。
    // 【補足】stat() が毎回違う inode 番号を返すようにモックして、この状況を作っている。
    const liveCwd = path.join(tmpDir, 'repo-unstable');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'unstable');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'unstable',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);

    const probe = await fs.open(filePath, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    const originalStat = prototype.stat;
    await probe.close();
    const statSpy = vi
      .spyOn(prototype, 'stat')
      .mockImplementation(async function (this: typeof probe) {
        const stats = await originalStat.call(this);
        return Object.assign(stats, { ino: stats.ino === 1 ? 2 : 1 });
      });

    const onWarn = vi.fn();
    let result: Awaited<ReturnType<typeof restoreWorktreeContext>>;
    try {
      result = await restoreWorktreeContext(filePath, onWarn);
    } finally {
      statSpy.mockRestore();
    }

    expect(result!).toEqual({ contextMessage: null, session: null });
    expect(onWarn).toHaveBeenCalledWith(
      expect.any(WorktreeSessionReadInconclusiveError),
    );
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  it('restores when the marker sits at nlink 2 in the publish window', async () => {
    // createWorktreeSessionMarkerExclusive publishes by linking the staged
    // sibling onto the marker path and only then unlinking the sibling, so
    // a crash leaves the marker at nlink 2 with complete, fsync'd content
    // naming the owner. The strict reader reports that residue as invalid;
    // the resume path must read it leniently or the legitimate owner loses
    // its worktree binding on every --resume.
    // createWorktreeSessionMarkerExclusive は、準備した兄弟ファイルをマーカーのパスへリンクし、
    // その後で兄弟ファイルを unlink する手順で公開する。そのためクラッシュするとマーカーは nlink 2 の
    // まま残るが、中身は完全で fsync 済みで所有者を示している。厳格な読み手はこの残骸を invalid と
    // 報告するが、再開経路はそれを寛容に読まなければならない。さもないと正当な所有者が --resume の
    // たびに worktree との紐付けを失う。
    const liveCwd = path.join(tmpDir, 'repo-residue');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'residue');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'residue',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);
    const markerPath = path.join(live.worktreePath, '.qwen-session');
    const stagedPath = `${markerPath}.deadbeef.tmp`;
    await fs.writeFile(stagedPath, 'session-owner', 'utf8');
    await fs.link(stagedPath, markerPath);

    const onWarn = vi.fn();
    const result = await restoreWorktreeContext(
      filePath,
      onWarn,
      'session-owner',
    );

    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain(live.worktreePath);
    expect(onWarn).not.toHaveBeenCalled();
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  // 【補足】マーカーが別セッション（new-owner）を所有者として示している場合: 'old-owner' での
  // 再開は拒否するが、サイドカーは消さずに残す（worktree は他セッションに引き継がれている可能性がある）。
  it('rejects and preserves a sidecar when the marker has another owner', async () => {
    const liveCwd = path.join(tmpDir, 'repo');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'reowned');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'reowned',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);
    await fs.writeFile(
      path.join(live.worktreePath, '.qwen-session'),
      'new-owner',
      'utf8',
    );

    const onWarn = vi.fn();
    const result = await restoreWorktreeContext(filePath, onWarn, 'old-owner');

    expect(result).toEqual({ contextMessage: null, session: null });
    expect(await readWorktreeSession(filePath)).toEqual(live);
    // A present marker naming another session must refuse — and through
    // the typed error, so entry points surface the lost binding as a
    // user-visible warning instead of a debug log line.
    // 他セッションを示すマーカーが存在する場合は拒否しなければならない ── しかも型付きのエラー
    // （WorktreeRestoreRefusedError）を通じて。そうすることで各エントリーポイントは、失われた紐付けを
    // デバッグログの 1 行ではなく、ユーザーに見える警告として表示できる。
    expect(onWarn).toHaveBeenCalledWith(
      expect.any(WorktreeRestoreRefusedError),
    );
  });

  it('heals a missing marker and restores the binding', async () => {
    // A missing marker is a tolerated state (pre-guard worktree,
    // `git clean -xdf`, a failed publish), and exit_worktree's removal
    // guard treats it as "owner unknown — allow". Refusing the restore
    // would lock the legitimate owner out of its own worktree while the
    // sidecar keeps advertising the binding; instead the sidecar has
    // already passed the containment check, so the marker is re-created
    // for the resuming session and the restore proceeds.
    // マーカーが無いのは許容される状態であり（ガード導入前の worktree、`git clean -xdf`、公開の失敗）、
    // exit_worktree の削除ガードもこれを「所有者不明 ── 許可」として扱う。ここで復元を拒否すると、
    // サイドカーは紐付けを示し続けているのに、正当な所有者が自分の worktree から締め出されてしまう。
    // 代わりに、サイドカーは既に包含チェック（パスが管理下にあるか）を通過しているので、再開する
    // セッションのためにマーカーを作り直して復元を進める。
    const liveCwd = path.join(tmpDir, 'repo-missing');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'missing');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'missing',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);

    const onWarn = vi.fn();
    const result = await restoreWorktreeContext(
      filePath,
      onWarn,
      'session-owner',
    );

    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain(`"${live.slug}"`);
    expect(result.contextMessage).toContain(live.worktreePath);
    expect(onWarn).not.toHaveBeenCalled();
    // The healed marker re-binds the worktree to the resuming session.
    // 作り直したマーカーにより、worktree は再開したセッションに再び紐付けられる。
    expect(await readWorktreeSessionMarker(liveWorktree)).toBe('session-owner');
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  // 【補足】マーカーのパスにファイルではなくディレクトリがある（読めない不正なマーカー）場合は、
  // 「無い」とは違って作り直しもせず、復元を拒否してサイドカーは残す。
  it('rejects and preserves a sidecar when the marker is invalid', async () => {
    const liveCwd = path.join(tmpDir, 'repo-invalid');
    const liveWorktree = path.join(liveCwd, '.qwen', 'worktrees', 'invalid');
    await fs.mkdir(liveWorktree, { recursive: true });
    const live: WorktreeSession = {
      ...sample,
      slug: 'invalid',
      originalCwd: liveCwd,
      worktreePath: liveWorktree,
    };
    await writeWorktreeSession(filePath, live);
    await fs.mkdir(path.join(live.worktreePath, '.qwen-session'));

    const result = await restoreWorktreeContext(
      filePath,
      undefined,
      'session-owner',
    );

    expect(result).toEqual({ contextMessage: null, session: null });
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  it('refuses to restore a live worktree whose sidecar names a replacement session', async () => {
    // A worktree reset moves ownership of the checkout to the replacement
    // session but leaves the superseded sidecar (and transcript) on disk.
    // Resuming the old id must not inject the "continue using this path"
    // notice — that would put a second live writer in the replacement's
    // worktree.
    // worktree のリセットはチェックアウトの所有権を後継セッションへ移すが、置き換えられた側の
    // サイドカー（と会話履歴）はディスクに残す。旧 ID で再開したときに「このパスを使い続けて」という
    // 通知を注入してはいけない ── 後継の worktree に、生きた書き手がもう 1 人増えてしまう。
    const superseded = await liveSession('superseded-repo', {
      supersededBy: 'session-replacement',
    });
    await writeWorktreeSession(filePath, superseded);

    const { result, warnings } = await restoreWithWarnings();

    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    // Unlike the stale cases, the sidecar survives: its supersede link is the
    // daemon reset route's redirect and interrupted-transfer evidence.
    // 古い記録のケースと違い、サイドカーは残る: その supersede リンクは、デーモンのリセット用ルートが
    // リダイレクトに使い、中断された移譲の証拠にもなるため。
    expect(await readWorktreeSession(filePath)).toEqual(superseded);
    expect(warnings).toHaveLength(1);
  });

  // 【補足】ここから下は「パスの包含チェック」の検証。正当なケースとして、`.qwen/worktrees` 自体が
  // 外部ディレクトリへのシンボリックリンクで、サイドカーには実体パス（realpath）が保存されている場合は
  // 復元できること（警告なし）を確認する。
  it('restores context when .qwen/worktrees is a symlink and sidecar stores its realpath', async () => {
    const repoDir = path.join(tmpDir, 'repo-symlink');
    const externalWorktrees = path.join(tmpDir, 'external-wt-store');
    await fs.mkdir(path.join(repoDir, '.qwen'), { recursive: true });
    await fs.mkdir(externalWorktrees, { recursive: true });
    await fs.symlink(
      externalWorktrees,
      path.join(repoDir, '.qwen', 'worktrees'),
    );
    const realWorktreePath = path.join(externalWorktrees, 'my-feature');
    await fs.mkdir(realWorktreePath, { recursive: true });
    await fs.writeFile(
      path.join(realWorktreePath, '.qwen-session'),
      'session-owner',
      'utf8',
    );
    const live: WorktreeSession = {
      ...sample,
      originalCwd: repoDir,
      worktreePath: realWorktreePath,
    };
    await writeWorktreeSession(filePath, live);

    const { result, warnings } = await restoreWithWarnings();
    expect(result.session).toEqual(live);
    expect(result.contextMessage).toContain(`"${live.slug}"`);
    expect(warnings).toEqual([]);
    expect(await readWorktreeSession(filePath)).toEqual(live);
  });

  // 【補足】以下の「rejects and clears」系は改ざんされたサイドカーへの防御。worktreePath が管理下
  // （`<originalCwd>/.qwen/worktrees/<slug>`）から外れていれば、復元を拒否し、警告を出し、
  // サイドカーを削除する。特に、外部ディレクトリに `.qwen-session` マーカーを書いてしまわない
  // （ENOENT のまま）ことも確認し、管理外の場所へ書き込ませる攻撃を防ぐ。
  // このケース: worktree の末端（my-feature）が外部ディレクトリへのシンボリックリンク。
  it('rejects and clears a sidecar whose worktreePath leaf is a symlink escaping outside the managed subtree', async () => {
    const repoDir = path.join(tmpDir, 'repo-leaf-escape');
    const outsideDir = path.join(tmpDir, 'outside-secret-dir');
    await fs.mkdir(path.join(repoDir, '.qwen', 'worktrees'), {
      recursive: true,
    });
    await fs.mkdir(outsideDir, { recursive: true });
    const symlinkLeaf = path.join(repoDir, '.qwen', 'worktrees', 'my-feature');
    await fs.symlink(outsideDir, symlinkLeaf);
    await writeWorktreeSession(filePath, {
      ...sample,
      originalCwd: repoDir,
      worktreePath: symlinkLeaf,
    });

    const warnings: unknown[] = [];
    const result = await restoreWorktreeContext(
      filePath,
      (e) => warnings.push(e),
      'session-owner',
    );
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
    expect(await readWorktreeSession(filePath)).toBeNull();
    await expect(
      fs.lstat(path.join(outsideDir, '.qwen-session')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】originalCwd が相対パス（'.'）だと、実行時のカレントディレクトリ次第で意味が変わるため拒否。
  it('rejects and clears a sidecar with a relative originalCwd', async () => {
    await writeWorktreeSession(filePath, {
      ...sample,
      originalCwd: '.',
      worktreePath: path.resolve('.', '.qwen', 'worktrees', 'my-feature'),
    });

    const { result, warnings } = await restoreWithWarnings();
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  // 【補足】`<管理下>/link/../target` という形: 文字列上は管理下の target に見えるが、link が外部の
  // outside-victim/sub を指すため、OS が解決すると outside-victim/target に着く。文字列だけの正規化
  // （path.normalize）で判定すると騙されるので、実体パスで検査していることを確認する。
  it('rejects and clears a sidecar using <symlink>/.. traversal inside worktreePath', async () => {
    const repoDir = path.join(tmpDir, 'repo-dotdot-escape');
    const outsideRoot = path.join(tmpDir, 'outside-victim');
    const outsideSub = path.join(outsideRoot, 'sub');
    const outsideTarget = path.join(outsideRoot, 'target');
    await fs.mkdir(path.join(repoDir, '.qwen', 'worktrees', 'target'), {
      recursive: true,
    });
    await fs.mkdir(outsideSub, { recursive: true });
    await fs.mkdir(outsideTarget, { recursive: true });
    await fs.symlink(
      outsideSub,
      path.join(repoDir, '.qwen', 'worktrees', 'link'),
    );
    const traversalPath = `${path.join(repoDir, '.qwen', 'worktrees', 'link')}/../target`;
    await writeWorktreeSession(filePath, {
      ...sample,
      originalCwd: repoDir,
      worktreePath: traversalPath,
    });

    const warnings: unknown[] = [];
    const result = await restoreWorktreeContext(
      filePath,
      (e) => warnings.push(e),
      'session-owner',
    );
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
    expect(await readWorktreeSession(filePath)).toBeNull();
    await expect(
      fs.lstat(path.join(outsideTarget, '.qwen-session')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects and clears a sidecar whose worktreePath escapes the managed subtree', async () => {
    // A tampered sidecar pointing at /tmp itself (a real dir) but not
    // under `<originalCwd>/.qwen/worktrees/` must be treated as
    // untrusted, regardless of fs.stat success.
    // /tmp 自体（実在するディレクトリ）を指すが `<originalCwd>/.qwen/worktrees/` の下には無い、
    // 改ざんされたサイドカーは、fs.stat が成功するかどうかにかかわらず信頼できないものとして扱う。
    const escape: WorktreeSession = {
      ...sample,
      originalCwd: tmpDir,
      worktreePath: tmpDir, // outside .qwen/worktrees/ （.qwen/worktrees/ の外）
    };
    await writeWorktreeSession(filePath, escape);

    const { result, warnings } = await restoreWithWarnings();
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    // Sidecar should have been cleared.
    // サイドカーは削除されているはず。
    expect(await readWorktreeSession(filePath)).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
  });

  // 【補足】worktreePath が管理ルート `.qwen/worktrees` そのもの（特定の worktree ではない）も拒否。
  // これを許すと全 worktree を含むディレクトリを 1 つの worktree として扱ってしまう。
  it('rejects and clears a sidecar that names the managed root itself', async () => {
    const managedRoot = path.join(tmpDir, '.qwen', 'worktrees');
    await fs.mkdir(managedRoot, { recursive: true });
    await writeWorktreeSession(filePath, {
      ...sample,
      originalCwd: tmpDir,
      worktreePath: managedRoot,
    });

    const { result, warnings } = await restoreWithWarnings();

    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(await readWorktreeSession(filePath)).toBeNull();
    expect(warnings).toHaveLength(1);
  });

  it('cleans up stale sidecar when worktree dir is gone', async () => {
    // sample.worktreePath points at /repo/.qwen/... which does not exist.
    // sample.worktreePath は存在しない /repo/.qwen/... を指している。
    await writeWorktreeSession(filePath, sample);
    expect(await readWorktreeSession(filePath)).toEqual(sample);

    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    // Sidecar should be deleted.
    // サイドカーは削除されているはず（worktree が既に無いので古い記録）。
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  // 【補足】it.each は同じテストを引数違いで複数回実行する（ここでは worktree ディレクトリが
  // 無い場合と有る場合の 2 回。テスト名の %s に値が入る）。worktreeRemoved（スナップショット付き削除の
  // 紐付け）を持つサイドカーは、どちらの場合も通常の再開では復元せず、
  // 'retained-removal binding' を含む WorktreeRestoreRefusedError を警告し、サイドカーはそのまま残す。
  // 消してしまうとスナップショットから作業を復元する手掛かりが失われる。
  it.each([false, true])(
    'preserves a retained snapshot binding when its directory is present: %s',
    async (directoryPresent) => {
      const worktreePath = path.join(tmpDir, '.qwen', 'worktrees', 'removed');
      if (directoryPresent) {
        await fs.mkdir(worktreePath, { recursive: true });
        await fs.writeFile(
          path.join(worktreePath, '.qwen-session'),
          'session-1',
        );
      }
      const session: WorktreeSession = {
        ...sample,
        originalCwd: tmpDir,
        worktreePath,
        worktreeRemoved: {
          archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
        },
      };
      await writeWorktreeSession(filePath, session);

      const warnings: unknown[] = [];
      const result = await restoreWorktreeContext(
        filePath,
        (error) => warnings.push(error),
        'session-1',
      );
      expect(result).toEqual({ contextMessage: null, session: null });
      expect(warnings[0]).toBeInstanceOf(WorktreeRestoreRefusedError);
      expect((warnings[0] as Error).message).toContain(
        'retained-removal binding',
      );
      await expect(strictRead()).resolves.toEqual({
        state: 'valid',
        session,
      });
    },
  );

  // 【補足】worktreePath にディレクトリではなく通常ファイルがある場合は worktree ではないとみなし、
  // 古い記録としてサイドカーを削除する。
  it('treats a regular file at worktreePath as not-a-worktree', async () => {
    const filePathTarget = path.join(tmpDir, 'pretend-worktree');
    await fs.writeFile(filePathTarget, 'not a dir', 'utf-8');
    const bogus: WorktreeSession = { ...sample, worktreePath: filePathTarget };
    await writeWorktreeSession(filePath, bogus);

    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(await readWorktreeSession(filePath)).toBeNull();
  });

  it('cleans up malformed sidecar so subsequent --resume calls do not keep hitting it', async () => {
    // Reviewer #4174 finding 3252368651: a malformed sidecar used to be
    // returned as null without cleanup, so every --resume hit the same
    // parse error indefinitely. The clear should be best-effort and
    // not surface a warning for the benign null-return case.
    // レビュアー #4174 の指摘 3252368651: 以前は壊れたサイドカーが削除されずに null として返されて
    // いたため、毎回の --resume が同じパースエラーに無限に当たり続けた。削除はベストエフォートで行い、
    // 無害な null 返却のケースでは警告を出さないこと。
    await writeRaw('not valid json {');
    expect(
      await fs
        .stat(filePath)
        .then((s) => s.isFile())
        .catch(() => false),
    ).toBe(true);

    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(result.contextMessage).toBeNull();
    expect(await exists()).toBe(false);
  });

  it('cleans up sidecar with valid JSON but missing required fields', async () => {
    // Partial write or schema drift — same recovery as malformed JSON.
    // 部分書き込みやスキーマの食い違い ── 壊れた JSON と同じ回復処理（削除）を行う。
    await writeJson({ slug: 'incomplete' });
    const result = await restoreWorktreeContext(filePath);
    expect(result.session).toBeNull();
    expect(await exists()).toBe(false);
  });
});
