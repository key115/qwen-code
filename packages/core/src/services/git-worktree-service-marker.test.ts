/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）が使う「厳格な」worktree セッションマーカー API を検証する。
// 対象は gitWorktreeService.ts の createWorktreeSessionMarkerExclusive()（排他的作成）、
// readWorktreeSessionMarkerStrict()/StrictSync()（厳格読み取り）、transferWorktreeSessionMarkerOwner()
// （所有者の移転）、replaceWorktreeSessionMarker()（期待所有者一致時の置換）。
// 主な呼び出し元: cli/src/serve/routes/session.ts（セッション作成・リセット時のマーカー作成/移転）、
// cli/src/serve/server/session-worktree-restore.ts（再起動後の復元）。
// マーカーの「作成途中の壊れた状態」が残ると、どのルートも修復できずリセットも拒否され続けるため、
// クラッシュや並行書き込みのタイミングを FileHandle のメソッドをスパイして人工的に作り、
// 「常に完全な所有者が書かれた状態か、存在しない状態のどちらか」であることを確かめている。
// 【補足】FileHandle は fs.promises.open() が返すファイルハンドル（Java の FileChannel に近い）。
// メソッドは共有プロトタイプにあるので、プロトタイプを spyOn すると本番コード内の呼び出しも差し替えられる。
import * as fs from 'node:fs/promises';
import { closeSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorktreeSessionMarkerExclusive,
  readWorktreeSessionMarkerStrict,
  readWorktreeSessionMarkerStrictSync,
  replaceWorktreeSessionMarker,
  transferWorktreeSessionMarkerOwner,
  WorktreeMarkerCommittedError,
  WorktreeSessionMarkerOwnerChangedError,
  WORKTREE_SESSION_FILE,
} from './gitWorktreeService.js';

const execFileAsync = promisify(execFile);
// 【補足】テストで作った一時ディレクトリを記録し、afterEach で並列に削除する。
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-marker-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】以下は検証用の短縮ヘルパー: 厳格読み取りの結果が valid（所有者一致）/ invalid / missing かを確かめる。
// 戻り値は expect(...).resolves... の Promise なので、呼び出し側で await する必要がある。
const expectOwner = (dir: string, sessionId: string) =>
  expect(readWorktreeSessionMarkerStrict(dir)).resolves.toMatchObject({
    state: 'valid',
    sessionId,
  });
const expectInvalid = (dir: string) =>
  expect(readWorktreeSessionMarkerStrict(dir)).resolves.toMatchObject({
    state: 'invalid',
  });
const expectMissing = (dir: string) =>
  expect(readWorktreeSessionMarkerStrict(dir)).resolves.toEqual({
    state: 'missing',
  });
// 【補足】ディレクトリ内に残った一時ファイル（*.tmp）の一覧。作成・移転の後に一時ファイルが残っていないかの確認に使う。
const tmpFiles = async (dir: string) =>
  (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));

// 【補足】使い捨てのハンドルを一度開いて閉じ、そのプロトタイプ（全 FileHandle で共有）を取り出す。
// これに spyOn すると、本番コードが開くハンドルの read/stat/writeFile/sync なども横取りできる。
/** The shared FileHandle prototype, reached through a throwaway handle. （使い捨てのハンドル経由で取得する、共有の FileHandle プロトタイプ。） */
async function handleProto(file: string, flags = 'r'): Promise<fs.FileHandle> {
  const probe = await fs.open(file, flags);
  await probe.close();
  return Object.getPrototypeOf(probe) as fs.FileHandle;
}

/** Transfers the marker in `dir` from `expected` to `next`. （`dir` のマーカーの所有者を `expected` から `next` へ移す。既定は session-old → session-new。） */
const transfer = (
  dir: string,
  expected: string | null = 'session-old',
  next = 'session-new',
) => transferWorktreeSessionMarkerOwner(dir, expected, next);

const git = (cwd: string, ...args: string[]) =>
  execFileAsync('git', args, { cwd });

