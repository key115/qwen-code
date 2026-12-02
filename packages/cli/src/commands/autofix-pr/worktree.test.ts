/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/commands/autofix-pr/worktree.ts の信頼性検査
// （untrustedGitfile / untrustedSubmodules / untrustedCheckoutGit）と requireWorktree /
// checkoutHoldsWork、および cleanup.ts の unsavedWork を、本物の git リポジトリで検証するテスト。
// 背景: autofix-pr は PR のコード（信頼できない内容）を作業ツリーで扱うため、作業ツリー内の .git
// ファイルが偽の Git ディレクトリに向け直されると、その config の core.fsmonitor 経由で次の git
// 実行時に任意コマンドが走りうる。各テストは偽の Git ディレクトリに「marker ファイルを touch する」
// fsmonitor を仕込み、検査が git を一切実行せずに拒否する（marker が作られない）ことを確認する。
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unsavedWork } from './cleanup.js';
import { autofixPrPaths } from './state.js';
import {
  checkoutHoldsWork,
  requireWorktree,
  untrustedCheckoutGit,
  untrustedGitfile,
  untrustedSubmodules,
} from './worktree.js';

// 【補足】テスト用の git 実行ヘルパー。GIT_CONFIG_GLOBAL=/dev/null で開発者のグローバル設定
// （~/.gitconfig）の影響を受けないようにし、出力を文字列にして前後の空白を除いて返す。
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  })
    .toString()
    .trim();

