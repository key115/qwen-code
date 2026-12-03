/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: git-worktrees.ts（git ワークツリーの一覧・削除・prune と、削除前に
// 「消えると困るネストしたリポジトリ（サブモジュール）が中にあるか」を判定する関数群）のユニットテスト。
// - 一時ディレクトリに本物の git リポジトリ/ワークツリーを作り、実際の git を実行して検証する（モック不使用）。
// - worktreeHoldsSubmodules / worktreeAdminHoldsModules は 'present' | 'absent' | 'unknown' の 3 値を返す。
//   テストの多くは「見られなかった（権限なし・FIFO・シンボリックリンク・非 UTF-8 パス等）」ときに
//   'absent'（何も無い）と答えず 'unknown' と答えること = 確認ダイアログ無しでの誤削除を防ぐことを確認している。
// - 本体の呼び出し元: packages/cli/src/serve/routes/workspace-git-worktrees.ts（daemon の HTTP ルート）。
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dryRunGitWorktreePrune,
  realpathOnDiskOrSelf,
  realpathOrSelf,
  listGitWorktrees,
  parseGitWorktreeList,
  pruneGitWorktrees,
  removeGitWorktree,
  worktreeAdminHoldsModules,
  worktreeHoldsSubmodules,
} from './git-worktrees.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

const tmpRoots: string[] = [];

// git with the host's own configuration out of the way, so that nothing here
// passes because of something the author's machine happens to have set.
// （日本語）ホスト自身の git 設定を無効にした状態で git を実行する。作者のマシンにたまたま設定されている
// 何かのおかげでテストが通る、ということが無いようにするため。
const hostless = () => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: hostless() });
}

/** Feeds `input` to `git update-index --index-info` in `cwd`. （`cwd` で `git update-index --index-info` に `input` を流し込む（ファイルを作らずにインデックスへ直接エントリを登録する）） */
function indexInfo(
  cwd: string,
  input: string | Buffer,
  options: { encoding?: BufferEncoding; maxBuffer?: number } = {},
): void {
  execFileSync('git', ['update-index', '--index-info'], {
    cwd,
    input,
    ...options,
    env: hostless(),
  });
}

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

