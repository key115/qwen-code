/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】このファイルの役割: ./gitDirect.ts（`git` を起動せず `.git/HEAD` 等を直接読んで
// ブランチ名を解決するユーティリティ）のユニットテスト。
// - 実際に一時ディレクトリへ「偽の .git」を作り、本物のファイルシステムで読み取りを検証する。
// - ref 名の検証（isValidRefName）、SHA 形式の検証（isValidGitSha）、HEAD の解析（readGitHead）、
//   ブランチ名の解決とキャッシュ（resolveBranchName）、reflog 監視の共有（watchRepoBranch）を扱う。
// - 本体の呼び出し元は packages/cli/src/ui/hooks/useGitBranchName.ts（ステータスラインのブランチ表示）など。
//   ステータスラインに表示される文字列なので、改ざんされた HEAD による端末エスケープ注入や
//   シンボリックリンク経由のリポジトリ外読み取りを防ぐ「セキュリティ系」のテストが多い。

// Keep the real filesystem (so resolution/HEAD parsing read real temp repos),
// but replace fs.watch with a spy so the shared-watcher logic is observable.
//
// 日本語
// ファイルシステムは本物のまま使い（一時リポジトリの解決・HEAD 解析を実際に読ませるため）、
// fs.watch だけをスパイ（vi.fn()）に差し替えて、watcher 共有ロジックの動きを観測できるようにする。
// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より前に実行される。
// importOriginal で本物の node:fs を取り出し、watch だけ上書きした「部分モック」を返している。
// `default: actual` は `import fs from 'node:fs'`（default import）経由の利用にも本物を返すため。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, default: actual, watch: vi.fn() };
});

import {
  isValidRefName,
  isValidGitSha,
  readGitHead,
  resolveBranchName,
  watchRepoBranch,
  clearGitDirCache,
} from './gitDirect.js';

// 【補足】fs.watch は上の vi.mock で vi.fn() に置き換わっているので、Mock 型として扱う。
// `as unknown as Mock` は TypeScript の二段キャスト（直接キャストできない型同士を変換する常套句）。
const watchMock = fs.watch as unknown as Mock;

// 【補足】テストで作った一時ディレクトリの一覧。afterEach でまとめて削除する。
const tmpRoots: string[] = [];

// A real git dir carries an object store; isRealGitDir requires objects/ + refs/.
// 本物の git ディレクトリにはオブジェクトストアがある。isRealGitDir は objects/ と refs/ の存在を要求する。
// 【補足】HEAD だけ置いた偽の .git を「本物」と誤認しないための判定に合わせ、最低限の構造を作るヘルパー。
async function writeGitDir(gitDir: string, head: string): Promise<void> {
  await fsp.mkdir(path.join(gitDir, 'objects'), { recursive: true });
  await fsp.mkdir(path.join(gitDir, 'refs'), { recursive: true });
  await fsp.writeFile(path.join(gitDir, 'HEAD'), head);
}

// 【補足】一時ディレクトリに最小限の Git リポジトリを作る。
// - head: .git/HEAD の内容（既定は main ブランチを指す）。
// - withReflog: .git/logs/HEAD（reflog）を作るか。watchRepoBranch はこのファイルを監視するため、
//   reflog の有無で監視の挙動が変わる（コミット前の新規リポジトリには reflog がない）。
async function makeRepo({
  head = 'ref: refs/heads/main\n',
  withReflog = true,
}: { head?: string; withReflog?: boolean } = {}): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-gitdirect-'));
  tmpRoots.push(dir);
  await writeGitDir(path.join(dir, '.git'), head);
  if (withReflog) {
    await fsp.mkdir(path.join(dir, '.git', 'logs'), { recursive: true });
    await fsp.writeFile(path.join(dir, '.git', 'logs', 'HEAD'), 'reflog\n');
  }
  return dir;
}

// 【補足】.git を持たない空の一時ディレクトリを作る（「リポジトリ外」のケース用。git の bare リポジトリの意味ではない）。
async function makeBareDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-nogit-'));
  tmpRoots.push(dir);
  return dir;
}