describe('untrustedGitfile (real git)', () => {
  let root: string;
  let worktree: string;
  let marker: string;

  // 【補足】各テスト前に、コミット 1 つの一時リポジトリ（root）を作り、PR #7 用の監視作業ツリーを
  // autofixPrPaths() が決める正規の場所（.qwen/tmp/autofix-pr-7）に `git worktree add` で作る。
  // marker は仕込んだ fsmonitor が実行されたかを判定するためのファイルパス。
  // realpathSync は macOS の /var → /private/var のような一時ディレクトリのリンクを解決するため。
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-gitfile-')));
    git(root, 'init', '-q', '-b', 'main');
    git(
      root,
      '-c',
      'user.email=a@b',
      '-c',
      'user.name=a',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'one',
    );
    worktree = autofixPrPaths(root, 7).worktreePath;
    mkdirSync(join(root, '.qwen', 'tmp'), { recursive: true });
    git(
      root,
      'worktree',
      'add',
      '-q',
      '-b',
      autofixPrPaths(root, 7).branch,
      worktree,
    );
    marker = join(root, 'fsmonitor-ran');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Points the worktree's `.git` at a git directory built inside it. （作業ツリーの `.git` を、作業ツリー内に作った Git ディレクトリへ向ける。） */
  // 【補足】攻撃の再現: 作業ツリー内に最小構成の偽 Git ディレクトリ（HEAD・ブランチ ref・
  // 元リポジトリのオブジェクトを参照する alternates・fsmonitor を仕込んだ config）を作り、
  // 作業ツリーの .git ファイルをそこへ向け直す。
  const plantGitDir = () => {
    const fake = join(worktree, 'fake');
    mkdirSync(join(fake, 'refs', 'heads'), { recursive: true });
    mkdirSync(join(fake, 'objects', 'info'), { recursive: true });
    writeFileSync(
      join(fake, 'HEAD'),
      `ref: refs/heads/${autofixPrPaths(root, 7).branch}\n`,
    );
    const ref = join(fake, 'refs', 'heads', autofixPrPaths(root, 7).branch);
    mkdirSync(dirname(ref), { recursive: true });
    writeFileSync(ref, `${git(root, 'rev-parse', 'HEAD')}\n`);
    writeFileSync(
      join(fake, 'objects', 'info', 'alternates'),
      `${join(root, '.git', 'objects')}\n`,
    );
    writeFileSync(
      join(fake, 'config'),
      `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = "touch ${marker}"\n`,
    );
    writeFileSync(join(worktree, '.git'), `gitdir: ${fake}\n`);
  };

  // 【補足】改ざんされていない正規のリンク作業ツリーは信頼される（null＝問題なし）。
  it("trusts the clone's own linked worktree", () => {
    expect(untrustedGitfile(worktree, root)).toBeNull();
  });

  // 【補足】.git が作業ツリー内の偽 Git ディレクトリを指す場合、untrustedGitfile・requireWorktree・
  // unsavedWork のいずれもが拒否し、fsmonitor が一度も実行されない（marker が無い）こと。
  it('refuses a gitfile pointed at a git directory the worktree holds, before git reads its config', () => {
    plantGitDir();
    expect(untrustedGitfile(worktree, root)).toMatch(
      /not to this clone's own entry for a worktree/,
    );
    const paths = autofixPrPaths(root, 7);
    expect(() => requireWorktree(paths, 7, root)).toThrow(
      /no git command runs in/,
    );
    expect(unsavedWork(paths, [], undefined, root)).toMatch(
      /not to this clone's own entry/,
    );
    expect(existsSync(marker)).toBe(false);
  });

  // 【補足】gitfile の書式の揺れ（`gitdir:` の後の空白 2 つ、先頭の余計な行、末尾の空白）を
  // git と同じ規則で解釈できること。前半では実際に git がその書式で偽ディレクトリを読み
  // fsmonitor を実行してしまう（marker が作られる）ことを確かめ、攻撃が成立する前提を示している。
  // そのうえで検査がこれらをすべて拒否することを確認する。
  it('reads the gitfile as git does, so a spelling git resolves inside the worktree is refused', () => {
    const real = readFileSync(join(worktree, '.git'), 'utf8')
      .slice('gitdir: '.length)
      .trim();
    // Two spaces: git takes " <real>", a path relative to the worktree, and
    // reads the git directory planted there.
    // 空白 2 つの場合、git は " <real>"（先頭に空白を含む、作業ツリーからの相対パス）と解釈し、
    // そこに仕込まれた Git ディレクトリを読む。
    plantGitDir();
    const planted = join(worktree, ` ${real}`);
    mkdirSync(dirname(planted), { recursive: true });
    execFileSync('mv', [join(worktree, 'fake'), planted]);
    writeFileSync(join(worktree, '.git'), `gitdir:  ${real}\n`);
    git(worktree, '--no-optional-locks', 'status', '--porcelain');
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    expect(untrustedGitfile(worktree, root)).toMatch(
      /names no git directory|not to this clone's own entry/,
    );
    for (const text of [`x\ngitdir: ${real}\n`, `gitdir: ${real}  \n`]) {
      writeFileSync(join(worktree, '.git'), text);
      expect(untrustedGitfile(worktree, root)).not.toBeNull();
    }
    expect(() => requireWorktree(autofixPrPaths(root, 7), 7, root)).toThrow(
      /no git command runs in/,
    );
    expect(existsSync(marker)).toBe(false);
  });

  // 【補足】`git submodule` で正規にチェックアウトしたサブモジュール（Git ディレクトリはクローンの
  // .git/modules 側にある）は信頼し、サブモジュール内に .git ディレクトリを直接置いた場合は拒否すること。
  // protocol.file.allow=always はローカルパスからのサブモジュール追加を許可する git の設定。
  it('trusts a submodule whose git directory the clone keeps, and refuses one it does not', () => {
    // A submodule the clone keeps, as `git submodule` checks it out.
    // git submodule がチェックアウトした、クローンが管理するサブモジュール。
    const lib = join(root, 'lib');
    git(root, 'init', '-q', '-b', 'main', lib);
    git(
      lib,
      '-c',
      'user.email=a@b',
      '-c',
      'user.name=a',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'lib',
    );
    git(
      root,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      lib,
      'vendor/lib',
    );
    git(
      root,
      '-c',
      'user.email=a@b',
      '-c',
      'user.name=a',
      'commit',
      '-q',
      '-m',
      'sub',
    );
    git(worktree, 'reset', '-q', '--hard', git(root, 'rev-parse', 'HEAD'));
    git(
      worktree,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '-q',
      '--init',
    );
    expect(untrustedGitfile(worktree, root)).toBeNull();
    expect(untrustedSubmodules(worktree, root)).toBeNull();
    // Its git directory embedded in the submodule, where the tree can write.
    // サブモジュールの Git ディレクトリを、作業ツリーから書き込めるサブモジュール内部に埋め込んだ状態にする。
    const sub = join(worktree, 'vendor', 'lib');
    rmSync(join(sub, '.git'));
    mkdirSync(join(sub, '.git'));
    expect(untrustedSubmodules(worktree, root)).toMatch(
      /is not the gitfile of a submodule the clone keeps/,
    );
    expect(unsavedWork(autofixPrPaths(root, 7), [], undefined, root)).toMatch(
      /is not the gitfile of a submodule the clone keeps/,
    );
  });

  // 【補足】パスに CR と LF を含むサブモジュールでも、git と同じようにパスを読み取って検査できること
  // （改行区切りで読むと別のパスと誤認し、検査をすり抜けるおそれがある）。
  // update-index --cacheinfo 160000,... はサブモジュール（gitlink）エントリをインデックスに直接登録する。
  it.skipIf(process.platform === 'win32')(
    'reads a submodule path with a CR and an LF in it as git does',
    () => {
      const head = git(worktree, 'rev-parse', 'HEAD');
      const name = 'line\r\nbreak';
      git(
        worktree,
        'update-index',
        '--add',
        '--cacheinfo',
        `160000,${head},${name}`,
      );
      // Checked out, with its git directory embedded where the tree writes.
      // チェックアウト済みで、Git ディレクトリが作業ツリーから書き込める場所に埋め込まれた状態。
      mkdirSync(join(worktree, name, '.git'), { recursive: true });
      expect(untrustedSubmodules(worktree, root)).toMatch(
        /is not the gitfile of a submodule the clone keeps/,
      );
    },
  );

  // 【補足】未チェックアウト（ディレクトリが無い）サブモジュールは検査対象外として通し、
  // サブモジュールの位置に通常ファイルがあり .git を読めない場合は拒否すること。
  it('refuses a submodule it cannot read, and skips only one not checked out', () => {
    const head = git(worktree, 'rev-parse', 'HEAD');
    git(
      worktree,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${head},gone`,
    );
    expect(untrustedSubmodules(worktree, root)).toBeNull();
    // A file where the submodule should be: its `.git` cannot be read.
    // サブモジュールのあるべき位置にファイルがあり、その .git を読めない。
    git(worktree, 'update-index', '--add', '--cacheinfo', `160000,${head},odd`);
    writeFileSync(join(worktree, 'odd'), '');
    expect(untrustedSubmodules(worktree, root)).toMatch(/cannot be read/);
  });

  // 【補足】3 万件のエントリで `git ls-files` の出力が 1 MiB を超えても、出力バッファー不足で
  // 失敗せずに検査できること（execFileSync の既定 maxBuffer は 1 MiB）。
  it('reads an index whose listing runs past 1 MiB', () => {
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: worktree,
      input: '',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
    })
      .toString()
      .trim();
    const entries = Array.from(
      { length: 30_000 },
      (_, i) => `100644 ${blob}\tdir/a-fairly-long-file-name-${i}.txt`,
    ).join('\n');
    execFileSync('git', ['update-index', '--index-info'], {
      cwd: worktree,
      input: `${entries}\n`,
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    expect(
      execFileSync('git', ['ls-files', '--stage', '-z'], {
        cwd: worktree,
        maxBuffer: 64 * 1024 * 1024,
      }).length,
    ).toBeGreaterThan(1024 * 1024);
    expect(untrustedSubmodules(worktree, root)).toBeNull();
  });

  // 【補足】別の作業ツリーのエントリを指す gitfile や、gitfile ではなく .git ディレクトリが
  // 置かれた場合も拒否すること。
  it('refuses a .git directory, and the entry of another worktree', () => {
    const other = join(root, '.qwen', 'tmp', 'other');
    git(root, 'worktree', 'add', '-q', '-b', 'other', other);
    writeFileSync(join(worktree, '.git'), readFileSync(join(other, '.git')));
    expect(untrustedGitfile(worktree, root)).toMatch(
      /the entry of another worktree/,
    );
    rmSync(join(worktree, '.git'));
    mkdirSync(join(worktree, '.git'));
    expect(untrustedGitfile(worktree, root)).toMatch(
      /not the gitfile of a linked worktree/,
    );
  });

  // 【補足】.git が無い作業ツリーでは、git は親ディレクトリをさかのぼって Git ディレクトリを探す。
  // 親（.qwen/tmp）に仕込んだ .git を拾わせないよう、gitfile が無い時点で拒否すること。
  it('refuses a worktree without its gitfile: git would walk up to a git directory planted beside it', () => {
    rmSync(join(worktree, '.git'));
    const planted = join(root, '.qwen', 'tmp', '.git');
    execFileSync('cp', ['-r', join(root, '.git'), planted]);
    execFileSync('git', [
      '--git-dir',
      planted,
      'config',
      'core.worktree',
      worktree,
    ]);
    execFileSync('git', [
      '--git-dir',
      planted,
      'config',
      'core.fsmonitor',
      `touch ${marker}`,
    ]);
    expect(untrustedGitfile(worktree, root)).toMatch(
      /is not a git worktree: it has no gitfile/,
    );
    expect(() => requireWorktree(autofixPrPaths(root, 7), 7, root)).toThrow(
      /is not a git worktree/,
    );
    expect(unsavedWork(autofixPrPaths(root, 7), [], undefined, root)).toMatch(
      /is not a git worktree/,
    );
    expect(existsSync(marker)).toBe(false);
  });

  // 【補足】パスの `..` を文字列上で処理するとシンボリックリンクの先を見誤る。カーネルと同じく
  // リンクを先に解決してから `..` を適用し、実際には作業ツリー内を指す gitfile を拒否すること。
  it('resolves the pointer as the kernel does, symlinks before `..`', () => {
    const real = readFileSync(join(worktree, '.git'), 'utf8')
      .slice('gitdir: '.length)
      .trim();
    // `L/../../..` names the clone's entry lexically, but through the link
    // git lands inside the worktree, on a git directory planted there.
    // `L/../../..` は文字列上はクローンの正規のエントリを指すが、リンクをたどると
    // git は作業ツリー内部に仕込まれた Git ディレクトリにたどり着く。
    plantGitDir();
    const deep = join(worktree, 'x', 'a', 'b', 'c', 'd');
    mkdirSync(deep, { recursive: true });
    symlinkSync(deep, join(worktree, 'L'));
    const ups = real.split(sep).filter(Boolean).length;
    const lexical = `L${sep}${Array(ups + 1)
      .fill('..')
      .join(sep)}${real}`;
    writeFileSync(join(worktree, '.git'), `gitdir: ${lexical}\n`);
    expect(untrustedGitfile(worktree, root)).not.toBeNull();
  });

  // The rewritten gitfile and the fsmonitor hook are POSIX spellings.
  // 書き換えた gitfile と fsmonitor フックは POSIX 形式のため Windows では実行しない。
  // 【補足】監視のルートがリンク作業ツリーの場合でも、信頼の基準（trustRoot）は本来のクローンであり、
  // リンク作業ツリーの gitfile を別リポジトリに向け直しても requireWorktree が拒否し、
  // 差し替え先リポジトリの fsmonitor を実行しないこと。
  it.skipIf(process.platform === 'win32')(
    'anchors trust to the genuine clone, not the linked watch root',
    () => {
      const repl = realpathSync(
        mkdtempSync(join(tmpdir(), 'autofix-wt-repl-')),
      );
      git(repl, 'init', '-q', '-b', 'main');
      git(
        repl,
        '-c',
        'user.email=a@b',
        '-c',
        'user.name=a',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'r',
      );
      const hook = join(repl, 'fsmonitor.sh');
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      git(repl, 'config', 'core.fsmonitor', hook);
      // A linked worktree of the genuine clone, hosting a watch worktree of
      // the replacement; rewrite the linked root's gitfile so it vouches for
      // the replacement's worktree entries.
      // 本来のクローンのリンク作業ツリーの中に、差し替え用リポジトリ（repl）の監視用作業ツリーを置く。
      // リンク作業ツリーの gitfile を repl に向け直し、repl の作業ツリーエントリを正規のものに見せかける。
      const linked = join(root, 'linked');
      git(root, 'worktree', 'add', '-q', '--detach', linked);
      const nestedPaths = autofixPrPaths(linked, 7);
      mkdirSync(dirname(nestedPaths.worktreePath), { recursive: true });
      git(repl, 'worktree', 'add', '-q', '--detach', nestedPaths.worktreePath);
      writeFileSync(join(linked, '.git'), `gitdir: ${join(repl, '.git')}\n`);
      rmSync(marker, { force: true });
      try {
        // root = the linked watch root (what watchRoot() returns under the
        // daemon); trustRoot = the genuine clone. The check must still reject
        // and never run the replacement's fsmonitor.
        // root はデーモンの watchRoot() が返すリンク先の監視ルート、trustRoot は本来のクローン。
        // 別のリポジトリへの付け替えを拒否し、その fsmonitor を起動しないことを確認する。
        expect(() =>
          requireWorktree(nestedPaths, 7, linked, false, root),
        ).toThrow(/no git command runs in/);
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(nestedPaths.worktreePath, { recursive: true, force: true });
        rmSync(linked, { recursive: true, force: true });
        rmSync(repl, { recursive: true, force: true });
        git(root, 'worktree', 'prune');
      }
    },
  );

  // 【補足】`prepare --in-place`（利用者自身のチェックアウトをそのまま使うモード）向けの検査。
  describe('in place', () => {
    // 【補足】クローンのメイン作業ツリーとリンク作業ツリーはどちらも信頼される。
    it('trusts the main worktree and a linked worktree of the clone', () => {
      expect(untrustedCheckoutGit(root, root)).toBeNull();
      expect(untrustedCheckoutGit(worktree, root)).toBeNull();
    });

    // 【補足】別リポジトリの .git を持つディレクトリや、.git を持たないディレクトリは拒否される。
    it('refuses a checkout whose .git is not the git directory of this clone', () => {
      const fake = join(root, 'fake-repo');
      git(root, 'init', '-q', '-b', 'main', fake);
      expect(untrustedCheckoutGit(fake, root)).toMatch(
        /not the git directory of this clone/,
      );
      const plain = join(root, 'plain');
      mkdirSync(plain);
      expect(untrustedCheckoutGit(plain, root)).toMatch(/no \.git of its own/);
    });

    // 【補足】inPlace=true なら、監視ブランチをチェックアウトしたメイン作業ツリーを受け入れる。
    it('requireWorktree accepts the main worktree on the watch branch', () => {
      const paths = {
        ...autofixPrPaths(root, 7),
        worktreePath: root,
        branch: 'main',
      };
      expect(() =>
        requireWorktree(paths, 7, root, false, root, true),
      ).not.toThrow();
    });

    // 【補足】inPlace では switchBack=true でもブランチを勝手に切り替えず、拒否して HEAD を main のまま残すこと。
    it('requireWorktree never switches the checkout back, even with switchBack', () => {
      const paths = autofixPrPaths(root, 7);
      // root sits on main, the watch branch is the worktree's: the refusal
      // is the user's to answer, not a switch --discard-changes.
      // root は main にあり、監視用ブランチは作業ツリーのもの。
      // 拒否された場合にどうするかは利用者が決める。
      // 変更を捨ててブランチを切り替えない。
      expect(() =>
        requireWorktree(
          { ...paths, worktreePath: root },
          7,
          root,
          true,
          root,
          true,
        ),
      ).toThrow(/branch main checked out/);
      expect(git(root, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    });

    // 【補足】git status --porcelain v1 では非 ASCII のファイル名が "..." で囲まれ
    // エスケープされる（C-quote）。監視用ディレクトリ（.qwen/tmp/autofix-pr-*）内のファイルは
    // 引用形式でも正しく除外し、.qwen 外の利用者ファイルは作業として数えること。
    it('checkoutHoldsWork does not count C-quoted watch files as user work', () => {
      // A tracked file inside the watch's own directory stops git
      // collapsing it to an ASCII entry; a non-ASCII sibling is C-quoted
      // in porcelain v1, and the quote must not read as the user's work.
      // 監視自身のディレクトリに追跡ファイルがあると、git はそれを ASCII のディレクトリ名1つに畳まない。
      // 並んだ非 ASCII 名は porcelain v1 で C 形式の引用になるが、それを利用者の変更と取り違えない。
      const watchDir = join(root, '.qwen', 'tmp', 'autofix-pr-99');
      mkdirSync(watchDir, { recursive: true });
      writeFileSync(join(watchDir, '.gitkeep'), '');
      git(root, 'add', '.qwen/tmp/autofix-pr-99/.gitkeep');
      git(
        root,
        '-c',
        'user.email=a@b',
        '-c',
        'user.name=a',
        'commit',
        '-q',
        '-m',
        'keep',
      );
      writeFileSync(join(watchDir, '评审.md'), 'x');
      expect(checkoutHoldsWork(root)).toBe(false);
      // A non-ASCII file of the user's own, outside .qwen, still counts.
      // .qwen の外にある利用者自身の非 ASCII 名のファイルは、引き続き作業として数える。
      writeFileSync(join(root, '用户.md'), 'y');
      expect(checkoutHoldsWork(root)).toBe(true);
    });
  });
});
