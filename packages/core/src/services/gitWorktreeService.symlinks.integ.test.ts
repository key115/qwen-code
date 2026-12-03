/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration tests for `GitWorktreeService.symlinkConfiguredDirectories()`
 * (Phase D-2). Uses real git invocations + real `fs.symlink` against a
 * temp repo because the unit-test file mocks simple-git too heavily to
 * exercise the actual symlink loop.
 *
 * 日本語
 * `GitWorktreeService.symlinkConfiguredDirectories()`（Phase D-2）の結合テスト
 * （integration test）。ユニットテスト側（gitWorktreeService.test.ts）は
 * simple-git をモックしすぎていて実際のシンボリックリンク作成ループを動かせないため、
 * ここでは一時ディレクトリに本物の git リポジトリを作り、本物の git コマンドと
 * `fs.symlink` を使って検証する。
 */

// 【補足】このファイルの役割:
// worktree（git worktree add で作る作業用ディレクトリ）作成時に、設定
// `worktree.symlinkDirectories`（例: ['node_modules']）で指定したディレクトリを
// 元リポジトリからシンボリックリンクで共有する機能を検証する。
// - 正常系: リンク作成、存在しないソースのスキップ、既存の宛先を上書きしない
// - セキュリティ: 絶対パス・`..`・.git/.qwen 配下・リポジトリ外へ逃げる symlink を拒否
// - 付録: fetchPullRequestRef() のエラーメッセージ（Phase D-3）
// 実装は packages/core/src/services/gitWorktreeService.ts。node_modules を
// worktree ごとに再インストールせずに済ませるための機能で、拒否ロジックが壊れると
// worktree 内のツールから .git/hooks やリポジトリ外のファイルに触れられてしまう。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitWorktreeService } from './gitWorktreeService.js';

// 【補足】dir に main ブランチ・初期コミット 1 つだけの最小リポジトリを作る。
// user.email/name と gpgsign=false を設定するのは、CI や開発者マシンの
// グローバル git 設定（署名必須など）に左右されずにコミットを成功させるため。
async function initRepo(dir: string): Promise<void> {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'README.md'), 'hi\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init', '--no-verify'], {
    cwd: dir,
  });
}

/** Creates `<dir>/<file>` holding `body`. （`<dir>/<file>` を作り、中身を `body` にする） */
async function mkdirWith(dir: string, file: string, body: string) {
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, file), body);
}

// 【補足】exists / isSymlink はどちらも lstat を使う。stat と違い lstat は
// シンボリックリンクを辿らないので、「リンク先が無い壊れたリンク」でも
// 「リンクそのものがある」と判定できる。失敗（ENOENT 等）は false に変換する。
const exists = (p: string) =>
  fs
    .lstat(p)
    .then(() => true)
    .catch(() => false);

const isSymlink = (p: string) =>
  fs
    .lstat(p)
    .then((s) => s.isSymbolicLink())
    .catch(() => false);