function makeRepo(): string {
  const dir = path.join(tmpDir('qwen-gitworktrees-'), 'repo');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  // Neutralize an inherited global core.hooksPath (hook managers installed
  // machine-wide), which would otherwise run somebody else's hooks here.
  // （日本語）継承された global の core.hooksPath（マシン全体にインストールされたフック管理ツール）を無効化する。
  // さもないと他人のフックがここで実行されてしまう。
  git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Adds linked worktree `name` beside `repo` on a new branch; its path. （`repo` の隣に新しいブランチでリンクワークツリー `name` を追加し、そのパスを返す） */
function addWorktree(repo: string, name = 'wt', branch = 'side'): string {
  const wt = path.join(path.dirname(repo), name);
  git(repo, 'worktree', 'add', '-q', wt, '-b', branch);
  return wt;
}

function repoAndWorktree(): { repo: string; wt: string } {
  const repo = makeRepo();
  return { repo, wt: addWorktree(repo) };
}

// 【補足】ローカルパスからの submodule add は既定で禁止（protocol.file.allow）なので、テストでは明示的に許可する。
const FILE_OK = ['-c', 'protocol.file.allow=always'];

/** A repository with another fresh repository committed as submodule `sub`. （別の新規リポジトリをサブモジュール `sub` としてコミットしたリポジトリを作る） */
function repoWithSubmodule(): string {
  const outer = makeRepo();
  const inner = makeRepo();
  git(outer, ...FILE_OK, 'submodule', 'add', '-q', inner, 'sub');
  git(outer, 'commit', '-q', '-m', 'add submodule');
  return outer;
}

const initSubmodules = (wt: string) =>
  git(wt, ...FILE_OK, 'submodule', 'update', '--init', '-q');

/** Add a gitlink to the index without checking anything out. （何もチェックアウトせずにインデックスへ gitlink（モード 160000 = サブモジュールの参照）を追加する） */
function gitlink(repo: string, at: string, sha: string): void {
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${sha},${at}`);
}

// 【補足】adminDir はワークツリーの管理ディレクトリ（.git/worktrees/<name>）のパスを作るヘルパー。
// ここには gitdir（ワークツリー側を指す逆ポインタ）や modules（サブモジュールの実体リポジトリ）が置かれる。
const adminDir = (repo: string, ...rest: string[]) =>
  path.join(repo, '.git', 'worktrees', ...rest);

const mkdirp = (...parts: string[]) =>
  fs.mkdirSync(path.join(...parts), { recursive: true });

/** A `.git` directory at `dot` holding a HEAD on `branch`. （`dot` に、`branch` を指す HEAD を持つ `.git` ディレクトリ（最小限の偽リポジトリ）を作る） */
function fakeGitDir(dot: string, branch = 'main'): void {
  mkdirp(dot);
  fs.writeFileSync(path.join(dot, 'HEAD'), `ref: refs/heads/${branch}\n`);
}

/** Writes a back-pointer naming `wt`'s `.git` into `file`. （`wt` の `.git` を指す逆ポインタを `file` に書く（管理エントリの gitdir ファイルの形式）） */
function pointAt(file: string, wt: string): void {
  fs.writeFileSync(file, `${path.join(wt, '.git')}\n`);
}

/** Makes admin `entry`'s gitdir a link to a pointer naming `wt`. （管理エントリ `entry` の gitdir を、`wt` を指すポインタファイルへのシンボリックリンクにする（実装が読まない形の再現）） */
function linkPointer(repo: string, entry: string, wt: string): void {
  const elsewhere = path.join(path.dirname(repo), 'pointer');
  pointAt(elsewhere, wt);
  fs.rmSync(path.join(entry, 'gitdir'), { force: true });
  fs.symlinkSync(elsewhere, path.join(entry, 'gitdir'));
}

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 【補足】`git worktree list --porcelain -z` の出力（NUL 区切り、空レコードでエントリ区切り）を
// GitWorktreeEntry の配列に変換する純粋関数のテスト。main / branch / detached / locked / prunable / bare を網羅する。
describe('parseGitWorktreeList', () => {
  it('reads main, branch, detached, locked, prunable, and bare entries', () => {
    const raw = [
      'worktree /repo\0HEAD aaa\0branch refs/heads/main\0\0',
      'worktree /wt/feat\0HEAD bbb\0branch refs/heads/feat\0locked busy now\0\0',
      'worktree /wt/detached\0HEAD ccc\0detached\0prunable gitdir file points to non-existent location\0\0',
      'worktree /wt/bare\0bare\0locked\0\0',
    ].join('');
    const entry = (p: string, head: string, branch: string | null, o = {}) => ({
      path: p,
      head,
      branch,
      detached: false,
      bare: false,
      isMain: false,
      ...o,
    });
    expect(parseGitWorktreeList(raw)).toEqual([
      entry('/repo', 'aaa', 'main', { isMain: true }),
      entry('/wt/feat', 'bbb', 'feat', { locked: 'busy now' }),
      entry('/wt/detached', 'ccc', null, {
        detached: true,
        prunable: 'gitdir file points to non-existent location',
      }),
      entry('/wt/bare', '', null, { bare: true, locked: '' }),
    ]);
  });

  it('returns nothing for empty output', () => {
    expect(parseGitWorktreeList('')).toEqual([]);
  });
});

// 【補足】実 git を使った一覧取得のテスト。メインのワークツリーが先頭に来ること、ロック理由や detached 状態が
// 取れることを確認する。
describe('listGitWorktrees', () => {
  it('lists the main worktree first, then linked ones with their state', async () => {
    const repo = makeRepo();
    // Linked worktrees list in directory order, so name them to sort.
    // （日本語）リンクワークツリーはディレクトリ順に並ぶので、ソートされる名前を付ける。
    const linked = addWorktree(repo, 'a-linked', 'feat');
    const detached = path.join(path.dirname(repo), 'b-detached');
    git(repo, 'worktree', 'add', '-q', '--detach', detached);
    git(repo, 'worktree', 'lock', linked, '--reason', 'in use');

    const entries = await listGitWorktrees(linked);
    expect(entries.map((e) => [e.isMain, e.branch, e.detached])).toEqual([
      [true, 'main', false],
      [false, 'feat', false],
      [false, null, true],
    ]);
    expect(fs.realpathSync(entries[0].path)).toBe(fs.realpathSync(repo));
    expect(entries[1].locked).toBe('in use');
    expect(entries[1].head).toMatch(/^[0-9a-f]{40}$/);
    expect(entries[2].prunable).toBeUndefined();
  });

  it('rejects outside a repository', async () => {
    await expect(listGitWorktrees(tmpDir('qwen-norepo-'))).rejects.toThrow();
  });
});

// 【補足】単一ワークツリーの削除。dirty やロック中は force 無しでは拒否されること、ディレクトリが既に消えた
// 登録だけを（他を巻き込まずに）消せること、gitfile を失ったディレクトリは拒否されることを確認する。
describe('removeGitWorktree', () => {
  it('removes a clean worktree and refuses a dirty one without force', async () => {
    const repo = makeRepo();
    const linked = addWorktree(repo, 'linked', 'feat');
    fs.writeFileSync(path.join(linked, 'dirty.txt'), 'x\n');

    await expect(removeGitWorktree(repo, linked)).rejects.toThrow();
    expect(fs.existsSync(linked)).toBe(true);

    await removeGitWorktree(repo, linked, { force: true });
    expect(fs.existsSync(linked)).toBe(false);
    expect((await listGitWorktrees(repo)).map((e) => e.branch)).toEqual([
      'main',
    ]);
    // The branch survives; only the checkout is gone.
    // （日本語）ブランチは残る。消えるのはチェックアウト（作業ディレクトリ）だけ。
    expect(git(repo, 'branch', '--list', 'feat').trim()).toBe('feat');
  });

  it('force-removes a locked worktree', async () => {
    const repo = makeRepo();
    const linked = addWorktree(repo, 'locked', 'feat');
    git(repo, 'worktree', 'lock', linked);

    await expect(removeGitWorktree(repo, linked)).rejects.toThrow();
    await removeGitWorktree(repo, linked, { force: true });
    expect(fs.existsSync(linked)).toBe(false);
  });

  it('drops one stale registration without touching the others', async () => {
    const repo = makeRepo();
    const first = addWorktree(repo, 'gone-a', 'feat-a');
    const second = addWorktree(repo, 'gone-b', 'feat-b');
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });

    const before = await listGitWorktrees(repo);
    expect(before).toHaveLength(3);
    expect(before.slice(1).every((entry) => entry.prunable)).toBe(true);

    // No force: a directory that is already gone holds nothing to lose, so
    // git drops the registration on its own. Repository-wide prune would
    // have taken `gone-b` with it.
    // （日本語）force 無し: 既に消えたディレクトリには失うものが無いので、git は自分で登録を削除する。
    // リポジトリ全体の prune だと `gone-b` まで一緒に消してしまっていた。
    await removeGitWorktree(repo, first);
    const after = await listGitWorktrees(repo);
    expect(after.map((entry) => entry.path.endsWith('gone-b'))).toEqual([
      false,
      true,
    ]);
    expect(git(repo, 'branch', '--list', 'feat-a').trim()).toBe('feat-a');
  });

  it('rejects a registration whose directory outlived its gitfile', async () => {
    const repo = makeRepo();
    const linked = addWorktree(repo, 'orphan', 'feat');
    fs.writeFileSync(path.join(linked, 'kept.txt'), 'x\n');
    fs.rmSync(path.join(linked, '.git'));

    // git marks it prunable, but validates `<path>/.git` because the
    // directory is still there — at every force level.
    // （日本語）git は prunable と表示するが、ディレクトリがまだあるので `<path>/.git` を検証する — force の強さに関係なく拒否される。
    expect((await listGitWorktrees(repo))[1].prunable).toBeTruthy();
    await expect(removeGitWorktree(repo, linked)).rejects.toThrow();
    await expect(
      removeGitWorktree(repo, linked, { force: true }),
    ).rejects.toThrow();
  });
});

// 【補足】`git worktree prune`（リポジトリ全体の不要登録の掃除）のテスト。remove で消せない登録を消せるが
// ファイルは残すこと、ロック中のワークツリーは prune 対象にならないことを確認する。
describe('pruneGitWorktrees', () => {
  it('clears what remove cannot, and keeps the files on disk', async () => {
    const repo = makeRepo();
    const linked = addWorktree(repo, 'orphan', 'feat');
    fs.writeFileSync(path.join(linked, 'kept.txt'), 'x\n');
    fs.rmSync(path.join(linked, '.git'));

    await pruneGitWorktrees(repo);

    expect(await listGitWorktrees(repo)).toHaveLength(1);
    expect(fs.existsSync(path.join(linked, 'kept.txt'))).toBe(true);
  });

  it('leaves a locked worktree alone, and never marks one prunable', async () => {
    const repo = makeRepo();
    const locked = addWorktree(repo, 'locked', 'feat');
    git(repo, 'worktree', 'lock', locked, '--reason', 'busy');
    fs.rmSync(locked, { recursive: true, force: true });

    // A locked worktree is never marked prunable, even with its directory
    // gone, so `prunable` implies prune will clear it.
    // （日本語）ロック中のワークツリーはディレクトリが消えていても prunable にならない。つまり `prunable` なら
    // prune で確実に消える、という対応関係が成り立つ。
    const before = (await listGitWorktrees(repo))[1];
    expect(before.locked).toBe('busy');
    expect(before.prunable).toBeUndefined();

    await pruneGitWorktrees(repo);
    expect(await listGitWorktrees(repo)).toHaveLength(2);
  });
});

// 【補足】worktreeHoldsSubmodules は、ワークツリーのチェックアウト内に（削除すると失われる）初期化済みの
// サブモジュールのリポジトリがあるかを判定する。削除確認の警告に使われる。
describe('worktreeHoldsSubmodules', () => {
  it('ignores a submodule nobody checked out', async () => {
    const wt = addWorktree(repoWithSubmodule());

    // `git worktree add` does not initialise submodules, so nothing under
    // the new checkout has a repository of its own yet, and warning that one
    // would be deleted would be a warning about a loss that cannot happen.
    // （日本語）`git worktree add` はサブモジュールを初期化しないので、新しいチェックアウトの下にはまだ独自の
    // リポジトリが無い。それが削除されると警告するのは、起こり得ない損失についての警告になってしまう。
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');

    initSubmodules(wt);
    expect(await worktreeHoldsSubmodules(wt)).toBe('present');
  }, 30_000);
});

// 【補足】gitlink のパスにある `.git` が本物のリポジトリかどうかの判定（空ディレクトリやゴミファイルを
// リポジトリと見なさない）を検証する。
describe('worktreeHoldsSubmodules, on what a gitlink path holds', () => {
  it('does not call an empty or junk .git a repository', async () => {
    const wt = addWorktree(repoWithSubmodule());
    const dot = path.join(wt, 'sub', '.git');

    // git refuses these shapes too, but with a far more exact sentence than
    // "a nested repository would be deleted" — so do not say that first.
    // （日本語）git もこれらの形は拒否するが、「ネストしたリポジトリが削除される」よりずっと正確な文言で拒否する
    // — なので、こちらが先にそう言ってはならない。
    fs.mkdirSync(dot, { recursive: true });
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');
    fs.writeFileSync(path.join(dot, 'not-a-head'), 'x\n');
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');
    fs.rmSync(dot, { recursive: true });
    fs.writeFileSync(dot, 'nonsense\n');
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');

    fs.rmSync(dot);
    fakeGitDir(dot);
    expect(await worktreeHoldsSubmodules(wt)).toBe('present');
  }, 30_000);
});

// 【補足】インデックスが巨大・読めないパスを含むなど、素直に読めないケースでの判定を検証する。
// ls-files の出力をバッファに溜めず、ストリームで読む実装であることが前提。
describe('worktreeHoldsSubmodules, on an index it cannot hold', () => {
  it('reads a monorepo-sized index without giving up on it', async () => {
    const { repo, wt } = repoAndWorktree();
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    const blob = git(repo, 'rev-parse', 'HEAD:a.txt').trim();

    // Sorted last, so the whole index has to stream past before the answer.
    // （日本語）最後にソートされる位置に置くので、答えが出る前にインデックス全体をストリームで読み切る必要がある。
    gitlink(wt, 'zz-sub', head);
    fakeGitDir(path.join(wt, 'zz-sub', '.git'));

    // Entries only, no files: enough of them that a buffered read of
    // `ls-files --stage` would fail, which on this gate would read as
    // "nothing here to lose" and let the next click delete the repository.
    // （日本語）エントリだけでファイルは作らない: `ls-files --stage` をバッファで読むと失敗する件数にする。このゲートで
    // 失敗すると「失うものは何も無い」と読まれ、次のクリックでリポジトリが削除されてしまう。
    const rows: string[] = [];
    for (let i = 0; i < 160_000; i += 1) {
      rows.push(`100644 ${blob} 0\tfiller/${String(i).padStart(9, '0')}.txt`);
    }
    indexInfo(wt, `${rows.join('\n')}\n`, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const listed = execFileSync('git', ['ls-files', '--stage', '-z'], {
      cwd: wt,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    expect(listed.length).toBeGreaterThan(10 * 1024 * 1024);

    expect(await worktreeHoldsSubmodules(wt)).toBe('present');
  }, 60_000);

  it('says what it saw even after something it could not look at', async () => {
    const { repo, wt } = repoAndWorktree();
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    // Sorted first: a gitlink whose path is not UTF-8, so it cannot be
    // looked at. Sorted after it: one that plainly holds a repository.
    // （日本語）先頭にソートされるのはパスが UTF-8 でない gitlink で、中を見られない。その後ろには明らかに
    // リポジトリを持つ gitlink を置く。
    const rows = `160000 ${head} 0\ta\xff\n160000 ${head} 0\tz\n`;
    indexInfo(wt, Buffer.from(rows, 'latin1'));
    fakeGitDir(path.join(wt, 'z', '.git'), 'x');

    // One seen outweighs one unseen: the user is told there is a repository.
    // （日本語）見えた 1 つは見えない 1 つより重い: ユーザーにはリポジトリがあると伝える（'unknown' ではなく 'present'）。
    expect(await worktreeHoldsSubmodules(wt)).toBe('present');
  }, 20_000);

  it('says it cannot tell when a gitlink path is not UTF-8', async () => {
    const { repo, wt } = repoAndWorktree();
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    // git keeps a path as the bytes it is. Read as UTF-8 this one names a
    // different directory, so whatever is at the real one cannot be looked
    // at — which is not the same as having looked and found nothing.
    // （日本語）git はパスをバイト列のまま保持する。UTF-8 として読むと別のディレクトリ名になるので、本当の場所に
    // あるものは見られない — それは「見て何も無かった」とは違う（なので 'unknown'）。
    indexInfo(wt, Buffer.from(`160000 ${head} 0\tsub\xff\n`, 'latin1'));

    expect(await worktreeHoldsSubmodules(wt)).toBe('unknown');
  }, 20_000);

  // Windows has no FIFOs on disk; Git Bash's `mkfifo` makes an ordinary file
  // there, so this would pass without testing anything.
  // （日本語）Windows のディスク上には FIFO が無い。Git Bash の `mkfifo` はそこでは普通のファイルを作るので、
  // このテストは何も検証しないまま通ってしまう（だから win32 ではスキップ）。
  it.skipIf(process.platform === 'win32')(
    'will not wait on a gitlink whose .git never answers',
    async () => {
      const { repo, wt } = repoAndWorktree();
      gitlink(wt, 'sub', git(repo, 'rev-parse', 'HEAD').trim());
      mkdirp(wt, 'sub');
      // A FIFO blocks a reader until somebody writes, and nobody will. This
      // runs on the daemon's own thread, so waiting is every workspace and
      // every session waiting with it.
      // （日本語）FIFO は誰かが書き込むまで読み手をブロックし、誰も書き込まない。この処理は daemon 自身のスレッドで
      // 走るので、待つということはすべてのワークスペースとすべてのセッションが一緒に待たされることを意味する。
      // 【補足】Node.js はシングルスレッドのイベントループなので、同期的なブロックはサーバー全体を止めてしまう。
      execFileSync('mkfifo', [path.join(wt, 'sub', '.git')]);

      expect(await worktreeHoldsSubmodules(wt)).toBe('absent');
    },
    20_000,
  );
});

// 【補足】worktreeAdminHoldsModules は、管理ディレクトリ側（.git/worktrees/<name>/modules）にサブモジュールの
// リポジトリがあるかを判定する。git はワークツリー削除時にここも消すため、チェックアウト側とは別に確認する。
// 複数の管理エントリが同じワークツリーを指す、gitfile が別のエントリを指す等の「どのエントリが自分のものか」
// 曖昧なケースで、確信できなければ 'unknown' を返すことを多く検証している。
describe('worktreeAdminHoldsModules', () => {
  it('sees the repository the admin side keeps, initialised or not', async () => {
    const outer = repoWithSubmodule();
    const wt = addWorktree(outer);
    const plain = addWorktree(outer, 'plain', 'other');

    // Registered, but nothing has built a repository under it yet.
    // （日本語）登録はされているが、まだ誰もその下にリポジトリを作っていない。
    expect(await worktreeAdminHoldsModules(outer, wt)).toBe('absent');

    initSubmodules(wt);
    expect(await worktreeAdminHoldsModules(outer, wt)).toBe('present');
    // Answered about the worktree it was asked about: every admin entry of
    // this repository is in the same directory, and the one next door now
    // has a `modules` of its own to be confused with.
    // （日本語）問われたワークツリーについて答えている: このリポジトリの管理エントリはすべて同じディレクトリにあり、
    // 隣のエントリにも今や紛らわしい `modules` があるため。
    expect(await worktreeAdminHoldsModules(outer, plain)).toBe('absent');

    // `git submodule status` marks a deinitialised submodule with `-` and
    // says nothing more about it, but the repository it built is still under
    // the admin directory — and still goes with the worktree. This is the
    // whole reason the admin side is asked as well as the checkout.
    // （日本語）`git submodule status` は初期化解除（deinit）されたサブモジュールに `-` を付けるだけでそれ以上何も言わないが、
    // それが作ったリポジトリは管理ディレクトリの下にまだあり — ワークツリーと一緒に消える。チェックアウト側に加えて
    // 管理側にも問い合わせる理由はまさにこれ。
    git(wt, 'submodule', 'deinit', '-f', 'sub');
    expect(await worktreeHoldsSubmodules(wt)).toBe('absent');
    expect(await worktreeAdminHoldsModules(outer, wt)).toBe('present');
  }, 30_000);

  it('does not call a plain file a repository, and answers when it cannot look', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo, 'wt');

    fs.writeFileSync(path.join(admin, 'modules'), 'not a repository\n');
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');
    fs.rmSync(path.join(admin, 'modules'));

    // git refuses a removal on this directory merely existing, but an empty
    // one holds nothing to lose, and a confident sentence about a repository
    // that is not there is worse than git's own.
    // （日本語）git はこのディレクトリが存在するだけで削除を拒否するが、空なら失うものは無いし、そこに無い
    // リポジトリについて自信満々に言う文言は git 自身の文言より悪い。
    fs.mkdirSync(path.join(admin, 'modules'));
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');

    mkdirp(admin, 'modules', 'sub');
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('present');
  }, 20_000);

  it('answers about this worktree, not the entry its gitfile happens to name', async () => {
    const repo = makeRepo();
    const alpha = addWorktree(repo, 'alpha', 'a');
    const beta = addWorktree(repo, 'beta', 'b');

    // Renamed by hand rather than with `git worktree move`, which is an
    // ordinary mistake: beta's gitfile now names alpha's admin entry, while
    // the back-pointers still say which directory each entry was built for.
    // （日本語）`git worktree move` ではなく手でリネームした（よくある間違い）: beta の gitfile は今や alpha の管理エントリを
    // 指し、一方で逆ポインタは各エントリがどのディレクトリ用に作られたかを示したまま。
    fs.rmSync(beta, { recursive: true, force: true });
    fs.renameSync(alpha, beta);

    // Neither direction may be answered from the entry the gitfile names.
    // （日本語）どちらの向きでも、gitfile が指すエントリから答えてはならない。
    mkdirp(adminDir(repo, 'alpha'), 'modules', 'sub');
    expect(await worktreeAdminHoldsModules(repo, beta)).toBe('absent');

    fs.rmSync(adminDir(repo, 'alpha', 'modules'), { recursive: true });
    mkdirp(adminDir(repo, 'beta'), 'modules', 'sub');
    // beta's own entry still points at beta, so this one is attributed.
    // （日本語）beta 自身のエントリはまだ beta を指すので、こちらは beta のものと判定される。
    pointAt(adminDir(repo, 'beta', 'gitdir'), beta);
    expect(await worktreeAdminHoldsModules(repo, beta)).toBe('present');
  }, 20_000);

  // The fixture needs permission bits to bind: Windows ignores a
  // directory's mode bits, and root with its DAC capabilities bypasses them.
  // （日本語）このテスト環境は権限ビットが効く必要がある: Windows はディレクトリのモードビットを無視し、
  // root は DAC 権限（capabilities）でそれを迂回する。
  it.skipIf(!arePermissionBitsEnforced())(
    'never lets "cannot look" pass for "nothing is there"',
    async () => {
      const { repo, wt } = repoAndWorktree();
      const modules = adminDir(repo, 'wt', 'modules');
      mkdirp(modules, 'sub');

      fs.chmodSync(modules, 0o000);
      try {
        // git refuses the removal over this directory whether or not anyone
        // can list it, and the one thing that must not happen is a second
        // click that deletes it with nothing said — so the answer is that it
        // could not be told, which a caller cannot mistake for "nothing".
        // （日本語）git は誰がそれを一覧できるかに関係なくこのディレクトリを理由に削除を拒否する。絶対に起きてはならない
        // のは、2 回目のクリックで何も言われずに削除されること — なので答えは「判断できなかった」（'unknown'）であり、
        // 呼び出し側がそれを「何も無い」と取り違えることはない。
        expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
      } finally {
        fs.chmodSync(modules, 0o755);
      }
    },
    20_000,
  );

  // A relative link loop needs the symlink privilege on Windows. Measured on
  // windows-2022.
  // （日本語）相対リンクのループを作るには Windows ではシンボリックリンク権限が必要。windows-2022 で確認。
  it.skipIf(process.platform === 'win32')(
    'never lets a link loop pass for "nothing is there"',
    async () => {
      const { repo, wt } = repoAndWorktree();
      const modules = adminDir(repo, 'wt', 'modules');

      // A loop is not "nothing is there".
      // （日本語）ループは「何も無い」ではない。
      fs.symlinkSync('modules', modules);
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
    },
    20_000,
  );

  it('answers for any admin entry that points here, not just the first', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo);
    // A stale duplicate sorting first, claiming the same worktree and
    // holding nothing: answering from it would miss the one behind it.
    // （日本語）先頭にソートされる古い重複エントリが同じワークツリーを名乗り、何も持っていない: それで答えると
    // 後ろにある本物を見逃してしまう。
    mkdirp(admin, 'a-ghost');
    pointAt(path.join(admin, 'a-ghost', 'gitdir'), wt);
    mkdirp(admin, 'wt', 'modules', 'sub');
    fs.rmSync(path.join(wt, '.git'));

    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('present');
  }, 20_000);

  it('stays unsure when a second entry names the same worktree', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo);
    // The worktree's own entry: a pointer this will not read, and a
    // repository inside it.
    // （日本語）ワークツリー自身のエントリ: この実装が読まないポインタと、その中のリポジトリ。
    linkPointer(repo, path.join(admin, 'wt'), wt);
    mkdirp(admin, 'wt', 'modules', 'sub');
    // A second entry naming the same path, readable and empty.
    // （日本語）同じパスを名乗る 2 つ目のエントリ。読めるが空。
    fs.mkdirSync(path.join(admin, 'copy'));
    pointAt(path.join(admin, 'copy', 'gitdir'), wt);
    // No checkout left to say which entry is its own: git picks by
    // directory order, and the unreadable one may be the pick.
    // （日本語）どのエントリが自分のものかを示すチェックアウトがもう無い: git はディレクトリ順で選ぶので、
    // 読めない方が選ばれる可能性がある（だから 'unknown'）。
    fs.rmSync(wt, { recursive: true, force: true });

    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
  }, 20_000);

  describe('reading the worktree’s own gitfile to settle a doubt', () => {
    // A doubt to settle: entry `u` names this worktree through a pointer
    // this will not read, and holds a repository. The worktree's own entry
    // is readable and empty. Only the gitfile says which one git uses.
    // （日本語）解消すべき疑い: エントリ `u` はこの実装が読まないポインタ経由でこのワークツリーを名乗り、リポジトリを
    // 持つ。ワークツリー自身のエントリは読めて空。git がどちらを使うかを示すのは gitfile だけ。
    // 【補足】以下の it は、gitfile を信頼してよい場合（疑いを解消 = 'absent'）と、信頼できない場合
    // （リンク・サイズ超過・FIFO 等 = 'unknown' のまま）を検証する。
    const setUp = () => {
      const { repo, wt } = repoAndWorktree();
      const admin = adminDir(repo);
      mkdirp(admin, 'u', 'modules', 'sub');
      linkPointer(repo, path.join(admin, 'u'), wt);
      const gitfile = fs.readFileSync(path.join(wt, '.git'), 'utf8');
      return { repo, wt, admin, gitfile };
    };

    it('settles it when the gitfile names the entry that was read', async () => {
      const { repo, wt } = setUp();
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');
    });

    it('resolves a relative gitfile against the real worktree directory', async () => {
      const { repo, wt, admin } = setUp();
      // Written as git writes it under `worktree.useRelativePaths`, and
      // reached through a link at a different depth: resolving against the
      // spelling rather than the directory would name somewhere else.
      // （日本語）git が `worktree.useRelativePaths` のもとで書く形で書き、深さの異なるリンク経由でアクセスする:
      // ディレクトリの実体ではなく見かけのパス表記を基準に解決すると、別の場所を指してしまう。
      fs.writeFileSync(
        path.join(wt, '.git'),
        `gitdir: ${path.relative(wt, path.join(admin, 'wt'))}\n`,
      );
      const alias = path.join(path.dirname(repo), 'deeper', 'alias');
      fs.mkdirSync(path.dirname(alias));
      fs.symlinkSync(wt, alias);
      expect(await worktreeAdminHoldsModules(repo, alias)).toBe('absent');
    });

    it('keeps it when the gitfile is a link, however right its content', async () => {
      const { repo, wt, gitfile } = setUp();
      const copy = path.join(path.dirname(repo), 'gitfile-copy');
      fs.writeFileSync(copy, gitfile);
      fs.rmSync(path.join(wt, '.git'));
      fs.symlinkSync(copy, path.join(wt, '.git'));
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
    });

    it('keeps it when the gitfile runs past the bound, however it begins', async () => {
      const { repo, wt, gitfile } = setUp();
      fs.writeFileSync(path.join(wt, '.git'), gitfile + ' '.repeat(9000));
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
    });

    // Windows has no FIFOs on disk; Git Bash's `mkfifo` makes a plain file.
    // （日本語）Windows のディスク上には FIFO が無い。Git Bash の `mkfifo` はただのファイルを作る。
    it.skipIf(process.platform === 'win32')(
      'keeps it, without waiting, when the gitfile is a FIFO',
      async () => {
        const { repo, wt } = setUp();
        fs.rmSync(path.join(wt, '.git'));
        execFileSync('mkfifo', [path.join(wt, '.git')]);
        expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
      },
      20_000,
    );

    // POSIX fixture: Windows ignores a directory's mode bits.
    // （日本語）POSIX 用のテスト環境: Windows はディレクトリのモードビットを無視する。
    it.skipIf(process.platform === 'win32')(
      'keeps it when the unreadable entry cannot even be looked into',
      async () => {
        const { repo, wt, admin } = setUp();
        // Its gitfile gone, the worktree cannot settle anything; and the
        // entry that might be its own will not show what it holds.
        // （日本語）gitfile が無くなったワークツリーは何も解消できない。しかも自分のものかもしれないエントリは
        // 中身を見せてくれない。
        fs.rmSync(path.join(wt, '.git'));
        fs.chmodSync(path.join(admin, 'u'), 0o000);
        try {
          expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
        } finally {
          fs.chmodSync(path.join(admin, 'u'), 0o755);
        }
      },
      20_000,
    );
  });

  it('only doubts where an unreadable entry might hold a repository', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo, 'wt');
    linkPointer(repo, admin, wt);
    fs.rmSync(path.join(wt, '.git'));

    // Unattributable, but holding nothing: there is nothing to be unsure of.
    // （日本語）誰のものか判定できないが何も持っていない: 迷う必要は無い（'absent'）。
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');
    // Holding something: now it may be this worktree's repository.
    // （日本語）何かを持っている: 今度はこのワークツリーのリポジトリかもしれない（'unknown'）。
    mkdirp(admin, 'modules', 'sub');
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
  }, 20_000);

  it('answers present when any entry naming this worktree holds one', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo);
    // Two readable entries for one path, sorted so the one holding the
    // repository comes first and an empty one after it.
    // （日本語）1 つのパスに読めるエントリが 2 つ。リポジトリを持つ方が先、空の方が後にソートされるようにする。
    mkdirp(admin, 'a-first', 'modules', 'sub');
    pointAt(path.join(admin, 'a-first', 'gitdir'), wt);
    fs.mkdirSync(path.join(admin, 'z-last'));
    pointAt(path.join(admin, 'z-last', 'gitdir'), wt);

    // A later empty match does not take back what an earlier one found.
    // （日本語）後から見つかった空のエントリが、先に見つかったものを取り消すことはない。
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('present');
  }, 20_000);

  it('is not made unsure by an entry that belongs to somebody else', async () => {
    const repo = makeRepo();
    const a = addWorktree(repo, 'a', 'a');
    const b = addWorktree(repo, 'b', 'b');
    // b's pointer is a link this will not read, and b holds a repository.
    // （日本語）b のポインタはこの実装が読まないリンクで、b はリポジトリを持つ。
    linkPointer(repo, adminDir(repo, 'b'), b);
    mkdirp(adminDir(repo, 'b'), 'modules', 'x');

    // a's own entry is found and readable, so b's is b's: a clean worktree
    // is not refused over a doubt about a different one.
    // （日本語）a 自身のエントリは見つかり読めるので、b のものは b のもの: 別のワークツリーについての疑いで、
    // きれいなワークツリーが拒否されることはない。
    expect(await worktreeAdminHoldsModules(repo, a)).toBe('absent');
    // And b itself, whose own entry is the unreadable one, stays in doubt.
    // （日本語）そして b 自身は、自分のエントリが読めないものなので疑いが残る（'unknown'）。
    expect(await worktreeAdminHoldsModules(repo, b)).toBe('unknown');
  }, 20_000);

  // The fixtures need permission bits to bind: Windows ignores a directory's
  // mode bits, and root with its DAC capabilities bypasses them.
  // （日本語）このテスト環境は権限ビットが効く必要がある: Windows はディレクトリのモードビットを無視し、
  // root は DAC 権限でそれを迂回する。
  it.skipIf(!arePermissionBitsEnforced())(
    'says it cannot tell wherever it could not look',
    async () => {
      const { repo, wt } = repoAndWorktree();
      const admin = adminDir(repo);

      // The admin directory itself cannot be listed.
      // （日本語）管理ディレクトリ自体を一覧できない。
      fs.chmodSync(admin, 0o000);
      try {
        expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
      } finally {
        fs.chmodSync(admin, 0o755);
      }

      // A gitlink whose `.git` directory cannot be looked into for HEAD.
      // （日本語）`.git` ディレクトリの中の HEAD を見られない gitlink。
      gitlink(wt, 'sub', git(repo, 'rev-parse', 'HEAD').trim());
      const dot = path.join(wt, 'sub', '.git');
      fakeGitDir(dot);
      fs.chmodSync(dot, 0o000);
      try {
        expect(await worktreeHoldsSubmodules(wt)).toBe('unknown');
      } finally {
        fs.chmodSync(dot, 0o755);
      }
    },
    20_000,
  );

  // Windows needs a privilege to make a link. Measured on windows-2022.
  // （日本語）Windows ではリンクを作るのに特権が必要。windows-2022 で確認。
  it.skipIf(process.platform === 'win32')(
    'says it cannot tell from a `.git` it will not read',
    async () => {
      const { repo, wt } = repoAndWorktree();
      gitlink(wt, 'sub', git(repo, 'rev-parse', 'HEAD').trim());
      mkdirp(wt, 'sub');
      const dot = path.join(wt, 'sub', '.git');

      // A `.git` file that is a link, which this will not open.
      // （日本語）リンクになっている `.git` ファイル。この実装はそれを開かない。
      const target = path.join(path.dirname(repo), 'gitfile');
      fs.writeFileSync(target, 'gitdir: /somewhere\n');
      fs.symlinkSync(target, dot);
      expect(await worktreeHoldsSubmodules(wt)).toBe('unknown');

      // A `.git` file far longer than any pointer git writes.
      // （日本語）git が書くどのポインタよりもはるかに長い `.git` ファイル（読み取り上限を超えるので 'unknown'）。
      fs.rmSync(dot);
      fs.writeFileSync(dot, `gitdir: /x${' '.repeat(9000)}\n`);
      expect(await worktreeHoldsSubmodules(wt)).toBe('unknown');
    },
    20_000,
  );

  // Windows has no FIFOs on disk; Git Bash's `mkfifo` makes an ordinary file
  // there (measured on windows-2022), so this fixture means nothing on it.
  // （日本語）Windows のディスク上には FIFO が無い。Git Bash の `mkfifo` はそこでは普通のファイルを作る（windows-2022 で確認）
  // ので、このテスト環境は Windows では意味を持たない。
  it.skipIf(process.platform === 'win32')(
    'does not wait on a back-pointer that never ends',
    async () => {
      const { repo, wt } = repoAndWorktree();
      const admin = adminDir(repo, 'wt');
      mkdirp(admin, 'modules', 'sub');
      fs.rmSync(path.join(wt, '.git'));
      // Nor wait on one that never ends: a FIFO blocks a reader until somebody
      // writes, and this is a removal request's own thread. Not waiting is not
      // the same as having looked, so this too is an answer of "cannot tell".
      // （日本語）終わらない逆ポインタも待たない: FIFO は誰かが書き込むまで読み手をブロックし、ここは削除リクエスト自身の
      // スレッド。待たないことは「見た」ことと同じではないので、これも「判断できない」（'unknown'）という答えになる。
      fs.rmSync(path.join(admin, 'gitdir'));
      execFileSync('mkfifo', [path.join(admin, 'gitdir')]);
      expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');
    },
    20_000,
  );

  it('falls back to the back-pointer, and will not follow a link to one', async () => {
    const { repo, wt } = repoAndWorktree();
    const admin = adminDir(repo, 'wt');
    mkdirp(admin, 'modules', 'sub');

    // With no gitfile there is nothing in the worktree to name its own admin
    // entry, so the back-pointers are read instead — which is the shape this
    // exists for, since git deletes that admin directory without a word once
    // the checkout is gone.
    // （日本語）gitfile が無いと、ワークツリー内に自分の管理エントリを示すものが無いので、代わりに逆ポインタを読む —
    // これこそこの処理が存在する理由の形。チェックアウトが消えると、git はその管理ディレクトリを何も言わずに削除するから。
    fs.rmSync(path.join(wt, '.git'));
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('present');

    // And read without following a symlink: what a link points at is chosen
    // by whatever wrote it, and the same reader authorises a prune. But git
    // does follow it, so this entry may be the very one git listed the
    // worktree through — and it holds a repository. An entry that cannot be
    // attributed and holds one is one that cannot be ruled out.
    //
    // 日本語
    // そしてシンボリックリンクはたどらずに読む: リンクの指す先はそれを書いた誰かが自由に選べるし、同じ読み取り処理が
    // prune の許可にも使われる。しかし git はリンクをたどるので、このエントリこそ git がワークツリーを一覧した経路で
    // ある可能性がある — しかもリポジトリを持っている。誰のものか判定できず、かつリポジトリを持つエントリは、
    // 除外できないエントリ（'unknown'）。
    linkPointer(repo, admin, wt);
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('unknown');

    // And an entry with no pointer at all is not one git listed anything
    // through, so it is not this worktree's however much it holds.
    // （日本語）そしてポインタがまったく無いエントリは git が何かを一覧する経路ではないので、どれだけ中身があっても
    // このワークツリーのものではない（'absent'）。
    fs.rmSync(path.join(admin, 'gitdir'));
    expect(await worktreeAdminHoldsModules(repo, wt)).toBe('absent');
  }, 20_000);
});

// 【補足】realpathOrSelf はシンボリックリンクを解決しつつ呼び出し側の綴り（大文字小文字）を保つ。
// realpathOnDiskOrSelf はディスク上の実際の綴り（fs.realpathSync.native）を返す。大文字小文字を区別しない
// ボリューム（macOS/Windows の既定）で「同じ場所か」を比較するために両者を使い分ける。
// どちらもパスが存在しなければ path.resolve した値を返す（例外を投げない）。
describe('realpathOrSelf / realpathOnDiskOrSelf', () => {
  it('keeps the caller’s spelling, and can ask the disk for its own', () => {
    const root = fs.realpathSync(tmpDir('qwen-rp-'));
    fs.mkdirSync(path.join(root, 'MiXeD'));
    const asked = path.join(root, 'mixed');
    // One directory under two spellings only where the volume folds case;
    // where it does not, `mixed` is simply not there and both answer alike.
    // （日本語）大文字小文字を同一視するボリュームでだけ、1 つのディレクトリが 2 通りの綴りになる。同一視しない
    // ボリュームでは `mixed` は単に存在せず、両者は同じ答えを返す。
    const folds = fs.existsSync(asked);

    // git records the spelling it was given, so a comparison against git's
    // own listing has to keep the caller's.
    // （日本語）git は与えられた綴りをそのまま記録するので、git 自身の一覧と比較するには呼び出し側の綴りを保つ必要がある。
    expect(realpathOrSelf(asked)).toBe(asked);
    // Deciding whether two paths are the same place is the other question.
    // （日本語）2 つのパスが同じ場所かを判断するのは、もう一方の関数の役目。
    expect(realpathOnDiskOrSelf(asked)).toBe(
      folds ? path.join(root, 'MiXeD') : asked,
    );
  });

  it('asks the platform for one spelling and not the other', () => {
    // Where the volume does not fold case the two answer alike for every
    // real path, so which one asks the platform is only visible by asking
    // it something distinctive — and a helper that quietly became the other
    // would leave every gate that compares a daemon-held path with a
    // git-recorded one blind to case on the volumes where it matters.
    //
    // 日本語
    // 大文字小文字を同一視しないボリュームでは、実在するどのパスでも両者は同じ答えを返すので、どちらがプラットフォームに
    // 問い合わせるかは特徴的な値を返させて初めて見える — もしヘルパーが黙ってもう一方の実装に変わってしまうと、
    // daemon が持つパスと git が記録したパスを比較するすべてのゲートが、それが重要なボリュームで大文字小文字を
    // 見落とすことになる。
    // 【補足】vi.spyOn で fs.realpathSync.native をスタブ化し、realpathOnDiskOrSelf だけがそれを使うことを確認する。
    const root = fs.realpathSync(tmpDir('qwen-rp-'));
    const onDisk = vi
      .spyOn(fs.realpathSync, 'native')
      .mockReturnValue('/as/the/disk/Spells/It');
    try {
      expect(realpathOnDiskOrSelf(root)).toBe('/as/the/disk/Spells/It');
      expect(realpathOrSelf(root)).toBe(root);
    } finally {
      onDisk.mockRestore();
    }
  });

  it('answers for a path that is not there at all', () => {
    const gone = path.join(os.tmpdir(), 'qwen-rp-missing', 'x');
    expect(realpathOrSelf(gone)).toBe(path.resolve(gone));
    expect(realpathOnDiskOrSelf(gone)).toBe(path.resolve(gone));
  });
});

// 【補足】dryRunGitWorktreePrune は `git worktree prune --dry-run -v` を実行し、prune が消す管理エントリの id と、
// それが属するワークツリーのパス（判定できなければ null）を返す。ルートは「消すつもりのワークツリー以外も
// prune で消えてしまうか」をこれで確認してから prune を許可する。テストは、ゴミファイルは数えない一方、
// リンク・読めない名前・不正なポインタは「誰のものか不明（null）」として必ず数えることを検証する。
describe('dryRunGitWorktreePrune', () => {
  it('names what prune would take, and the worktree each entry belongs to', async () => {
    const repo = makeRepo();
    addWorktree(repo, 'kept', 'keep');
    const stale = addWorktree(repo, 'stale', 'go');
    expect(await dryRunGitWorktreePrune(repo)).toEqual([]);

    fs.rmSync(path.join(stale, '.git'));
    // Litter prune names as well: neither holds a registration, a HEAD or a
    // reflog, so counting them would fail a removal over something that is
    // not a worktree at all.
    // （日本語）prune はゴミも名指しする: どちらも登録・HEAD・reflog を持たないので、それを数えるとワークツリーですら
    // ないもののせいで削除が失敗してしまう。
    fs.writeFileSync(path.join(adminDir(repo), '.DS_Store'), '');
    fs.mkdirSync(path.join(adminDir(repo), 'leftover'));

    expect(await dryRunGitWorktreePrune(repo)).toEqual([
      { id: 'stale', worktreePath: fs.realpathSync(stale) },
    ]);
  }, 20_000);

  it('counts any link in the admin directory against the prune', async () => {
    const repo = makeRepo();
    const stale = path.join(path.dirname(repo), 'stale');
    git(repo, 'worktree', 'add', '-q', stale, '-b', 'go');
    fs.rmSync(path.join(stale, '.git'));
    // A stray file is litter: prune names it, and nothing is behind it.
    // （日本語）迷い込んだファイルはゴミ: prune はそれを名指しするが、その裏には何も無い。
    fs.writeFileSync(path.join(adminDir(repo), '.DS_Store'), '');
    // A link is not litter even where it leads nowhere today: what it leads
    // to is only known at this moment, the prune runs after it, and a
    // directory made at its target in between is one prune would empty.
    // （日本語）リンクは今はどこも指していなくてもゴミではない: 指す先が分かるのはこの瞬間だけで、prune はその後に
    // 走る。その間にリンク先へ作られたディレクトリは prune が空にしてしまう。
    fs.symlinkSync(
      path.join(repo, 'nowhere'),
      path.join(adminDir(repo), 'dangling'),
    );

    // git announces in readdir() order, not by name, so which of the two
    // comes first is a filesystem property, not a contract: on a filesystem
    // whose hash puts `stale` ahead of `dangling`, the same two entries come
    // back reversed. The set and each entry's attribution are what this
    // protects, so the order is normalised away rather than pinned.
    //
    // 日本語
    // git は名前順ではなく readdir() の順で報告するので、2 つのどちらが先かはファイルシステムの性質であって契約ではない:
    // ハッシュで `stale` が `dangling` より前に来るファイルシステムでは、同じ 2 エントリが逆順で返る。このテストが
    // 守るのは集合と各エントリの帰属なので、順序は固定せずソートで正規化する。
    expect(
      (await dryRunGitWorktreePrune(repo)).sort((a, b) =>
        String(a.id).localeCompare(String(b.id)),
      ),
    ).toEqual([
      { id: 'dangling', worktreePath: null },
      { id: 'stale', worktreePath: fs.realpathSync(stale) },
    ]);
  }, 20_000);

  it('never lets a link in the admin directory authorise a prune', async () => {
    const { repo, wt } = repoAndWorktree();
    fs.rmSync(wt, { recursive: true, force: true });
    // A directory outside the repository, holding a pointer that names the
    // very worktree being removed. Prune follows the link and empties it;
    // the pointer must not be what says that is the entry asked about.
    // （日本語）リポジトリの外のディレクトリに、まさに削除しようとしているワークツリーを指すポインタを置く。prune は
    // リンクをたどってそれを空にする: そのポインタを根拠に「問われたエントリだ」と判断してはならない（null にする）。
    const outside = tmpDir('qwen-outside-');
    pointAt(path.join(outside, 'gitdir'), wt);
    fs.writeFileSync(path.join(outside, 'precious.txt'), 'keep\n');
    fs.rmSync(adminDir(repo, 'wt'), { recursive: true });
    fs.symlinkSync(outside, adminDir(repo, 'wt'));

    const report = await dryRunGitWorktreePrune(repo);
    expect(report).toEqual([{ id: 'wt', worktreePath: null }]);
  }, 20_000);

  it('sees a registration the listing cannot show', async () => {
    const { repo } = repoAndWorktree();
    fs.rmSync(adminDir(repo, 'wt', 'gitdir'));

    // Absent from `git worktree list` — it cannot be locked either — and
    // dropped by prune all the same, which is why this asks git rather than
    // reading the listing.
    // （日本語）`git worktree list` には出てこない — ロックもできない — のに prune では同じように消される。だからこの処理は
    // 一覧を読むのではなく git（dry-run）に問い合わせる。
    expect((await listGitWorktrees(repo)).map((e) => e.isMain)).toEqual([true]);
    expect(await dryRunGitWorktreePrune(repo)).toEqual([
      { id: 'wt', worktreePath: null },
    ]);
  }, 20_000);

  // A newline is not allowed in a Windows file name (EINVAL on windows-2022),
  // so this admin directory cannot exist there.
  // （日本語）Windows のファイル名には改行を使えない（windows-2022 で EINVAL）ので、この管理ディレクトリはそこでは作れない。
  it.skipIf(process.platform === 'win32')(
    'does not let an unreadable name hide a registration',
    async () => {
      const repo = makeRepo();
      const target = addWorktree(repo, 'target', 'go');
      fs.rmSync(path.join(target, '.git'));

      // The admin directory belongs to the repository, and git writes whatever
      // name is there into a `-v` line verbatim. A name holding a newline
      // splits that line in two, and neither half parses — so a line-by-line
      // reader loses the registration entirely and answers that the only thing
      // prune would take is the one that was asked for. It is not: prune takes
      // this one too, with the HEAD and reflog that may be the last anchor for
      // its commits.
      //
      // 日本語
      // 管理ディレクトリはリポジトリのもので、git はそこにある名前を何であれ `-v` の行にそのまま書く。改行を含む名前は
      // その行を 2 つに分け、どちらの半分も解析できない — そのため行単位の読み取りはこの登録を完全に見失い、
      // prune が消すのは問われたものだけだと答えてしまう。実際はそうではない: prune はこれも、そのコミットの最後の
      // 拠り所かもしれない HEAD と reflog ごと消してしまう。
      const ghost = adminDir(repo, 'ghost\nsecond-line');
      fs.mkdirSync(ghost);
      fs.writeFileSync(path.join(ghost, 'HEAD'), 'ref: refs/heads/ghost\n');

      const report = await dryRunGitWorktreePrune(repo);
      expect(report).toHaveLength(2);
      // Named or not, it is counted — which is what makes a caller refuse.
      // （日本語）名前が分かってもいなくても数えられる — それが呼び出し側に拒否させる根拠になる。
      expect(report.filter((one) => one.id === null)).toEqual([
        { id: null, worktreePath: null },
      ]);
    },
    20_000,
  );

  // `:` is reserved in Windows file names, so this admin directory cannot
  // exist there.
  // （日本語）`:` は Windows のファイル名で予約されているので、この管理ディレクトリはそこでは作れない。
  it.skipIf(process.platform === 'win32')(
    'reads a name git would not have chosen itself',
    async () => {
      const { repo, wt } = repoAndWorktree();
      // git sanitises the id it derives from a basename, but the admin
      // directory belongs to the repository. The reason follows a `: `, so the
      // id is everything before that — cut at the first colon instead, this
      // would name a directory that is not there.
      // （日本語）git はベース名から導く id をサニタイズするが、管理ディレクトリはリポジトリのもの。理由は `: ` の後に続くので、
      // id はその前のすべて — 最初のコロンで切ってしまうと、存在しないディレクトリを指すことになる。
      const odd = adminDir(repo, 'co: lon');
      fs.renameSync(adminDir(repo, 'wt'), odd);
      fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${odd}\n`);
      const gone = path.join(path.dirname(repo), 'gone');
      fs.renameSync(wt, gone);
      fs.rmSync(gone, { recursive: true, force: true });

      expect(await dryRunGitWorktreePrune(repo)).toEqual([
        {
          id: 'co: lon',
          worktreePath: fs.realpathSync(path.dirname(wt)) + path.sep + 'wt',
        },
      ]);
    },
    20_000,
  );

  it('reads a relative back-pointer against the entry that holds it', async () => {
    const repo = makeRepo();
    const wt = path.join(repo, 'nested', 'wt');
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'side');
    // git writes a relative pointer under `worktree.useRelativePaths`, and
    // resolving it against the process's own directory would name whatever
    // happens to sit there.
    // （日本語）git は `worktree.useRelativePaths` のもとで相対ポインタを書く。それをプロセス自身のカレントディレクトリ基準で
    // 解決すると、たまたまそこにある何かを指してしまう（ポインタを持つエントリ基準で解決する必要がある）。
    const entry = adminDir(repo, 'wt');
    fs.writeFileSync(
      path.join(entry, 'gitdir'),
      `${path.relative(entry, path.join(wt, '.git'))}\n`,
    );
    fs.rmSync(wt, { recursive: true, force: true });

    expect(await dryRunGitWorktreePrune(repo)).toEqual([
      {
        id: 'wt',
        worktreePath:
          fs.realpathSync(path.join(repo, 'nested')) + path.sep + 'wt',
      },
    ]);
  }, 20_000);

  // git for Windows does not announce an entry whose pointer is only
  // whitespace (measured on windows-2022: nothing to prune, nothing to
  // parse), so there is no report here to read.
  // （日本語）git for Windows は、ポインタが空白だけのエントリを報告しない（windows-2022 で確認: prune するものも解析するものも
  // 無い）ので、ここで読むべき報告が無い。
  it.skipIf(process.platform === 'win32')(
    'will not read a pointer that says nothing',
    async () => {
      const { repo, wt } = repoAndWorktree();
      fs.rmSync(wt, { recursive: true, force: true });
      // Trailing whitespace is git's line ending, not part of the path; a
      // pointer that is nothing but whitespace would otherwise resolve to the
      // admin directory holding it.
      // （日本語）末尾の空白は git の行末であってパスの一部ではない。空白だけのポインタは、そうしないと
      // それを持つ管理ディレクトリ自身に解決されてしまう。
      fs.writeFileSync(adminDir(repo, 'wt', 'gitdir'), '  \n');

      expect(await dryRunGitWorktreePrune(repo)).toEqual([
        { id: 'wt', worktreePath: null },
      ]);
    },
    20_000,
  );

  it('will not read a pointer too long to be one', async () => {
    const { repo, wt } = repoAndWorktree();
    fs.rmSync(wt, { recursive: true, force: true });
    // Reading a prefix would hand back the parent of a cut-off path — a real
    // directory that was never meant, which a caller would then authorise a
    // prune against.
    // （日本語）先頭部分だけを読むと、切り詰められたパスの親 — 意図されていない実在のディレクトリ — を返してしまい、
    // 呼び出し側はそれに対して prune を許可してしまう。
    fs.writeFileSync(
      adminDir(repo, 'wt', 'gitdir'),
      `${path.join(wt, '.git')}${' '.repeat(9000)}\n`,
    );

    expect(await dryRunGitWorktreePrune(repo)).toEqual([
      { id: 'wt', worktreePath: null },
    ]);
  }, 20_000);
});