/** A repo with one commit plus a linked worktree on branch `task`. （コミット 1 つを持つリポジトリと、ブランチ `task` 上のリンク worktree を作る。） */
async function linkedWorktree(): Promise<{ repo: string; worktree: string }> {
  const dir = await tempDir();
  const repo = path.join(dir, 'repo');
  const worktree = path.join(dir, 'worktree');
  await fs.mkdir(repo);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'config', 'user.email', 'test@example.com');
  await git(repo, 'config', 'user.name', 'Test');
  await git(repo, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'tracked');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-q', '-m', 'initial', '--no-verify');
  await git(repo, 'worktree', 'add', '-q', '-b', 'task', worktree);
  return { repo, worktree };
}

// 【補足】メインリポジトリの .git/info/exclude（リポジトリローカルの無視ルール）を行ごとに読む。
const excludeRules = async (repo: string) =>
  (await fs.readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8')).split(
    /\r?\n/,
  );

// 【補足】`git add -A` 後にステージされたファイル名一覧を返す。マーカーが誤ってコミット対象にならないことの確認用。
async function stagedAfterAddAll(worktree: string): Promise<string> {
  await git(worktree, 'add', '-A');
  return (await git(worktree, 'diff', '--cached', '--name-only')).stdout;
}

// 【補足】排他的作成と厳格読み取りの基本動作、そしてクラッシュ・競合時の安全性を検証する。
describe('daemon worktree session markers', () => {
  it('creates and strictly reads an exclusive owner marker', async () => {
    const dir = await tempDir();

    await createWorktreeSessionMarkerExclusive(dir, 'session-123');

    await expectOwner(dir, 'session-123');
  });

  // 【補足】リンク worktree にマーカーを作ると、メインリポジトリの exclude に `/.qwen-session` が追加され、
  // `git add -A` してもステージされない（エージェントの作業コミットにマーカーが混入しない）ことを確認する。
  it('keeps the marker ignored and unstaged in a linked worktree', async () => {
    const { repo, worktree } = await linkedWorktree();

    await createWorktreeSessionMarkerExclusive(worktree, 'session-123');
    expect(await excludeRules(repo)).toContain(`/${WORKTREE_SESSION_FILE}`);
    expect(await stagedAfterAddAll(worktree)).toBe('');
  });

  // 【補足】マーカーが無い（missing）と、内容が不正（invalid: 先頭空白や改行付き）を区別する。
  it('distinguishes a missing marker from invalid marker contents', async () => {
    const dir = await tempDir();
    await expectMissing(dir);

    await fs.writeFile(path.join(dir, WORKTREE_SESSION_FILE), ' owner\n');
    await expectInvalid(dir);
  });

  // 【補足】既存の通常ファイル・シンボリックリンク・ディレクトリ・ハードリンクのどれがあっても作成を拒否し、
  // リンク先のファイル内容（'keep'）を書き換えないことを確認する。`as const` で配列要素をリテラル型に固定している。
  it.each(['file', 'symlink', 'directory', 'hardlink'] as const)(
    'refuses an existing %s without modifying its target',
    async (kind) => {
      const dir = await tempDir();
      const markerPath = path.join(dir, WORKTREE_SESSION_FILE);
      const targetPath = path.join(dir, 'target');
      await fs.writeFile(targetPath, 'keep');
      if (kind === 'file') await fs.writeFile(markerPath, 'existing');
      if (kind === 'symlink') await fs.symlink(targetPath, markerPath);
      if (kind === 'directory') await fs.mkdir(markerPath);
      if (kind === 'hardlink') await fs.link(targetPath, markerPath);

      await expect(
        createWorktreeSessionMarkerExclusive(dir, 'new-owner'),
      ).rejects.toBeDefined();
      await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe('keep');
    },
  );

  // 【補足】厳格読み取りは、ハードリンク（nlink > 1）と上限（512 バイト）超えのマーカーを invalid とする。
  it('rejects hard-linked and oversized markers during strict reads', async () => {
    const dir = await tempDir();
    const markerPath = path.join(dir, WORKTREE_SESSION_FILE);
    const targetPath = path.join(dir, 'target');
    await fs.writeFile(targetPath, 'owner');
    await fs.link(targetPath, markerPath);
    await expectInvalid(dir);

    await fs.unlink(markerPath);
    await fs.writeFile(markerPath, 'x'.repeat(513));
    await expectInvalid(dir);
  });

  // 【補足】内容は readFile（全量読み込み）ではなく、上限 + 1 = 513 バイトに制限した read で読むことを確認する。
  // 巨大ファイルを置かれてもメモリを食い潰さないための対策。
  it('uses a bounded read for marker contents', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, WORKTREE_SESSION_FILE), 'owner');
    const prototype = await handleProto(path.join(dir, WORKTREE_SESSION_FILE));
    const readSpy = vi.spyOn(prototype, 'read');
    const readFileSpy = vi.spyOn(prototype, 'readFile');

    try {
      await expectOwner(dir, 'owner');
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(readSpy).toHaveBeenCalledWith(expect.any(Buffer), 0, 513, 0);
    } finally {
      readSpy.mockRestore();
      readFileSpy.mockRestore();
    }
  });

  // 【補足】read が要求より少ないバイト数しか返さない（短い読み取り, short read）場合でも、
  // 繰り返し読んで全体を取得することを確認する。read を 5 バイトずつしか返さないよう差し替えている。
  it('continues reading a stable marker after a short read', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, WORKTREE_SESSION_FILE), 'session-owner');
    const prototype = await handleProto(path.join(dir, WORKTREE_SESSION_FILE));
    const originalRead = prototype.read;
    const shortRead = function (
      this: fs.FileHandle,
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
      await expectOwner(dir, 'session-owner');
      expect(readSpy.mock.calls.length).toBeGreaterThan(1);
    } finally {
      readSpy.mockRestore();
    }
  });

  // 【補足】空・前後に空白・上限超えの所有者 ID は、マーカー作成前に拒否される（ファイルは作られない）。
  it('rejects empty, padded, and oversized owners before creating a marker', async () => {
    for (const owner of ['', ' padded', 'x'.repeat(513)]) {
      const dir = await tempDir();
      await expect(
        createWorktreeSessionMarkerExclusive(dir, owner),
      ).rejects.toThrow('Invalid worktree session marker owner');
      await expectMissing(dir);
    }
  });

  // 【補足】writeFile が失敗したら、マーカーも一時ファイルも残さないことを確認する。
  it('leaves no file behind when the write fails after creation', async () => {
    const dir = await tempDir();
    const prototype = await handleProto(path.join(dir, 'probe'), 'w');
    const writeSpy = vi
      .spyOn(prototype, 'writeFile')
      .mockRejectedValue(new Error('injected write failure'));

    try {
      await expect(
        createWorktreeSessionMarkerExclusive(dir, 'session-123'),
      ).rejects.toThrow('injected write failure');
      // The failed create must not wedge the path with an EEXIST-raising
      // empty file: the strict reader sees a clean absence.
      // 日本語
      // 失敗した作成が、EEXIST を引き起こす空ファイルでパスを塞いではならない: 厳格読み取りから見て、きれいに「存在しない」状態であること。
      await expectMissing(dir);
      expect(await tmpFiles(dir)).toEqual([]);
    } finally {
      writeSpy.mockRestore();
    }
  });

  // 【補足】「マーカーのパスが見えるときは、必ず所有者が fsync 済みで全量書かれている」ことを確認する。
  // 手順: 1) stat / writeFile / sync をスパイし、各 await の前後でマーカーパスの lstat サイズを記録する。
  // 2) 作成完了後、記録したサイズがすべて 'absent' か所有者のバイト数に一致することを検証する。
  // 実装は一時ファイルに書いて fsync してから link で公開するので、途中状態は外から見えないはず。
  it('never lets the marker path exist before its owner is fsynced', async () => {
    const dir = await tempDir();
    const markerPath = path.join(dir, WORKTREE_SESSION_FILE);
    const prototype = await handleProto(path.join(dir, 'probe'), 'w');
    const originalStat = prototype.stat;
    const originalWriteFile = prototype.writeFile;
    const originalSync = prototype.sync;

    // A crash between the marker path appearing and its owner landing is the
    // unrecoverable shape: a 0-byte or partial `.qwen-session` reads as
    // `invalid`, which no route repairs and every retried reset refuses.
    // Sample the path at every await the create yields on; each sample must
    // be absent or already hold the whole owner.
    // 日本語
    // マーカーのパスが現れてから所有者が書き込まれるまでの間にクラッシュすると、回復不能な状態になる:
    // 0 バイトや途中までの `.qwen-session` は `invalid` と読まれ、それを修復するルートは無く、
    // リセットを何度再試行しても拒否される。そこで作成処理が待機（await）するたびにパスを観測し、
    // 各観測が「存在しない」か「所有者全体を保持している」かのどちらかであることを求める。
    const markerSizes: Array<number | 'absent'> = [];
    const sample = async (): Promise<void> => {
      try {
        markerSizes.push((await fs.lstat(markerPath)).size);
      } catch {
        markerSizes.push('absent');
      }
    };
    const statSpy = vi
      .spyOn(prototype, 'stat')
      .mockImplementation(async function (this: fs.FileHandle) {
        await sample();
        const stats = await originalStat.call(this);
        await sample();
        return stats;
      });
    const writeSpy = vi
      .spyOn(prototype, 'writeFile')
      .mockImplementation(async function (
        this: fs.FileHandle,
        ...args: Parameters<typeof originalWriteFile>
      ) {
        await sample();
        await originalWriteFile.apply(this, args);
        await sample();
      });
    const syncSpy = vi
      .spyOn(prototype, 'sync')
      .mockImplementation(async function (this: fs.FileHandle) {
        await sample();
        await originalSync.call(this);
        await sample();
      });

    try {
      await createWorktreeSessionMarkerExclusive(dir, 'session-123');
    } finally {
      statSpy.mockRestore();
      writeSpy.mockRestore();
      syncSpy.mockRestore();
    }

    expect(markerSizes.length).toBeGreaterThan(0);
    const ownerBytes = Buffer.byteLength('session-123');
    expect(
      markerSizes.filter((size) => size !== 'absent' && size !== ownerBytes),
    ).toEqual([]);
    await expectOwner(dir, 'session-123');
    expect(await tmpFiles(dir)).toEqual([]);
  });

  // 【補足】同時に 2 つの排他的作成を走らせると、ちょうど 1 つだけが成功する（Promise.allSettled で両方の結果を集める）。
  it('lets exactly one of two concurrent exclusive creates win', async () => {
    const dir = await tempDir();

    const results = await Promise.allSettled([
      createWorktreeSessionMarkerExclusive(dir, 'session-a'),
      createWorktreeSessionMarkerExclusive(dir, 'session-b'),
    ]);

    // The publishing link is the compare-and-swap: the loser must fail rather
    // than overwrite the owner the winner just committed.
    // 日本語
    // 公開時の link が比較交換（compare-and-swap）の役割を果たす: 負けた側は、勝者が書き込んだばかりの
    // 所有者を上書きするのではなく失敗しなければならない。
    const winners = results.filter((result) => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    await expectOwner(
      dir,
      winners[0] === results[0] ? 'session-a' : 'session-b',
    );
    expect(await tmpFiles(dir)).toEqual([]);
  });

  // 【補足】書き込み中に一時ファイルが他者のファイルにすり替えられた場合、identity（inode）検査で失敗し、
  // その他者のファイルを掃除で消さないことを確認する。
  it('does not remove a foreign file swapped in during the write window', async () => {
    const dir = await tempDir();
    const prototype = await handleProto(path.join(dir, 'probe'), 'w');
    const originalWriteFile = prototype.writeFile;
    // Another writer swaps the staged file while our write is in flight, so
    // the identity check fires with a foreign inode now occupying the path.
    // 日本語
    // 書き込み中に別の書き手が一時ファイルをすり替えるので、identity 検査の時点ではパスに他者の inode がある。
    let stagedPath = '';
    const writeSpy = vi
      .spyOn(prototype, 'writeFile')
      .mockImplementation(async function (this: fs.FileHandle) {
        stagedPath = path.join(dir, (await tmpFiles(dir))[0] as string);
        await fs.unlink(stagedPath);
        await fs.writeFile(stagedPath, 'foreign-owner');
        await originalWriteFile.call(this, 'session-123', 'utf8');
      });

    try {
      await expect(
        createWorktreeSessionMarkerExclusive(dir, 'session-123'),
      ).rejects.toThrow('Worktree session marker identity changed');
      // The cleanup must not delete the file the identity check proved is
      // not ours, and a create that never published leaves no marker behind.
      // 日本語
      // 掃除処理は、identity 検査で自分のものではないと判明したファイルを削除してはならない。また、
      // 公開まで至らなかった作成はマーカーを残さない。
      await expect(fs.readFile(stagedPath, 'utf8')).resolves.toBe(
        'foreign-owner',
      );
      await expectMissing(dir);
    } finally {
      writeSpy.mockRestore();
    }
  });

  // 【補足】マーカーは書き込み・fsync・検証まで完了したのに、最後の close() だけが失敗した場合を検証する。
  // このとき実装は「失敗」ではなく WorktreeMarkerCommittedError（確定済み、committedOwner 付き）を投げる。
  // 呼び出し側はこれを見て、失敗時の補償処理（セッションの取り消し）をしないで済む。
  it('reports a committed marker when the post-commit close rejects', async () => {
    const createDir = await tempDir();
    const transferDir = await tempDir();
    const prototype = await handleProto(path.join(createDir, 'probe'), 'w');
    const realStat = prototype.stat;
    let statCalls = 0;
    // A FileHandle's `close` is a per-instance property, so the seam is the
    // prototype's `stat`: the marker create stats exactly twice (pre-write
    // identity, post-write verification), and closing the raw fd under the
    // second one makes production's own post-commit `handle.close()` reject
    // with the marker already written, fsync'd and identity-verified.
    // 日本語
    // FileHandle の `close` はインスタンスごとのプロパティなので、差し込み口はプロトタイプの `stat` にする。
    // マーカー作成はちょうど 2 回 stat する（書き込み前の identity 取得と書き込み後の検証）。2 回目の中で
    // 生の fd を閉じておくと、本番コード自身の確定後の `handle.close()` が、マーカーが書き込み・fsync・
    // identity 検証済みの状態で reject する。
    const statSpy = vi
      .spyOn(prototype, 'stat')
      .mockImplementation(async function (this: fs.FileHandle) {
        const stats = await realStat.call(this);
        statCalls += 1;
        if (statCalls % 2 === 0) closeSync(this.fd);
        return stats;
      });

    // 【補足】Promise の成功/失敗を「失敗ならエラー値、成功なら undefined」に変換する小さなヘルパー。
    const settle = (run: () => Promise<unknown>): Promise<unknown> =>
      run().then(
        () => undefined,
        (error: unknown) => error,
      );
    let createError: unknown;
    let transferError: unknown;
    try {
      createError = await settle(() =>
        createWorktreeSessionMarkerExclusive(createDir, 'session-new'),
      );
      // The reset route's missing-marker hatch reaches the same tail through
      // the transfer primitive, so the classification must propagate.
      // 日本語
      // リセットルートの「マーカーが無い場合の抜け道（hatch）」は移転プリミティブ経由で同じ終盤処理に到達するので、
      // この分類（確定済みエラー）も伝播しなければならない。
      transferError = await settle(() => transfer(transferDir, null));
    } finally {
      statSpy.mockRestore();
    }

    // 【補足】作成 1 回 + 移転 1 回でそれぞれ stat 2 回、計 4 回。cause の EBADF は閉じた fd を close したことによる。
    expect(statCalls).toBe(4);
    for (const error of [createError, transferError]) {
      expect(error).toBeInstanceOf(WorktreeMarkerCommittedError);
      expect((error as WorktreeMarkerCommittedError).committedOwner).toBe(
        'session-new',
      );
      expect((error as Error).cause).toMatchObject({ code: 'EBADF' });
    }
    // The close rejection propagates with the marker intact: no cleanup of a
    // valid file, so a caller that compensates on failure would dismantle a
    // session the marker already names.
    // 日本語
    // close の reject はマーカーを無傷のまま伝播する: 正しいファイルは掃除しない。そうしないと、
    // 失敗時に補償処理をする呼び出し側が、マーカーが既に名指ししているセッションを解体してしまう。
    for (const dir of [createDir, transferDir]) {
      await expectOwner(dir, 'session-new');
    }
  });
});