describe('GitWorktreeService.createUserWorktree() — symlinkDirectories', () => {
  // 【補足】本物の git を何度も起動するため、タイムアウトを 30 秒に延ばしている。
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  // The repo lives one level DOWN inside a per-test parent dir so that
  // tests needing a sibling of the repo (`../foo` traversal coverage)
  // have a private place to put it. Rooting the repo directly at
  // `os.tmpdir()` would make `path.dirname(repoRoot)` the machine-wide
  // temp dir, where a fixed sibling name collides with any concurrent
  // run on the same host — and stays behind forever once a run is
  // killed mid-test, wedging every later run on that machine.
  //
  // 日本語
  // リポジトリはテストごとの親ディレクトリの 1 階層下に置く。こうすると
  // リポジトリの「兄弟」ディレクトリが必要なテスト（`../foo` のような親方向への
  // 移動（traversal）の検証）が、自分専用の場所にそれを置ける。
  // リポジトリを `os.tmpdir()` 直下に作ると `path.dirname(repoRoot)` がマシン共通の
  // 一時ディレクトリになり、固定名の兄弟ディレクトリが同じホストで並行実行中の
  // 他のテストと衝突する。さらにテスト途中で kill されると残骸が永久に残り、
  // 以降そのマシンでの実行がすべて詰まってしまう。
  let repoParent: string;
  let repoRoot: string;

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-symlinks-'));
    // Resolve symlinks (macOS /var → /private/var) so path comparisons
    // line up with what GitWorktreeService produces internally.
    // シンボリックリンクを解決しておく（macOS では /var → /private/var）。
    // こうしないと GitWorktreeService が内部で作るパスと文字列比較が合わない。
    repoParent = await fs.realpath(dir);
    repoRoot = path.join(repoParent, 'repo');
    await fs.mkdir(repoRoot);
    await initRepo(repoRoot);
  });

  afterEach(async () => {
    // Removes the repo AND anything a test parked beside it.
    // リポジトリと、テストがその横に置いたもの（兄弟ディレクトリ）をまとめて削除する。
    await fs.rm(repoParent, { recursive: true, force: true });
  });

  /** Creates worktree `slug` off main, asserts success, returns the result. （main から worktree `slug` を作り、成功を確認して結果を返す） */
  // 【補足】root を省略すると共通の repoRoot を使う。symlink 経由のパスで
  // サービスを作りたいテスト（round-7 回帰テスト）だけが root を差し替える。
  async function create(
    slug: string,
    symlinkDirectories: string[],
    root = repoRoot,
  ) {
    const service = new GitWorktreeService(root);
    const result = await service.createUserWorktree(slug, 'main', {
      symlinkDirectories,
    });
    expect(result.success).toBe(true);
    return result;
  }

  it('symlinks a configured directory into the new worktree', async () => {
    // Create a fake node_modules in the main repo so there's something
    // to link.
    // リンク対象が必要なので、元リポジトリに偽の node_modules を作る。
    const nm = path.join(repoRoot, 'node_modules');
    await mkdirWith(nm, 'marker', 'real');

    const result = await create('linked', ['node_modules']);
    expect(result.worktree).toBeDefined();

    // 【補足】readlink でリンク先が元リポジトリの絶対パスであることを確認する。
    // `!` は TypeScript の非 null アサーション（null/undefined でないと断言）。
    const dest = path.join(result.worktree!.path, 'node_modules');
    expect(await fs.readlink(dest)).toBe(nm);
    // Reading through the symlink resolves to the real file.
    // リンク経由で読むと実体のファイルに届く。
    expect(await fs.readFile(path.join(dest, 'marker'), 'utf8')).toBe('real');
  });

  it('silently skips a missing source directory', async () => {
    // Worktree creation still succeeds.
    // ソースが無くても worktree 作成自体は成功する（設定ミスで作成全体を失敗させない）。
    const result = await create('missing-source', ['does-not-exist']);
    expect(result.worktree).toBeDefined();
    // Nothing was created at the would-be destination.
    // 宛先となるはずだった場所には何も作られていない。
    const dest = path.join(result.worktree!.path, 'does-not-exist');
    expect(await exists(dest)).toBe(false);
  });

  it('silently skips an existing destination (no overwrite)', async () => {
    await mkdirWith(path.join(repoRoot, 'node_modules'), 'marker', 'real');

    // `git worktree add` creates the worktree dir, so it cannot be
    // pre-populated before creation, and a second create at the same slug
    // fails (the branch exists). In practice this case is reachable only when
    // a user pre-populates the worktree (e.g. via a custom checkout hook).
    // Simulate it: create the worktree with no symlinks, hand-place a
    // node_modules dir under it, then call the private
    // symlinkConfiguredDirectories directly.
    //
    // 日本語
    // `git worktree add` が worktree ディレクトリを作るため、作成前に中身を
    // 用意しておくことはできない。また同じ slug で 2 回作るとブランチが既に
    // あるので失敗する。実際にこのケースが起きるのは、ユーザーが worktree に
    // 事前に中身を置いた場合（例: 独自の checkout フック）に限られる。
    // そこで再現として: symlink なしで worktree を作り、その中に手で node_modules を
    // 置いてから、private メソッド symlinkConfiguredDirectories を直接呼ぶ。
    const service = new GitWorktreeService(repoRoot);
    const first = await service.createUserWorktree('preexisting', 'main', {
      symlinkDirectories: [],
    });
    expect(first.success).toBe(true);
    const wt = first.worktree!.path;
    await mkdirWith(path.join(wt, 'node_modules'), 'preexisting', 'wins');

    // TypeScript collapses the class intersected with a redeclared-as-public
    // method to `never`, so describe ONLY the method's shape and double-cast
    // through `unknown` to bypass the private check at test time.
    //
    // 日本語
    // クラス型と「public として再宣言したメソッド」の交差型（intersection）を作ると
    // TypeScript はそれを `never` に潰してしまう。そこでメソッドの形だけを型として
    // 定義し、`unknown` を経由した二重キャストでテスト時だけ private チェックを回避する。
    // 【補足】TypeScript の private はコンパイル時だけのチェックで、実行時には普通に
    // 呼べる（Java のリフレクションで setAccessible するのに近いが、より簡単）。
    type SymlinkProbe = {
      symlinkConfiguredDirectories: (
        worktreePath: string,
        configured: readonly string[],
      ) => Promise<void>;
    };
    await (service as unknown as SymlinkProbe).symlinkConfiguredDirectories(
      wt,
      ['node_modules'],
    );

    // The preexisting file survived — no overwrite happened.
    // 既存ファイルが残っている = 上書きされていない。
    const marker = await fs.readFile(
      path.join(wt, 'node_modules', 'preexisting'),
      'utf8',
    );
    expect(marker).toBe('wins');
    // And `wt/node_modules` is still the original dir, not a symlink to the
    // main repo's node_modules.
    // さらに `wt/node_modules` は元のディレクトリのままで、元リポジトリの
    // node_modules へのシンボリックリンクに置き換わっていない。
    const stat = await fs.lstat(path.join(wt, 'node_modules'));
    expect(stat.isSymbolicLink()).toBe(false);
  });

  it('rejects absolute paths', async () => {
    const result = await create('abs', ['/etc']);
    // Nothing at /etc-named inside the worktree.
    // worktree 内に etc という名前のものは作られていない（絶対パス指定は拒否）。
    expect(await exists(path.join(result.worktree!.path, 'etc'))).toBe(false);
  });

  it('rejects paths that traverse outside the repo root', async () => {
    // Put a sibling directory next to the repo so `../sibling` resolves to
    // something real — proving the guard fires on traversal shape rather
    // than on "source missing". `path.dirname(repoRoot)` is this test's
    // own parent temp dir, so the fixed name below is private to this
    // run: no cross-run collision, and afterEach reclaims it even if the
    // process is killed before the cleanup below.
    //
    // 日本語
    // リポジトリの隣に兄弟ディレクトリを置き、`../sibling` が実在するものを
    // 指すようにする。これで「ソースが無いから」ではなく「親方向へ出るパスの形だから」
    // ガードが働いたことを証明できる。`path.dirname(repoRoot)` はこのテスト専用の
    // 親一時ディレクトリなので、下の固定名はこの実行専用。他の実行と衝突せず、
    // 下の後始末の前にプロセスが kill されても afterEach が回収する。
    const siblingDir = path.join(path.dirname(repoRoot), 'qwen-wt-sibling');

    try {
      await mkdirWith(siblingDir, 'marker', 'outside');
      const result = await create('traverse', ['../qwen-wt-sibling']);
      // No symlink was created inside the worktree directory.
      // worktree ディレクトリ内にシンボリックリンクは作られていない。
      const stat = await fs
        .lstat(path.join(result.worktree!.path, 'qwen-wt-sibling'))
        .catch(() => null);
      expect(stat).toBeNull();
      // Sibling itself is untouched.
      // 兄弟ディレクトリ自体も変更されていない。
      const marker = await fs.readFile(path.join(siblingDir, 'marker'), 'utf8');
      expect(marker).toBe('outside');
    } finally {
      await fs.rm(siblingDir, { recursive: true, force: true });
    }
  });

  it('rejects paths inside .git (security guard)', async () => {
    // `.git` is git-internal; symlinking any of it into the worktree
    // would shadow the worktree's gitlink file and silently break
    // commits / status / diff. Verify the guard fires.
    // `.git` は git 内部用。その一部でも worktree にリンクすると、worktree の
    // gitlink ファイル（.git という名前のファイル）を覆い隠し、commit / status / diff が
    // 黙って壊れる。ガードが働くことを確認する。
    const result = await create('reject-git', ['.git/hooks']);
    // Nothing at <worktree>/.git/hooks beyond what `git worktree add`
    // itself populates — and certainly NOT a symlink that we wrote.
    // The guard rejects pre-mkdir, so no `hooks` entry should exist
    // (the worktree gets its own per-worktree .git file, not directory).
    // `git worktree add` 自身が作るもの以外は <worktree>/.git/hooks に何も無く、
    // 少なくとも我々が書いたシンボリックリンクは絶対に無い。ガードは mkdir より前に
    // 拒否するので hooks エントリは存在しないはず（worktree には .git ディレクトリ
    // ではなく、worktree 専用の .git ファイルが置かれる）。
    const hooks = path.join(result.worktree!.path, '.git', 'hooks');
    expect(await isSymlink(hooks)).toBe(false);
  });

  it('rejects paths inside .qwen (security guard)', async () => {
    // `.qwen` is CLI metadata: symlinking `.qwen/worktrees` would create
    // a worktrees-inside-worktrees loop; symlinking `.qwen/projects` or
    // `.qwen/tmp` would alias session metadata users have no legitimate
    // reason to share across worktrees. Guard rejects the whole subtree.
    // `.qwen` は CLI のメタデータ置き場。`.qwen/worktrees` をリンクすると
    // 「worktree の中に worktree」というループができ、`.qwen/projects` や
    // `.qwen/tmp` をリンクすると、worktree 間で共有する正当な理由のない
    // セッションメタデータが同一実体を指してしまう。ガードは .qwen 配下全体を拒否する。
    await fs.mkdir(path.join(repoRoot, '.qwen'), { recursive: true });
    await fs.writeFile(path.join(repoRoot, '.qwen', 'projects'), 'data');

    const result = await create('reject-qwen', ['.qwen/projects']);
    // No symlink at <worktree>/.qwen/projects.
    // <worktree>/.qwen/projects にシンボリックリンクは無い。
    const dest = path.join(result.worktree!.path, '.qwen', 'projects');
    expect(await isSymlink(dest)).toBe(false);
  });

  it('works when the repo path itself contains a symlink boundary (round-7 self-inflicted regression guard)', async () => {
    // Round 7 introduced `realSource = await fs.realpath(sourceAbs)` and
    // compared it against `repoRootAbs = path.resolve(sourceRepoPath)` —
    // canonical vs lexical. On any system where the user's repo path
    // contains a symlink component (macOS /tmp → /private/tmp, or a
    // user-symlinked source tree on Linux/Windows), the prefixes diverge
    // and `isWithinRoot` silently rejects EVERY configured entry.
    //
    // This guard provisions the same shape independently of the
    // shared beforeEach (which realpaths `repoRoot` upfront, masking
    // the bug). We point `GitWorktreeService` at a symlink path so
    // `sourceRepoPath` differs from its canonical realpath.
    //
    // 日本語
    // Round 7（レビュー 7 巡目）で `realSource = await fs.realpath(sourceAbs)` を導入し、
    // それを `repoRootAbs = path.resolve(sourceRepoPath)` と比較してしまった。
    // つまり「正規化済み（canonical）パス」と「字面上（lexical）のパス」の比較である。
    // ユーザーのリポジトリパスにシンボリックリンクが含まれる環境（macOS の
    // /tmp → /private/tmp、Linux/Windows でユーザーが張ったリンク等）では接頭辞が
    // 一致せず、`isWithinRoot` が設定されたエントリを全部黙って拒否してしまう。
    //
    // このテストは共通の beforeEach（repoRoot を最初に realpath してしまうため
    // バグが隠れる）とは別に同じ状況を独自に作る。`GitWorktreeService` に
    // シンボリックリンク経由のパスを渡し、`sourceRepoPath` が realpath と異なるようにする。
    const realDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-realdir-')),
    );
    const linkParent = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-linkdir-')),
    );
    const repoViaSymlink = path.join(linkParent, 'repo-via-symlink');
    await fs.symlink(realDir, repoViaSymlink);

    try {
      await initRepo(realDir);
      // Create node_modules in the real dir so realpath resolves to a
      // canonical path under realDir, NOT repoViaSymlink.
      // 実ディレクトリ側に node_modules を作る。realpath すると repoViaSymlink では
      // なく realDir 配下の正規パスになる。
      await mkdirWith(path.join(realDir, 'node_modules'), 'marker', 'real');

      // Service rooted at the SYMLINK path — that's the production shape
      // since git rev-parse --show-toplevel returns the user-supplied
      // path, not the canonical realpath.
      // サービスはシンボリックリンク側のパスを起点に作る。本番でも
      // git rev-parse --show-toplevel は realpath ではなくユーザーが指定したパスを
      // 返すので、これが実際の形になる。
      const result = await create(
        'symlinkedrepo',
        ['node_modules'],
        repoViaSymlink,
      );

      // The configured entry must have been linked. Pre-fix: realSource
      // = realDir/node_modules, repoRootAbs = repoViaSymlink (lexical) →
      // isWithinRoot fails → entry silently rejected → dest absent.
      // 設定したエントリはリンクされていなければならない。修正前は
      // realSource = realDir/node_modules、repoRootAbs = repoViaSymlink（字面）
      // → isWithinRoot が失敗 → エントリが黙って拒否 → 宛先が存在しない、となっていた。
      const dest = path.join(result.worktree!.path, 'node_modules');
      const lst = await fs.lstat(dest).catch(() => null);
      expect(
        lst,
        'symlinkDirectories entry was silently rejected — canonical vs lexical isWithinRoot mismatch',
      ).not.toBeNull();
      expect(lst!.isSymbolicLink()).toBe(true);

      // Reading through the link reaches the real file.
      // リンク経由で実体のファイルに届く。
      const marker = await fs.readFile(path.join(dest, 'marker'), 'utf8');
      expect(marker).toBe('real');
    } finally {
      // Remove via the realpath, not the symlink, so rm-rf clears the
      // backing directory cleanly; the dangling symlink goes with linkParent.
      // シンボリックリンクではなく実パスで削除し、実体ディレクトリを確実に消す。
      // 宙に浮いたリンクは linkParent と一緒に消える。
      await fs.rm(realDir, { recursive: true, force: true });
      await fs.rm(linkParent, { recursive: true, force: true });
    }
  });

  it('refuses sources whose realpath escapes the repo root or lands in .git/.qwen (committed-symlink bypass)', async () => {
    // Round-7 security fix: the lexical `isWithinRoot(sourceAbs, …)` and
    // `.git`/`.qwen` blocklist checks DON'T resolve symlinks, so a symlink
    // committed into the source repo HEAD (or set up out-of-band by a
    // malicious post-install script / repo tarball) can chain through to
    // arbitrary targets. Two flavours:
    // 1. `escape-to-git` → .git: `fs.stat` follows it and succeeds, so without
    //    the realpath guard we'd create `<wt>/escape-to-git → <repo>/.git`,
    //    giving any tool in the worktree read/write access to .git/hooks,
    //    .git/config, etc.
    // 2. `escape-to-outside` → a dir OUTSIDE the repo (e.g. /etc, ~/.aws).
    // Both are set up out-of-band (no `git add`) so EEXIST-from-checkout
    // cannot mask the issue: the worktree's dest path is empty when the
    // symlink loop runs, so without the guard `fs.symlink` would succeed.
    //
    // 日本語
    // Round 7 のセキュリティ修正: 字面上の `isWithinRoot(sourceAbs, …)` と
    // `.git`/`.qwen` のブロックリスト判定はシンボリックリンクを解決しない。そのため
    // 元リポジトリの HEAD にコミットされた symlink（または悪意ある post-install
    // スクリプトやリポジトリ tarball が勝手に作った symlink）を経由すると、任意の
    // 場所へ連鎖的に到達できてしまう。2 種類ある:
    // 1. `escape-to-git` → .git: `fs.stat` はリンクを辿って成功するので、realpath
    //    ガードがないと `<wt>/escape-to-git → <repo>/.git` が作られ、worktree 内の
    //    任意のツールが .git/hooks や .git/config 等を読み書きできてしまう。
    // 2. `escape-to-outside` → リポジトリ外のディレクトリ（例: /etc、~/.aws）。
    // どちらも `git add` せずに外部から作るので、checkout 由来の EEXIST で問題が
    // 隠れることはない。symlink ループの実行時点で worktree の宛先は空なので、
    // ガードがなければ `fs.symlink` は成功してしまう。
    await fs.symlink('.git', path.join(repoRoot, 'escape-to-git'));

    const outsideResolved = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-outside-')),
    );
    await fs.writeFile(path.join(outsideResolved, 'secret'), 'should-not-leak');
    await fs.symlink(outsideResolved, path.join(repoRoot, 'escape-to-outside'));

    try {
      const names = ['escape-to-git', 'escape-to-outside'];
      const wt = (await create('bypass', names)).worktree!.path;

      // Neither entry should have produced a symlink we wrote: the
      // realpath check refuses .git-chain and out-of-repo targets.
      // どちらのエントリからも我々のシンボリックリンクは作られない。realpath
      // チェックが .git への連鎖とリポジトリ外のターゲットを拒否するため。
      for (const name of names) {
        expect(
          await exists(path.join(wt, name)),
          `realpath guard must refuse to create <wt>/${name} — committed symlink escape would chain through to a sensitive location`,
        ).toBe(false);
      }

      // Belt-and-suspenders: the outside file remains unreachable from
      // the worktree (no path to it via any symlink we created).
      // 念のための二重確認: 外部のファイルは worktree から到達できない
      // （我々が作ったどの symlink を通っても辿り着けない）。
      const leak = await fs
        .readFile(path.join(wt, 'escape-to-outside', 'secret'), 'utf8')
        .catch(() => null);
      expect(leak).toBeNull();
    } finally {
      await fs.rm(outsideResolved, { recursive: true, force: true });
    }
  });

  it("rejects any entry containing a '..' segment (docs contract)", async () => {
    // `foo/../bar` resolves to `bar` (inside the repo), so the
    // post-resolve isWithinRoot check would accept it. But the
    // user-facing description for `worktree.symlinkDirectories`
    // promises rejection of any entry containing `..`. Verify the
    // contract is enforced syntactically, before path.resolve.
    //
    // Provision a real `bar/` source so this test would fail loudly
    // if the syntactic guard were removed (we'd see a symlink at
    // `<worktree>/bar` pointing back to the source).
    //
    // 日本語
    // `foo/../bar` は解決すると `bar`（リポジトリ内）になるので、解決後の
    // isWithinRoot チェックだけなら受け入れてしまう。しかし設定
    // `worktree.symlinkDirectories` の説明文は「`..` を含むエントリはすべて拒否する」と
    // 約束している。その約束が path.resolve の前に字面（構文）で守られていることを確認する。
    //
    // 実在する `bar/` を用意しておくので、構文ガードが削除されるとこのテストは
    // はっきり失敗する（`<worktree>/bar` にソースを指す symlink ができるため）。
    await mkdirWith(path.join(repoRoot, 'bar'), 'marker', 'bar');

    const wt = (await create('dotdot', ['foo/../bar'])).worktree!.path;
    // Nothing at <worktree>/bar (the resolved name)…
    // 解決後の名前 <worktree>/bar にも何も無く…
    expect(await exists(path.join(wt, 'bar'))).toBe(false);
    // …nor at <worktree>/foo (the raw first segment).
    // …生の先頭セグメント <worktree>/foo にも何も無い。
    expect(await exists(path.join(wt, 'foo'))).toBe(false);
  });

  it('handles multiple entries — some present, some missing', async () => {
    await mkdirWith(path.join(repoRoot, 'present-a'), 'x', 'a');
    await mkdirWith(path.join(repoRoot, 'present-b'), 'y', 'b');

    const result = await create('multi', ['present-a', 'absent', 'present-b']);
    const wt = result.worktree!.path;
    expect(await fs.readlink(path.join(wt, 'present-a'))).toBe(
      path.join(repoRoot, 'present-a'),
    );
    expect(await fs.readlink(path.join(wt, 'present-b'))).toBe(
      path.join(repoRoot, 'present-b'),
    );
    // Absent: nothing created.
    // 存在しないエントリ: 何も作られない（他のエントリの処理は止まらない）。
    expect(await exists(path.join(wt, 'absent'))).toBe(false);
  });

  // Phase D-3 sanity check: fetchPullRequestRef's error taxonomy. We
  // keep happy-path PR-worktree coverage in cli/src/startup/worktreeStartup.test.ts
  // (which exercises the full setupStartupWorktree → createUserWorktree
  // flow against a local fake remote); here we just verify the error
  // messages so reviewers can grep them in this file.
  //
  // 日本語
  // Phase D-3 の簡易チェック: fetchPullRequestRef のエラー分類。PR worktree の
  // 正常系は cli/src/startup/worktreeStartup.test.ts（ローカルの偽リモートに対して
  // setupStartupWorktree → createUserWorktree の流れ全体を動かす）で扱う。
  // ここではエラーメッセージだけを確認し、レビュアーがこのファイル内で grep できるようにする。
  // 【補足】fetchPullRequestRef(N) は origin から GitHub の pull/<N>/head を fetch する。
  // 戻り値は { success: true, ... } | { success: false, error } の判別共用体
  // （discriminated union）で、`if (!res.success)` の中では TypeScript が error を
  // 参照可能な型に絞り込む（型の絞り込み = narrowing）。
  describe('Phase D-3: fetchPullRequestRef error messages', () => {
    it('returns the "origin remote" error when origin is missing', async () => {
      const service = new GitWorktreeService(repoRoot);
      const res = await service.fetchPullRequestRef(1, { timeoutMs: 10000 });
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error).toContain('#1');
        expect(res.error.toLowerCase()).toContain('origin');
      }
    });

    it('rejects out-of-range PR numbers without firing git', async () => {
      // 【補足】入力検証で弾くので git は起動されない（origin が無くても 'invalid' になる）。
      const service = new GitWorktreeService(repoRoot);
      // 0
      // 0（PR 番号は 1 以上）
      let res = await service.fetchPullRequestRef(0);
      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.toLowerCase()).toContain('invalid');
      // negative
      // 負の数
      res = await service.fetchPullRequestRef(-5);
      expect(res.success).toBe(false);
      // absurdly large
      // 桁外れに大きい値
      res = await service.fetchPullRequestRef(9_999_999_999);
      expect(res.success).toBe(false);
    });

    it('handles "no such ref" when origin is reachable but the PR does not exist', async () => {
      // Set up a bare upstream with only main — no pull/<N>/head refs.
      // main だけを持つ bare リポジトリを上流（origin）として用意する。
      // pull/<N>/head の ref は存在しない。
      const upstreamResolved = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-pr-no-such-ref-')),
      );
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main'], {
        cwd: upstreamResolved,
      });
      execFileSync('git', ['remote', 'add', 'origin', upstreamResolved], {
        cwd: repoRoot,
      });
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repoRoot });

      try {
        const service = new GitWorktreeService(repoRoot);
        const res = await service.fetchPullRequestRef(99999, {
          timeoutMs: 10000,
        });
        expect(res.success).toBe(false);
        if (!res.success) {
          expect(res.error).toContain('#99999');
          // Either the "PR does not exist" branch fired (preferred) or
          // the generic "PR may not exist or origin unreachable"
          // fallback — both are acceptable depending on the git version.
          // 「PR が存在しない」分岐（望ましい）か、汎用の「PR が無いか origin に
          // 到達できない」フォールバックのどちらか。git のバージョンによって
          // 出力が変わるため、どちらも許容する。
          expect(res.error.toLowerCase()).toMatch(
            /pr.*not exist|origin.*unreachable/,
          );
        }
      } finally {
        await fs.rm(upstreamResolved, { recursive: true, force: true });
      }
    });
  });

  // 【補足】オプション自体を省略した場合と空配列の場合の両方で、何もリンクされない
  // ことを確認する（デフォルトで勝手に node_modules をリンクしないことの保証）。
  it('is a no-op when symlinkDirectories is omitted or empty', async () => {
    await fs.mkdir(path.join(repoRoot, 'node_modules'));
    const service = new GitWorktreeService(repoRoot);

    const noOpts = await service.createUserWorktree('no-opts', 'main');
    expect(noOpts.success).toBe(true);
    const noOptsWt = noOpts.worktree!.path;
    expect(await exists(path.join(noOptsWt, 'node_modules'))).toBe(false);

    const emptyArr = await service.createUserWorktree('empty-arr', 'main', {
      symlinkDirectories: [],
    });
    expect(emptyArr.success).toBe(true);
    const emptyArrWt = emptyArr.worktree!.path;
    expect(await exists(path.join(emptyArrWt, 'node_modules'))).toBe(false);
  });
});