// A bare dir whose `.git` is a FILE pointing at `gitDir`.
// `.git` が「ファイル」で、`gitDir` を指している空ディレクトリを作る。
// 【補足】git worktree やサブモジュールでは `.git` がディレクトリでなく `gitdir: <パス>` と書かれた
// ファイルになる。このポインタを悪用してリポジトリ外を読ませる攻撃の検証にも使う。
async function makeGitdirPointer(gitDir: string): Promise<string> {
  const dir = await makeBareDir();
  await fsp.writeFile(path.join(dir, '.git'), `gitdir: ${gitDir}\n`);
  return dir;
}

// 【補足】テスト間で状態が漏れないよう、モジュール内の gitDir キャッシュと watcher、
// fs.watch モックの呼び出し履歴、一時ディレクトリをすべて片付ける。
// `tmpRoots.splice(0)` は配列を空にしつつ取り出した要素を返すので、ループ後に一覧も空になる。
afterEach(async () => {
  clearGitDirCache();
  watchMock.mockReset();
  for (const dir of tmpRoots.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

// 【補足】isValidRefName: HEAD から読んだブランチ名を信用してよいかの判定。
// `git` を経由しないため git 自身の検証が働かず、手書き・改ざんされた HEAD の値がそのまま
// ステータスラインに出る恐れがある。git の ref 名規則（git check-ref-format）に加え、
// 端末制御文字・Unicode のなりすまし文字も拒否することを確認する。
// it.each は配列の各要素で同じテストを繰り返す（JUnit の @ParameterizedTest に相当）。
// `%s` / `%j` はテスト名に値を埋め込む書式（%j は JSON 表記で制御文字も見える）。
describe('isValidRefName', () => {
  // 【補足】受理されるべき正当なブランチ名の例。
  it.each([
    'main',
    'feature/foo',
    'release/2.0',
    'v1.2.3',
    'fix-123',
    'a_b',
    `long/${'x'.repeat(255)}`, // >255 total, but each component within the cap （全体は 255 超だが、各要素は上限内）
  ])('accepts %s', (name) => {
    expect(isValidRefName(name)).toBe(true);
  });

  // 【補足】拒否されるべき名前。空・先頭/末尾のスラッシュ、ドット始まり、`.lock` 終わり、`..`、
  // `@{`、空白・タブ、git が禁止する記号（^ ~ : ? * [ \）、パストラバーサル（../../evil）など。
  it.each([
    '',
    '/foo',
    'foo/',
    '.hidden',
    'foo.',
    'foo.lock',
    'a..b',
    'a//b',
    'a@{0}',
    'foo bar',
    'a\tb',
    'foo^',
    'foo~',
    'foo:bar',
    'foo?x',
    'a*b',
    'a[b',
    'a\\b',
    '../../evil',
    'a\x9bb', // C1 control (CSI) — terminal escape injection （C1 制御文字 CSI: 端末エスケープの注入）
    'a\u2028b', // Unicode line separator — status-line layout desync （Unicode 行区切り: ステータスラインの表示崩れ）
    'a'.repeat(256), // exceeds the length cap （長さ上限を超える）
    'feature/.hidden', // a component starts with a dot （要素がドットで始まる）
    'test.lock/branch', // a component ends with .lock （要素が .lock で終わる）
    'feature/bar./baz', // a component ends with a dot （要素がドットで終わる）
    'HEAD', // ambiguous with detached HEAD; git rejects it as a branch （detached HEAD と紛らわしく、git もブランチ名として拒否する）
    'a\u202eb', // bidi override (RLO) — visual spoofing （双方向テキスト上書き RLO: 見た目のなりすまし）
    'a\u200bb', // zero-width space — invisible spoofing （ゼロ幅スペース: 見えないなりすまし）
  ])('rejects %j', (name) => {
    expect(isValidRefName(name)).toBe(false);
  });
});

// 【補足】isValidGitSha: detached HEAD の内容（コミット SHA）が正しい形式かの判定。
// SHA-1（40 桁）と SHA-256（64 桁）の小文字 16 進のみ受理し、大文字は git が書かない形式なので拒否する。
describe('isValidGitSha', () => {
  it('accepts 40-hex (SHA-1) and 64-hex (SHA-256)', () => {
    expect(isValidGitSha('a'.repeat(40))).toBe(true);
    expect(isValidGitSha('f'.repeat(64))).toBe(true);
  });
  it('rejects non-hex, wrong length, and uppercase', () => {
    expect(isValidGitSha('abc')).toBe(false);
    expect(isValidGitSha('g'.repeat(40))).toBe(false);
    expect(isValidGitSha('a'.repeat(41))).toBe(false);
    expect(isValidGitSha('A'.repeat(40))).toBe(false);
  });
});

// 【補足】readGitHead: .git/HEAD ファイルを読んで
// `{ type: 'branch', name }`（ブランチをチェックアウト中）か `{ type: 'detached', name: <SHA> }`
// （detached HEAD）に変換する。不正・欠落・危険な内容のときは null を返すことを確認する。
describe('readGitHead', () => {
  // 【補足】指定内容の HEAD を持つリポジトリを作り、その HEAD を読む短縮ヘルパー。
  const headOf = async (head: string) =>
    readGitHead(path.join(await makeRepo({ head }), '.git'));
  // 【補足】期待値「ブランチ」オブジェクトを作るヘルパー。
  const branch = (name: string) => ({ type: 'branch', name });

  it('parses a branch', async () => {
    expect(await headOf('ref: refs/heads/main\n')).toEqual(branch('main'));
  });

  it('bounds the read and parses only the first line of a huge HEAD', async () => {
    const head = `ref: refs/heads/main\n${'x'.repeat(100_000)}`;
    // The 100 KB tail is never loaded; only the first line is parsed.
    // 100 KB の後続部分は読み込まれず、先頭行だけが解析される。
    // 【補足】巨大な HEAD を置かれてもメモリや時間を浪費しないよう、読み取り量に上限があることの確認。
    expect(await headOf(head)).toEqual(branch('main'));
  });

  it('preserves nested branch names', async () => {
    expect(await headOf('ref: refs/heads/feature/foo\n')).toEqual(
      branch('feature/foo'),
    );
  });

  it('returns the full sha when detached', async () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    expect(await headOf(`${sha}\n`)).toEqual({ type: 'detached', name: sha });
  });

  // 【補足】ローカルブランチ（refs/heads/）以外を指す HEAD は通常あり得ないため、表示しない（null）。
  it('rejects HEAD pointing outside refs/heads', async () => {
    expect(await headOf('ref: refs/remotes/origin/main\n')).toBeNull();
  });

  // 【補足】`../../evil` のような相対パスを含むブランチ名は isValidRefName で弾かれ null になる。
  it('rejects an invalid ref name (path traversal)', async () => {
    expect(await headOf('ref: refs/heads/../../evil\n')).toBeNull();
  });

  it('returns null for garbage HEAD content', async () => {
    expect(await headOf('not-a-valid-head\n')).toBeNull();
  });

  it('returns null when HEAD is missing', async () => {
    const dir = await makeBareDir();
    await fsp.mkdir(path.join(dir, '.git'), { recursive: true });
    expect(await readGitHead(path.join(dir, '.git'))).toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】HEAD がシンボリックリンクだと、たどった先のリポジトリ外のファイル内容を読んで表示してしまう。
    // 本体は O_NOFOLLOW（リンクをたどらないオープン）で読むため null になることを確認する。
    // Windows ではシンボリックリンク作成に権限が要るため skipIf で除外している。
    'refuses a symlinked HEAD (would follow out of the repo)',
    async () => {
      const repo = await makeRepo();
      const secret = path.join(await makeBareDir(), 'secret');
      await fsp.writeFile(secret, 'ref: refs/heads/leaked\n');
      const headPath = path.join(repo, '.git', 'HEAD');
      await fsp.rm(headPath);
      await fsp.symlink(secret, headPath);
      expect(await readGitHead(path.join(repo, '.git'))).toBeNull();
    },
  );
});

// 【補足】resolveBranchName: 作業ディレクトリ（cwd）から表示用のブランチ名を求める公開 API。
// 1. 親ディレクトリへ遡って `.git` を探す（`.git` ファイルなら gitdir: ポインタをたどる）
// 2. 見つけた gitdir が「本物」か（objects/ と refs/ がある、または commondir 経由で本物を指す）を検証
// 3. 成功した gitdir はキャッシュし、HEAD だけ毎回読み直してブランチ名（detached なら短縮 SHA）を返す
// リポジトリ外や検証失敗のときは undefined を返す（ステータスラインにブランチを表示しない）。
describe('resolveBranchName', () => {
  it('returns the branch name', async () => {
    const repo = await makeRepo();
    expect(await resolveBranchName(repo)).toBe('main');
  });

  it('walks up from a subdirectory to the repo root', async () => {
    const repo = await makeRepo();
    const sub = path.join(repo, 'a', 'b', 'c');
    await fsp.mkdir(sub, { recursive: true });
    expect(await resolveBranchName(sub)).toBe('main');
  });

  // A linked worktree's gitdir (on `feature`) inside a fresh main repo.
  // 新しいメインリポジトリの中に、`feature` ブランチをチェックアウトしたリンク worktree の gitdir を作る。
  // 【補足】`git worktree add` で作られる `.git/worktrees/<名前>/` の構造を模している。
  async function makeWorktreeGitDir(): Promise<string> {
    const gitDir = path.join(await makeRepo(), '.git', 'worktrees', 'wt1');
    await fsp.mkdir(gitDir, { recursive: true });
    await fsp.writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature\n');
    return gitDir;
  }

  it('reads through a worktree gitdir pointer file', async () => {
    const realGitDir = await makeWorktreeGitDir();
    // A real worktree gitdir has no objects/ of its own; commondir points at
    // the main gitdir (which has objects/ + refs/).
    // 本物の worktree の gitdir は自前の objects/ を持たない。commondir がメインの gitdir
    // （objects/ と refs/ を持つ）を指している。
    // 【補足】'../..' は `.git/worktrees/wt1` から見た `.git` への相対パス。
    await fsp.writeFile(path.join(realGitDir, 'commondir'), '../..\n');
    const worktree = await makeGitdirPointer(realGitDir);
    expect(await resolveBranchName(worktree)).toBe('feature');
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a symlinked commondir',
    async () => {
      const realGitDir = await makeWorktreeGitDir();
      // commondir is a symlink, not a regular file → O_NOFOLLOW refuses it, so
      // the gitdir can't be validated and no branch is surfaced.
      // commondir が通常ファイルでなくシンボリックリンク → O_NOFOLLOW で拒否されるので、
      // gitdir を検証できず、ブランチは表示されない。
      await fsp.symlink('../..', path.join(realGitDir, 'commondir'));
      const worktree = await makeGitdirPointer(realGitDir);
      expect(await resolveBranchName(worktree)).toBeUndefined();
    },
  );

  // 【補足】detached HEAD ではブランチ名の代わりに SHA の先頭 7 文字を表示する。
  it('returns a 7-char short hash when detached', async () => {
    const sha = 'abcdef1234567890abcdef1234567890abcdef12';
    const repo = await makeRepo({ head: `${sha}\n` });
    expect(await resolveBranchName(repo)).toBe('abcdef1');
  });

  it('returns undefined outside a repository', async () => {
    const dir = await makeBareDir();
    expect(await resolveBranchName(dir)).toBeUndefined();
  });

  it('does not cache a non-repo miss (detects git init mid-session)', async () => {
    const dir = await makeBareDir();
    expect(await resolveBranchName(dir)).toBeUndefined();

    // The directory becomes a real repo mid-session. The earlier miss must not
    // have been cached, so the branch resolves without clearing anything.
    // セッション途中でディレクトリが本物のリポジトリになる。先の「見つからない」結果は
    // キャッシュされていてはならないので、何もクリアせずにブランチが解決できる。
    // 【補足】CLI 起動後にユーザーが `git init` しても、再起動なしでブランチが表示されることを保証する。
    await writeGitDir(path.join(dir, '.git'), 'ref: refs/heads/main\n');
    expect(await resolveBranchName(dir)).toBe('main');
  });

  it('caches a successful resolution; clearGitDirCache forces re-resolution', async () => {
    const repo = await makeRepo();
    expect(await resolveBranchName(repo)).toBe('main');

    // Remove the object store. The cached gitDir is still used (only HEAD is
    // re-read), so the branch still resolves...
    // オブジェクトストアを削除する。キャッシュ済みの gitDir がそのまま使われる（HEAD だけ読み直す）ので、
    // ブランチはまだ解決できる……
    // 【補足】キャッシュが効いている証拠として、検証が失敗するはずの状態でも結果が返ることを使っている。
    const objects = path.join(repo, '.git', 'objects');
    await fsp.rm(objects, { recursive: true, force: true });
    expect(await resolveBranchName(repo)).toBe('main');

    // ...until the cache is cleared and re-resolution rejects the storeless dir.
    // ……キャッシュをクリアすると再解決が行われ、オブジェクトストアのない dir は拒否される。
    clearGitDirCache();
    expect(await resolveBranchName(repo)).toBeUndefined();
  });

  it('rejects a .git gitdir pointer to a non-repo path', async () => {
    // A crafted `.git` FILE pointing at an out-of-repo dir with a fake HEAD but
    // no object store.
    // リポジトリ外のディレクトリを指すよう細工された `.git` ファイル。そこには偽の HEAD はあるが
    // オブジェクトストアがない。
    const decoy = await makeBareDir();
    await fsp.writeFile(path.join(decoy, 'HEAD'), 'ref: refs/heads/pwned\n');
    const project = await makeGitdirPointer(decoy);
    // Without the object-store check this would surface 'pwned'.
    // オブジェクトストアの検査がなければ 'pwned' が表示されてしまう。
    expect(await resolveBranchName(project)).toBeUndefined();
  });

  // 【補足】サブモジュールの gitdir（`.git/modules/<名前>`）は自前のオブジェクトストアを持つので正当として受理される。
  it('accepts a submodule gitdir with its own object store', async () => {
    const main = await makeRepo();
    const modDir = path.join(main, '.git', 'modules', 'sub');
    await writeGitDir(modDir, 'ref: refs/heads/submod\n');
    const sub = await makeGitdirPointer(modDir);
    expect(await resolveBranchName(sub)).toBe('submod');
  });

  it('rejects a .git/worktrees/* gitdir with no object store', async () => {
    // Path shape alone must not be trusted: a crafted `.git/worktrees/fake`
    // with only a HEAD (no objects/, no commondir) is rejected, like git.
    // パスの形だけを信用してはならない。HEAD しかない（objects/ も commondir もない）細工された
    // `.git/worktrees/fake` は、git と同様に拒否される。
    const other = await makeBareDir();
    const fake = path.join(other, '.git', 'worktrees', 'fake');
    await fsp.mkdir(fake, { recursive: true });
    await fsp.writeFile(path.join(fake, 'HEAD'), 'ref: refs/heads/pwned\n');
    const project = await makeGitdirPointer(fake);
    expect(await resolveBranchName(project)).toBeUndefined();
  });

  // 【補足】.git ディレクトリでも HEAD と reflog しかない偽物は拒否される（展開したアーカイブ等に紛れた偽 .git 対策）。
  it('rejects a fake .git directory with only a HEAD (no object store)', async () => {
    const dir = await makeBareDir();
    await fsp.mkdir(path.join(dir, '.git', 'logs'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, '.git', 'HEAD'),
      'ref: refs/heads/FAKE-DOTGIT\n',
    );
    await fsp.writeFile(path.join(dir, '.git', 'logs', 'HEAD'), 'x\n');
    expect(await resolveBranchName(dir)).toBeUndefined();
  });
});

// 【補足】watchRepoBranch: ブランチ切り替えを検知するため .git/logs/HEAD（reflog）を fs.watch で監視し、
// 変化があれば購読者（subscriber）のコールバックを呼ぶ。戻り値は購読解除用の関数（disposer）。
// 同じリポジトリに複数の購読者がいても watcher は 1 つだけ共有し、最後の購読者が抜けたら close する。
// fs.watch はモックなので、ここでは「いつ watch/close が呼ばれるか」「イベントが誰に届くか」を検証する。
describe('watchRepoBranch', () => {
  // Mock fs.watch to return an observable FSWatcher: a close() spy plus
  // captured change/error listeners we can fire from the test.
  // fs.watch のモックが観測可能な FSWatcher を返すようにする。close() のスパイと、
  // テストから発火できるよう捕捉した change/error リスナーを持つ。
  // 【補足】戻り値の fire() は「ファイル変更イベントが来た」、emitError() は「watcher がエラーを出した」を模擬する。
  function installWatchMock() {
    let listener: ((eventType: string) => void) | undefined;
    let errorHandler: (() => void) | undefined;
    const close = vi.fn();
    watchMock.mockImplementation(
      (_p: string, l: (eventType: string) => void) => {
        listener = l;
        return {
          close,
          on: (event: string, handler: () => void) => {
            if (event === 'error') errorHandler = handler;
          },
        } as unknown as fs.FSWatcher;
      },
    );
    return {
      close,
      fire: (eventType: string) => listener?.(eventType),
      emitError: () => errorHandler?.(),
    };
  }

  // 【補足】fd（ファイルディスクリプタ）を無駄に消費しないよう watcher を共有し、
  // 参照カウント的に最後の dispose で close することを確認する。
  it('shares one watcher across subscribers and tears down on last unsubscribe', async () => {
    const w = installWatchMock();
    const repo = await makeRepo();
    const s1 = vi.fn();
    const s2 = vi.fn();
    const dispose1 = await watchRepoBranch(repo, s1);
    const dispose2 = await watchRepoBranch(repo, s2);

    expect(watchMock).toHaveBeenCalledTimes(1);
    expect(watchMock).toHaveBeenCalledWith(
      path.join(repo, '.git', 'logs', 'HEAD'),
      expect.any(Function),
    );

    w.fire('change');
    expect(s1).toHaveBeenCalledTimes(1);
    expect(s2).toHaveBeenCalledTimes(1);

    dispose1();
    expect(w.close).not.toHaveBeenCalled();
    w.fire('change');
    expect(s1).toHaveBeenCalledTimes(1); // unsubscribed （購読解除済みなので増えない）
    expect(s2).toHaveBeenCalledTimes(2);

    dispose2();
    expect(w.close).toHaveBeenCalledTimes(1);
  });

  it('isolates a throwing subscriber from the others', async () => {
    const w = installWatchMock();
    const repo = await makeRepo();
    const bad = vi.fn(() => {
      throw new Error('subscriber boom');
    });
    const good = vi.fn();
    const disposeBad = await watchRepoBranch(repo, bad);
    const disposeGood = await watchRepoBranch(repo, good);

    // One subscriber throwing must not halt the fan-out or escape the watch.
    // 1 つの購読者が例外を投げても、他への配信（fan-out）を止めたり、例外が watch の外へ漏れたりしてはならない。
    expect(() => w.fire('change')).not.toThrow();
    expect(bad).toHaveBeenCalledTimes(1);
    expect(good).toHaveBeenCalledTimes(1);

    disposeBad();
    disposeGood();
  });

  // 【補足】fs.watch のイベント種別は 'change' と 'rename'。git はファイルを置き換える（rename）形で
  // 更新することがあるため両方に反応し、それ以外は無視する。
  it('refreshes on rename events but ignores unknown ones', async () => {
    const w = installWatchMock();
    const repo = await makeRepo();
    const sub = vi.fn();
    const dispose = await watchRepoBranch(repo, sub);

    w.fire('rename');
    expect(sub).toHaveBeenCalledTimes(1);
    w.fire('something-else');
    expect(sub).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("tears down the watch on an FSWatcher 'error' instead of crashing", async () => {
    const w = installWatchMock();
    const repo = await makeRepo();
    const sub = vi.fn();
    const dispose = await watchRepoBranch(repo, sub);

    // An unhandled 'error' on an EventEmitter would throw; ours must not.
    // EventEmitter の 'error' イベントにハンドラがないと例外になり（プロセスが落ちる）、ここではそうなってはならない。
    expect(() => w.emitError()).not.toThrow();
    expect(w.close).toHaveBeenCalledTimes(1);

    // The dead watch is gone: a stale event no longer reaches the subscriber,
    // and disposing is a safe no-op.
    // 死んだ watch は破棄済み: 古いイベントはもう購読者に届かず、dispose も安全に何もしない。
    w.fire('change');
    expect(sub).not.toHaveBeenCalled();
    expect(() => dispose()).not.toThrow();
  });

  // 【補足】コミットが 1 つもない新規リポジトリには reflog がないので監視できない。
  // その「失敗」をキャッシュすると、後で reflog ができても永遠に監視されない不具合になる。
  it('does not watch without a reflog, but watches once it appears', async () => {
    installWatchMock();
    const repo = await makeRepo({ withReflog: false });
    const dispose1 = await watchRepoBranch(repo, vi.fn());
    expect(watchMock).not.toHaveBeenCalled();
    expect(() => dispose1()).not.toThrow();

    // The reflog appears (e.g. first commit); a later caller must be able to
    // establish the watch — the earlier miss must not be cached.
    // reflog が現れる（例: 最初のコミット）。後の呼び出し元は watch を確立できなければならない。
    // つまり、先の「見つからない」結果をキャッシュしてはならない。
    await fsp.mkdir(path.join(repo, '.git', 'logs'), { recursive: true });
    await fsp.writeFile(path.join(repo, '.git', 'logs', 'HEAD'), 'reflog\n');
    const dispose2 = await watchRepoBranch(repo, vi.fn());
    expect(watchMock).toHaveBeenCalledTimes(1);
    dispose2();
  });

  it('dedupes concurrent subscribers into a single watcher', async () => {
    installWatchMock();
    const repo = await makeRepo();
    // Both calls race through getCachedGitDir + access() before either registers
    // the entry, exercising the post-await re-check path.
    // 2 つの呼び出しがどちらも登録前に getCachedGitDir と access() を競争的に通過するので、
    // await 後の再チェック経路が実行される。
    // 【補足】Promise.all で同時に呼ぶと、await の間にもう一方が割り込める（JS はシングルスレッドだが
    // await ごとに処理が交互に進む）。再チェックがないと watcher が 2 つ作られてしまう。
    const [dispose1, dispose2] = await Promise.all([
      watchRepoBranch(repo, vi.fn()),
      watchRepoBranch(repo, vi.fn()),
    ]);
    expect(watchMock).toHaveBeenCalledTimes(1);
    dispose1();
    dispose2();
  });

  // 【補足】リポジトリ外では監視せず、呼び出し側が無条件に dispose() できるよう何もしない関数を返す。
  it('returns a no-op disposer outside a repository', async () => {
    installWatchMock();
    const dir = await makeBareDir();
    const dispose = await watchRepoBranch(dir, vi.fn());
    expect(watchMock).not.toHaveBeenCalled();
    expect(() => dispose()).not.toThrow();
  });

  // 【補足】キャッシュクリア時に watcher も閉じないと、ファイルディスクリプタがリークする。
  it('clearGitDirCache tears down active watchers (no fd leak)', async () => {
    const w = installWatchMock();
    const repo = await makeRepo();
    const dispose = await watchRepoBranch(repo, vi.fn());
    expect(watchMock).toHaveBeenCalledTimes(1);

    clearGitDirCache();
    expect(w.close).toHaveBeenCalledTimes(1);

    // The entry was dropped, so a later subscriber re-establishes the watch...
    // エントリが破棄されたので、後の購読者は watch を張り直す……
    await watchRepoBranch(repo, vi.fn());
    expect(watchMock).toHaveBeenCalledTimes(2);
    // ...and the stale disposer is a safe no-op.
    // ……そして古い disposer を呼んでも安全に何もしない。
    expect(() => dispose()).not.toThrow();
  });

  it('returns a no-op (never rejects) when fs.watch throws synchronously', async () => {
    watchMock.mockImplementation(() => {
      // TOCTOU: logs/HEAD vanished after access(), or a platform watch limit.
      // TOCTOU（確認と使用の間の競合）: access() の後に logs/HEAD が消えた、または OS の watch 数上限に達した場合。
      throw new Error('ENOENT');
    });
    const repo = await makeRepo();
    // Must resolve to a disposer, not reject (which would surface as unhandled).
    // reject せず disposer に resolve しなければならない（reject すると未処理の Promise 拒否として表面化する）。
    const dispose = await watchRepoBranch(repo, vi.fn());
    expect(() => dispose()).not.toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】reflog がシンボリックリンクだとリポジトリ外のファイルを監視してしまうので、監視しないことを確認する。
    'refuses a symlinked reflog (no out-of-repo watch)',
    async () => {
      installWatchMock();
      const repo = await makeRepo({ withReflog: false });
      const target = path.join(await makeBareDir(), 'evil-log');
      await fsp.writeFile(target, 'x\n');
      await fsp.mkdir(path.join(repo, '.git', 'logs'), { recursive: true });
      await fsp.symlink(target, path.join(repo, '.git', 'logs', 'HEAD'));
      const dispose = await watchRepoBranch(repo, vi.fn());
      expect(watchMock).not.toHaveBeenCalled();
      expect(() => dispose()).not.toThrow();
    },
  );
});