// 【補足】同期版の厳格読み取り（Sync）が非同期版と同じ判定をすることを確認する。
// 同期版は await できない箇所（終了処理など）から使われる【推測】。
describe('readWorktreeSessionMarkerStrictSync', () => {
  it('matches the async reader on missing, valid, and invalid markers', async () => {
    const dir = await tempDir();
    expect(readWorktreeSessionMarkerStrictSync(dir)).toEqual({
      state: 'missing',
    });

    await createWorktreeSessionMarkerExclusive(dir, 'session-123');
    const syncResult = readWorktreeSessionMarkerStrictSync(dir);
    expect(syncResult).toMatchObject({
      state: 'valid',
      sessionId: 'session-123',
    });
    expect(syncResult).toEqual(await readWorktreeSessionMarkerStrict(dir));

    const markerPath = path.join(dir, WORKTREE_SESSION_FILE);
    await fs.unlink(markerPath);
    const targetPath = path.join(dir, 'target');
    await fs.writeFile(targetPath, 'keep');
    await fs.symlink(targetPath, markerPath);
    expect(readWorktreeSessionMarkerStrictSync(dir)).toMatchObject({
      state: 'invalid',
    });

    await fs.unlink(markerPath);
    await fs.writeFile(markerPath, ' padded\n');
    expect(readWorktreeSessionMarkerStrictSync(dir)).toMatchObject({
      state: 'invalid',
      reason: 'invalid marker owner',
    });
  });
});

// 【補足】transferWorktreeSessionMarkerOwner(): 期待する所有者から新しい所有者へマーカーを移す。
// expected に null を渡すと「マーカーが無いときだけ新規作成する」抜け道（hatch）になる。
describe('transferWorktreeSessionMarkerOwner', () => {
  // 【補足】指定した所有者のマーカーを持つ一時ディレクトリを作るヘルパー。
  async function ownedDir(owner: string): Promise<string> {
    const dir = await tempDir();
    await createWorktreeSessionMarkerExclusive(dir, owner);
    return dir;
  }

  it('moves an owned marker to the replacement owner', async () => {
    const dir = await ownedDir('session-old');

    await transfer(dir);

    await expectOwner(dir, 'session-new');
    // No transfer temp file lingers next to the marker.
    // 日本語
    // 移転用の一時ファイルがマーカーの隣に残っていないこと。
    expect(await tmpFiles(dir)).toEqual([]);
  });

  it('recreates a missing marker exclusively through the hatch', async () => {
    const dir = await tempDir();

    await transfer(dir, null);

    await expectOwner(dir, 'session-new');
  });

  it('refuses the hatch when a marker already exists', async () => {
    const dir = await ownedDir('session-old');

    await expect(transfer(dir, null)).rejects.toBeDefined();
    await expectOwner(dir, 'session-old');
  });

  it('aborts when the opening read does not name the expected owner', async () => {
    const dir = await ownedDir('session-other');

    await expect(transfer(dir)).rejects.toBeInstanceOf(
      WorktreeSessionMarkerOwnerChangedError,
    );
    await expectOwner(dir, 'session-other');
  });

  it('aborts when the marker expected by the transfer is missing', async () => {
    const dir = await tempDir();

    await expect(transfer(dir)).rejects.toBeInstanceOf(
      WorktreeSessionMarkerOwnerChangedError,
    );
    await expectMissing(dir);
  });

  it('aborts on an invalid marker without touching it', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, WORKTREE_SESSION_FILE), ' padded\n');

    await expect(transfer(dir)).rejects.toThrow('Worktree marker is invalid');
    await expectInvalid(dir);
  });

  it('requires the new owner to differ from the expected owner', async () => {
    const dir = await ownedDir('session-old');

    await expect(transfer(dir, 'session-old', 'session-old')).rejects.toThrow(
      'distinct new owner',
    );
    await expectOwner(dir, 'session-old');
  });

  it('leaves the marker excluded from git after a transfer', async () => {
    const { repo, worktree } = await linkedWorktree();
    await createWorktreeSessionMarkerExclusive(worktree, 'session-old');

    await transfer(worktree);

    const rules = await excludeRules(repo);
    expect(rules).toContain(`/${WORKTREE_SESSION_FILE}`);
    expect(rules).toContain(`/${WORKTREE_SESSION_FILE}.*.tmp`);
    expect(await stagedAfterAddAll(worktree)).toBe('');
  });

  // 【補足】process.geteuid が無い環境（Windows）では uid の概念が無いのでスキップする。
  it.skipIf(process.geteuid === undefined)(
    'refuses a marker owned by a different uid without touching it',
    async () => {
      const dir = await ownedDir('session-old');
      const markerPath = path.join(dir, WORKTREE_SESSION_FILE);
      const before = await fs.lstat(markerPath);

      // Stands in for a marker a different unix account owns (a daemon that
      // ran as root wrote it, or a backup restored under another uid). The
      // transfer must refuse it outright rather than ride `atomicWriteFile`'s
      // ownership-preserving in-place write. A test cannot chown without
      // privileges, so the foreign uid is injected where the transfer
      // observes it: the fstat behind the strict reader's `handle.stat()`.
      // 日本語
      // 別の unix アカウントが所有するマーカー（root で動いたデーモンが書いた、あるいは別 uid でバックアップから
      // 復元された）の代役。移転処理は、`atomicWriteFile` の所有者を保つその場書き込みに乗るのではなく、
      // きっぱり拒否しなければならない。テストは特権なしに chown できないので、移転処理が uid を観測する箇所、
      // つまり厳格読み取りの `handle.stat()` の背後の fstat に、他人の uid を注入する。
      const foreignUid = (process.geteuid?.() ?? 0) + 1000;
      const prototype = await handleProto(markerPath);
      const originalStat = prototype.stat;
      const statSpy = vi
        .spyOn(prototype, 'stat')
        .mockImplementation(async function (this: fs.FileHandle) {
          const stats = await originalStat.call(this);
          stats.uid = foreignUid;
          return stats;
        });

      try {
        await expect(transfer(dir)).rejects.toThrow(
          'Worktree marker is owned by a different uid',
        );
        // The refusal precedes every write step: the marker keeps its bytes
        // and its inode, and no transfer temp file is staged beside it.
        // 日本語
        // 拒否はどの書き込み手順よりも前に行われる: マーカーは内容も inode も保ち、移転用の一時ファイルも作られない。
        await expect(fs.readFile(markerPath, 'utf8')).resolves.toBe(
          'session-old',
        );
        expect((await fs.lstat(markerPath)).ino).toBe(before.ino);
        expect(await tmpFiles(dir)).toEqual([]);
      } finally {
        statSpy.mockRestore();
      }
    },
  );

  it('types a replace race when the marker is swapped in the commit window', async () => {
    const dir = await ownedDir('session-old');
    const markerPath = path.join(dir, WORKTREE_SESSION_FILE);

    // Stands in for a second writer that takes over the marker path after the
    // opening strict read decided the transfer was allowed. `fs.writeFile`'s
    // flush is the last step before `atomicWriteFile` commits the rename, so
    // hooking it lands the swap inside the window where the staged temp file
    // already exists and only the `assertCanCommit` re-check can stop it.
    // 日本語
    // 最初の厳格読み取りで移転可能と判断された後に、マーカーのパスを乗っ取る 2 人目の書き手の代役。
    // `fs.writeFile` のフラッシュ（sync）は `atomicWriteFile` が rename で確定する直前の最後の手順なので、
    // そこにフックするとすり替えが「一時ファイルは既にあり、止められるのは `assertCanCommit` の再検査だけ」という
    // 時間窓の中に入る。期待値は型付きのエラー WorktreeSessionMarkerOwnerChangedError。
    const prototype = await handleProto(markerPath);
    const originalSync = prototype.sync;
    const syncSpy = vi
      .spyOn(prototype, 'sync')
      .mockImplementation(async function (this: fs.FileHandle) {
        await originalSync.call(this);
        await fs.unlink(markerPath);
        await fs.writeFile(markerPath, 'session-raced');
      });

    try {
      await expect(
        replaceWorktreeSessionMarker(dir, 'session-old', 'session-new'),
      ).rejects.toBeInstanceOf(WorktreeSessionMarkerOwnerChangedError);
      // The aborted rename leaves the raced marker — never the stale owner
      // this call was about to commit — and cleans up the staged temp file.
      // 日本語
      // 中止された rename は、競合で書かれたマーカーを残す（この呼び出しが確定しようとしていた古い所有者では決してない）。
      // そして一時ファイルは片付ける。
      await expect(fs.readFile(markerPath, 'utf8')).resolves.toBe(
        'session-raced',
      );
      expect(await tmpFiles(dir)).toEqual([]);
    } finally {
      syncSpy.mockRestore();
    }
  });
});
