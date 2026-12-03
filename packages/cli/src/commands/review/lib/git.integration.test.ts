/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real `git`. The bug these lock down only exists in git's own bookkeeping —
// a mocked child_process would happily "pass" against a fiction.
// 本物の `git` を使う。これらのテストが固定する不具合は git 自身の管理情報の中にしか存在しない。
// child_process をモックすると、作り話に対して平気で「合格」してしまう。
//
// 【補足】このファイルの役割: git.ts のうち、本物の git の挙動に依存する関数の結合テスト（integration test）。
//   - releaseWorktree: レビュー用ワークツリー（`git worktree add` で作る別の作業ディレクトリ）とそのブランチの登録を解放する。
//     手で消された・未登録の残骸・シンボリックリンク・git を起動できない・cwd が消えた等の異常系で、例外を投げず
//     { existed, freed, reason } を正しく報告することを検証する（呼び出し元は cleanup.ts と fetch-pr.ts の cleanStale）。
//   - gitRawTolerateDiff: `git diff --no-index` の終了コード 1（差分あり）を成功として扱い、出力のない 1 は失敗にする。
//   - gitProbe: 終了ステータス 0 / 1 / 128 / null（起動失敗・強制終了）を区別して返す。fetch-pr のテストはこのモジュールを
//     モックするので、本物のステータスを検証するのはここだけ。
//   - repoRoot: リンクされたワークツリーの中からでもメインワークツリーのパスを返す。
// 各テストは一時ディレクトリに git リポジトリを作り、process.chdir() でそこへ移動して実行する。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  existsSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  gitOpt,
  gitProbe,
  gitRawTolerateDiff,
  releaseWorktree,
  repoRoot,
} from './git.js';
import { NULL_DEVICE } from './diff-flags.js';
import { isolateHostGitConfig } from './test-utils.js';

// 【補足】テストごとの一時リポジトリ、元の作業ディレクトリ、ホストの git 設定を隔離するハンドル。
let repo: string;
let cwd: string;
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

// Git prints worktree paths with forward slashes on Windows, while
// `join`/`realpathSync` build backslash spellings there; compare both sides
// slash-normalized (the identity on POSIX).
// Windows では git はワークツリーのパスをスラッシュで出力するが、`join` / `realpathSync` はバックスラッシュで組み立てる。
// そのため両側をスラッシュに正規化して比較する（POSIX では何も変わらない）。
const fwd = (value: string): string => value.replace(/\\/g, '/');

beforeEach(() => {
  // Canonical: `tmpdir()` can sit behind a symlink — on macOS `/var` →
  // `/private/var` — while git prints canonical paths and `process.cwd()`
  // answers canonically after a `chdir`. R32-2's release runs from the
  // launch worktree, so its ancestor walk never meets the raw fixture root
  // and stops at that symlink before the remove it stages around. Where the
  // canonical path does not contain the raw spelling (macOS's happens to),
  // the `not.toContain(join(repo, …))` checks below would also pass
  // vacuously.
  // 正規化したパスを使う: `tmpdir()` はシンボリックリンクの先にあることがある（macOS では `/var` → `/private/var`）。
  // 一方 git は正規のパスを出力し、`process.cwd()` も `chdir` 後は正規のパスを返す。R32-2 の解放処理は起動ワークツリーから実行されるので、
  // 祖先をたどる処理が生のテスト用ルートに出会わず、その周囲で行う削除の前にそのシンボリックリンクで止まってしまう。
  // また、正規のパスが生の表記を含まない場合（macOS ではたまたま含む）、下の `not.toContain(join(repo, …))` の検査は無意味に通ってしまう。
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'review-wt-')));

  // Isolate the fixture from the developer's git environment (shared
  // helper — see isolateHostGitConfig for the incident class). Without it,
  // `git init` loads their templates and the commit below runs their
  // `core.hooksPath` hooks — a targeted run visibly executed configured
  // pre-commit, prepare-commit-msg, commit-msg, post-commit and post-checkout
  // hooks — and a global `commit.gpgsign=true` fails the suite for want of
  // a key. The wrappers under test read `process.env` per call, so setting
  // it here reaches them.
  // テスト用リポジトリを開発者の git 環境から隔離する（共通の補助関数。事故の種類は isolateHostGitConfig を参照）。
  // これがないと `git init` が開発者のテンプレートを読み込み、下のコミットで開発者の `core.hooksPath` のフックが動く
  // （対象を絞った実行で、設定済みの pre-commit、prepare-commit-msg、commit-msg、post-commit、post-checkout フックが実際に動いた）。
  // またグローバルの `commit.gpgsign=true` があると鍵がなくてスイートが失敗する。テスト対象のラッパーは呼び出しごとに `process.env` を読むので、
  // ここで設定すればそれらに届く。
  gitIsolation = isolateHostGitConfig();

  git('init', '-q', '--template=', '.');
  git('config', 'user.email', 'a@b');
  git('config', 'user.name', 'a');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(repo, '.no-such-hooks'));
  git('commit', '-q', '--allow-empty', '--no-verify', '-m', 'init');
  cwd = process.cwd();
  // `releaseWorktree` shells out to `git` with no cwd, so it acts on the
  // process's directory. Point that at the fixture.
  // `releaseWorktree` は cwd を指定せずに `git` を起動するので、プロセスの作業ディレクトリに対して動く。それをテスト用リポジトリに向ける。
  process.chdir(repo);
});

afterEach(() => {
  process.chdir(cwd);
  rmSync(repo, { recursive: true, force: true });
  gitIsolation.dispose();
});

// 【補足】releaseWorktree の各状況での振る舞いを検証する。existed は「解放前にパスに何かあったか」、freed は「今は空いているか」、
// reason は existed && !freed のときの理由。「消えた」と言いながら git の登録やブランチが残っていると、次の `worktree add` や
// `branch -D` が失敗し、同じ PR を二度とレビューできなくなる（デッドロック）ため、実際の git の状態（worktree list 等）でも確認している。
describe('releaseWorktree', () => {
  it('removes a live worktree and reports that it was there', () => {
    git('worktree', 'add', '-q', 'wt', '-b', 'topic');
    expect(existsSync(join(repo, 'wt'))).toBe(true);

    expect(releaseWorktree(join(repo, 'wt'))).toMatchObject({
      existed: true,
      freed: true,
    });

    expect(existsSync(join(repo, 'wt'))).toBe(false);
    // Not `.not.toContain('wt')` — the fixture's own path holds that substring.
    // `.not.toContain('wt')` にしないのは、テスト用リポジトリ自身のパスがその部分文字列を含むため。
    expect(fwd(git('worktree', 'list'))).not.toContain(fwd(join(repo, 'wt')));
  });

  it('removes an unregistered non-empty leftover git no longer tracks', () => {
    // A crashed run can leave a directory at the worktree path that git does not
    // track as a worktree. `git worktree remove` says "not a working tree" and
    // leaves it, and a non-empty one then blocks the next `worktree add` with
    // `already exists`. releaseWorktree must still leave the path gone.
    // 異常終了した実行が、git がワークツリーとして追跡していないディレクトリをワークツリーのパスに残すことがある。
    // `git worktree remove` は「not a working tree」と言ってそれを残し、中身があると次の `worktree add` が `already exists` で止まる。
    // それでも releaseWorktree はパスを空にしなければならない。
    mkdirSync(join(repo, 'wt', 'junk'), { recursive: true });
    writeFileSync(join(repo, 'wt', 'junk', 'f'), 'x');
    // Negative control: it is not a registered worktree.
    // 対照確認（negative control）: これは登録されたワークツリーではない。
    expect(fwd(git('worktree', 'list'))).not.toContain(fwd(join(repo, 'wt')));

    expect(releaseWorktree(join(repo, 'wt'))).toMatchObject({
      existed: true,
      freed: true,
    });

    expect(existsSync(join(repo, 'wt'))).toBe(false);
    // And the path is reusable — the `already exists` wedge is gone.
    // そしてパスは再利用できる。`already exists` による詰まりは解消している。
    expect(() =>
      git('worktree', 'add', '-q', 'wt', '-b', 'topic'),
    ).not.toThrow();
  });

  it('frees a path whose directory was deleted by hand', () => {
    // What `rm -rf .qwen/tmp` does to a review worktree.
    // `rm -rf .qwen/tmp` がレビュー用ワークツリーに対して起こすこと。
    git('worktree', 'add', '-q', 'wt', '-b', 'topic');
    rmSync(join(repo, 'wt'), { recursive: true, force: true });

    // Negative control: without the prune, git refuses to reuse the path.
    // 対照確認: prune しないと、git はそのパスの再利用を拒否する。
    expect(() => git('worktree', 'add', 'wt', 'topic')).toThrow(
      /missing but already registered/,
    );

    // Nothing was there: not an existence, and nothing to free.
    // 何もなかった: 存在しておらず、解放するものもない。
    expect(releaseWorktree(join(repo, 'wt'))).toMatchObject({
      existed: false,
      freed: false,
    });
    expect(() => git('worktree', 'add', '-q', 'wt', 'topic')).not.toThrow();
  });

  it('unlocks the branch a phantom worktree still holds checked out', () => {
    // The other half of the deadlock: `cleanStale` deletes the review branch
    // after freeing the worktree, and `branch -D` fails while the phantom
    // registration claims it.
    // デッドロックのもう半分: `cleanStale` はワークツリーを解放した後にレビュー用ブランチを削除するが、
    // 幻の登録がそのブランチを使用中と主張している間は `branch -D` が失敗する。
    git('worktree', 'add', '-q', 'wt', '-b', 'qwen-review/pr-1');
    rmSync(join(repo, 'wt'), { recursive: true, force: true });

    expect(() => git('branch', '-D', 'qwen-review/pr-1')).toThrow(
      /used by worktree|checked out/,
    );

    releaseWorktree(join(repo, 'wt'));
    expect(() => git('branch', '-D', 'qwen-review/pr-1')).not.toThrow();
  });

  it('is a no-op when there is nothing registered', () => {
    expect(releaseWorktree(join(repo, 'never-existed'))).toMatchObject({
      existed: false,
      freed: false,
    });
    expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1);
  });

  it('does not throw when git itself fails', () => {
    // `releaseWorktree` is called on the cleanup path, where throwing would
    // mask the error that got us there.
    // `releaseWorktree` は後始末の経路で呼ばれる。そこで例外を投げると、そこに至った元のエラーを覆い隠してしまう。
    process.chdir(tmpdir()); // not a repo （リポジトリではない）
    expect(() => releaseWorktree('/nonexistent/wt')).not.toThrow();
  });

  it('unlinks a symlink at the path instead of releasing the worktree it points at', () => {
    // `existsSync` follows a LIVE link and `git worktree remove --force`
    // resolves it — together they delete whichever registered worktree the
    // link names (the user's own, another review's live tree) while
    // reporting this path as swept. `cleanStale` releases with no guard of
    // its own, so the guard lives at this choke point.
    // `existsSync` は生きているリンクをたどり、`git worktree remove --force` はリンクを解決する。両者が組み合わさると、
    // リンクが指す登録済みワークツリー（利用者自身のもの、別のレビューの使用中のツリー）を削除しつつ、このパスを片付けたと報告してしまう。
    // `cleanStale` は自前のガードなしに解放するので、ガードはこの関所（choke point）に置く。
    git('worktree', 'add', '-q', 'victim', '-b', 'victim-topic');
    writeFileSync(join(repo, 'victim', 'keep.txt'), 'must survive\n');
    symlinkSync(join(repo, 'victim'), join(repo, 'wt-link'));

    expect(releaseWorktree(join(repo, 'wt-link'))).toMatchObject({
      existed: true,
      freed: true,
    });

    expect(existsSync(join(repo, 'wt-link'))).toBe(false);
    // The victim is still registered AND still on disk. `realpathSync`,
    // because git prints the CANONICAL path and `tmpdir()` is a symlink on
    // macOS (`/var` → `/private/var`): the raw spelling passes there only by
    // accident — the canonical path happens to contain it as a substring —
    // and would not on a Linux fixture reached through a symlinked ancestor.
    // 被害者側（victim）は登録されたままで、ディスク上にも残っている。`realpathSync` を使うのは、git が正規のパスを出力し、
    // macOS では `tmpdir()` がシンボリックリンク（`/var` → `/private/var`）だから。生の表記がそこで通るのは偶然
    // （正規のパスがたまたま部分文字列として含む）にすぎず、シンボリックリンクの祖先を経由する Linux のテスト環境では通らない。
    expect(fwd(git('worktree', 'list'))).toContain(
      fwd(join(realpathSync(repo), 'victim')),
    );
    expect(existsSync(join(repo, 'victim', 'keep.txt'))).toBe(true);
  });

  it('refuses to release through an ANCESTOR symlink, which lstat cannot see', () => {
    // `lstatSync` dereferences every component except the last, so the leaf
    // guard below is blind one level up: a link at `.qwen/tmp` leaves every
    // path under it looking like an ordinary directory while
    // `git worktree remove --force` and the `rmSync` fallback both land in
    // whatever checkout it names. `runCleanup` refuses its whole sweep on
    // this; `cleanStale` releases with no guard of its own, so the refusal
    // belongs here where every caller inherits it.
    // `lstatSync` は最後以外のすべての要素を解決するので、下の末端のガードは 1 階層上が見えない。`.qwen/tmp` にリンクがあると、
    // その下のどのパスも普通のディレクトリに見える一方、`git worktree remove --force` と `rmSync` の代替処理はどちらもリンク先のチェックアウトに及ぶ。
    // `runCleanup` はこの場合に片付け全体を拒否するが、`cleanStale` は自前のガードなしに解放するので、
    // 拒否はすべての呼び出し元が受け継げるここに置く。
    mkdirSync(join(repo, 'real'));
    git('worktree', 'add', '-q', join('real', 'victim'), '-b', 'victim-topic');
    writeFileSync(join(repo, 'real', 'victim', 'keep.txt'), 'must survive\n');
    symlinkSync(join(repo, 'real'), join(repo, 'link'));

    const got = releaseWorktree(join(repo, 'link', 'victim'));

    expect(got.freed).toBe(false);
    expect(got.reason).toContain('symlink');
    // Registered and on disk, both.
    // 登録もディスク上の実体も、両方残っている。
    expect(fwd(git('worktree', 'list'))).toContain(
      fwd(join(realpathSync(repo), 'real', 'victim')),
    );
    expect(existsSync(join(repo, 'real', 'victim', 'keep.txt'))).toBe(true);
  });

  it('unlinks a DANGLING symlink, which existsSync cannot see', () => {
    // `existsSync` reports a dangling link as never existed, so the removal
    // skips it — while the link still wedges the next `worktree add` at the
    // path with `already exists`.
    // `existsSync` はリンク切れ（dangling）のリンクを「存在しない」と報告するので、削除がそれを飛ばしてしまう。
    // しかしリンクは残り、次の `worktree add` を `already exists` で止める。
    symlinkSync(join(repo, 'never-existed'), join(repo, 'wt-link'));

    expect(releaseWorktree(join(repo, 'wt-link'))).toMatchObject({
      existed: true,
      freed: true,
    });

    expect(existsSync(join(repo, 'wt-link'))).toBe(false);
    // The path is reusable — the wedge is gone.
    // パスは再利用できる。詰まりは解消している。
    expect(() =>
      git('worktree', 'add', '-q', 'wt-link', '-b', 'topic2'),
    ).not.toThrow();
  });

  it('reports the symlink arm could not even ASK git to prune', () => {
    // The symlink arm has the same hole the main arm had: `prune` never
    // asked (spawn ENOENT, the timeout kill) used to read as "no objection"
    // while the link was unlinked and reported removed — `freed: true` over
    // a surviving registration. The tree is registered BEFORE the link is
    // stood in for it, and the prune that could not run is the one that
    // clears it.
    // シンボリックリンク側の分岐にも、主分岐にあったのと同じ穴があった: 一度も依頼できなかった `prune`（起動時の ENOENT、タイムアウトの kill）を
    // 「異論なし」と読み、リンクを削除して「削除した」と報告していた。つまり登録が残っているのに `freed: true` になる。
    // ここではリンクを置く前にツリーを登録しておき、実行できなかった prune こそがそれを消すはずのものになっている。
    git('worktree', 'add', '-q', 'wt', '-b', 'topic');
    const adminEntry = join(repo, '.git', 'worktrees', 'wt');
    rmSync(join(repo, 'wt'), { recursive: true, force: true });
    symlinkSync(join(repo, 'wt'), join(repo, 'wt'));

    const savedPath = process.env['PATH'];
    let got: ReturnType<typeof releaseWorktree> | undefined;
    try {
      process.env['PATH'] = join(repo, 'no-such-bin');
      got = releaseWorktree(join(repo, 'wt'));
    } finally {
      process.env['PATH'] = savedPath;
    }

    // The link is unlinked (the path is clear), but the registration
    // survived a prune that never ran — so freed is false with a reason.
    // リンクは削除される（パスは空く）が、登録は実行されなかった prune の後も残る。だから freed は false で、理由が付く。
    expect(got).toMatchObject({ existed: true, freed: false });
    expect(got?.reason).toContain('could not be run at all');
    expect(existsSync(join(adminEntry, 'gitdir'))).toBe(true);
    // Restored, a real prune clears it and the path is reusable.
    // PATH を戻せば本物の prune が登録を消し、パスは再利用できる。
    expect(releaseWorktree(join(repo, 'wt'))).toMatchObject({
      existed: false,
      freed: false,
    });
    expect(existsSync(join(adminEntry, 'gitdir'))).toBe(false);
    expect(() =>
      git('worktree', 'add', '-q', 'wt', '-b', 'topic2'),
    ).not.toThrow();
  });

  it('reports the release it could not even ASK git to make', () => {
    // `{status: null, refusal: null}` is the probe's third shape: spawn
    // ENOENT or the timeout kill — git was never asked. Keying "not freed"
    // on the refusal alone read that as "no objection", while the rmSync
    // fallback cleared the DIRECTORY anyway, so the result certified
    // `freed: true` over a registration and branch that both survived — and
    // the next `worktree add` met "missing but already registered". Driven
    // with a stripped PATH, the pattern this file's gitProbe block uses.
    // `{status: null, refusal: null}` は確認関数（probe）の 3 つ目の形で、起動時の ENOENT かタイムアウトの kill、つまり git に一度も依頼していない。
    // 「解放されていない」を refusal だけで判定すると、これを「異論なし」と読んでしまう。一方 rmSync の代替処理はディレクトリを消してしまうので、
    // 登録とブランチが両方残っているのに結果は `freed: true` と認定し、次の `worktree add` が「missing but already registered」に当たっていた。
    // このファイルの gitProbe のブロックと同じ方法で、PATH を空にして（git が見つからない状態にして）再現する。
    git('worktree', 'add', '-q', 'wt', '-b', 'topic');
    const savedPath = process.env['PATH'];
    let got: ReturnType<typeof releaseWorktree> | undefined;
    try {
      process.env['PATH'] = join(repo, 'no-such-bin');
      got = releaseWorktree(join(repo, 'wt'));
    } finally {
      process.env['PATH'] = savedPath;
    }

    expect(got).toMatchObject({ existed: true, freed: false });
    // `reason` set whenever `existed && !freed` — cleanup prints it.
    // `existed && !freed` のときは必ず `reason` が設定される。cleanup はそれを表示する。
    expect(got?.reason).toBeTruthy();
    // The directory IS gone (rmSync is not git); the registration survived.
    // ディレクトリは消えている（rmSync は git ではないので動く）が、登録は残っている。
    expect(existsSync(join(repo, 'wt'))).toBe(false);
    expect(fwd(git('worktree', 'list'))).toContain(
      fwd(join(realpathSync(repo), 'wt')),
    );
    // Restored, a real prune clears the registration and the path is
    // reusable — the wedge the false `freed` would have hidden.
    // PATH を戻せば本物の prune が登録を消し、パスは再利用できる。誤った `freed` が隠していたはずの詰まりである。
    expect(releaseWorktree(join(repo, 'wt'))).toMatchObject({
      existed: false,
      freed: false,
    });
    expect(() =>
      git('worktree', 'add', '-q', 'wt', '-b', 'topic2'),
    ).not.toThrow();
  });

  // The two arms below steer ONE probe each to a null status with a shim
  // `git` that kills itself for the chosen subcommand — the same
  // `{status: null}` shape the timeout kill leaves. `sh` is the fixture's
  // interpreter, so neither arm exists on Windows.
  // 下の 2 つのケースは、選んだサブコマンドのときだけ自分自身を kill する代役（shim）の `git` を使い、確認関数のどれか 1 つだけを
  // null ステータスにする。タイムアウトの kill が残すのと同じ `{status: null}` の形である。テスト用のインタープリタが `sh` なので、
  // どちらのケースも Windows には存在しない。
  // 【補足】shimKilling() は PATH の先頭に置くディレクトリを作り、その中の `git` スクリプトが `$1 $2` が指定と一致したら
  // SIGTERM で自殺し、それ以外は本物の git に exec で処理を渡す。
  const itWhereShExists = it.skipIf(process.platform === 'win32');
  const shimKilling = (sub: string, arg: string): string => {
    const dir = join(repo, `git-shim-${sub}`);
    mkdirSync(dir, { recursive: true });
    const realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    writeFileSync(
      join(dir, 'git'),
      `#!/bin/sh\nif [ "$1" = ${sub} ] && [ "$2" = ${arg} ]; then kill -TERM $$; fi\nexec ${realGit} "$@"\n`,
      { mode: 0o755 },
    );
    return dir;
  };

  itWhereShExists(
    'reports freed when the remove never answered but the prune after it ran (R31-1)',
    () => {
      // The alarm used to OR the REMOVE probe's null status into a verdict
      // whose reason text is about the PRUNE — so a killed `worktree remove`
      // followed by a healthy prune reported `freed: false`, "not pruned",
      // over a release that had actually completed, and cleanup withheld the
      // lease on it. The registration is cleared by EITHER arm — a
      // successful remove, or a prune over the rmSync'd path — so only a
      // prune that never answered is "not freed".
      // 以前の判定は、remove の確認関数の null ステータスを、理由の文言が prune について述べている判定に OR で混ぜていた。
      // そのため kill された `worktree remove` の後に正常な prune が続くと、実際には完了している解放について `freed: false`・「not pruned」と報告し、
      // cleanup はそのリース（lease）を保留していた。登録はどちらの分岐でも消える（remove の成功、または rmSync したパスへの prune）ので、
      // 「解放されていない」のは prune が応答しなかった場合だけである。
      git('worktree', 'add', '-q', 'wt', '-b', 'topic');
      const shim = shimKilling('worktree', 'remove');
      const savedPath = process.env['PATH'];
      let got: ReturnType<typeof releaseWorktree> | undefined;
      try {
        process.env['PATH'] = `${shim}:${savedPath}`;
        got = releaseWorktree(join(repo, 'wt'));
      } finally {
        process.env['PATH'] = savedPath;
      }

      expect(got).toEqual({ existed: true, freed: true, reason: undefined });
      // Ground truth, not the verdict's word: the registration is gone and
      // the branch deletable — the release the old disjunction misreported.
      // 判定の言い分ではなく実際の状態で確認する: 登録は消え、ブランチは削除できる。以前の OR 条件が誤って報告していた解放である。
      expect(fwd(git('worktree', 'list'))).not.toContain(fwd(join(repo, 'wt')));
      expect(() => git('branch', '-D', 'topic')).not.toThrow();
    },
  );

  itWhereShExists(
    'reports freed when the remove succeeded and only the follow-up prune never answered (R28-11)',
    () => {
      // The mirror arm of the same miskeying: `worktree remove --force`
      // SUCCEEDED — directory and registration both cleared — and only the
      // trailing prune (a no-op in that state) could not be spawned, yet the
      // verdict read `freed: false` with a reason asserting the registration
      // and branch survived; cleanup turned that into failedDestruction and
      // skipped the lease release, wedging the PR for every later review.
      // 同じ取り違えの鏡像の分岐: `worktree remove --force` は成功し（ディレクトリも登録も消えた）、後続の prune（その状態では何もしない）だけが
      // 起動できなかった。それなのに判定は `freed: false` で、登録とブランチが残っていると主張する理由を付けていた。
      // cleanup はそれを failedDestruction に変えてリースの解放を飛ばし、その PR は以後のすべてのレビューで詰まっていた。
      git('worktree', 'add', '-q', 'wt', '-b', 'topic');
      const shim = shimKilling('worktree', 'prune');
      const savedPath = process.env['PATH'];
      let got: ReturnType<typeof releaseWorktree> | undefined;
      try {
        process.env['PATH'] = `${shim}:${savedPath}`;
        got = releaseWorktree(join(repo, 'wt'));
      } finally {
        process.env['PATH'] = savedPath;
      }

      expect(got).toEqual({ existed: true, freed: true, reason: undefined });
      expect(fwd(git('worktree', 'list'))).not.toContain(fwd(join(repo, 'wt')));
      expect(() => git('branch', '-D', 'topic')).not.toThrow();
    },
  );

  itWhereShExists(
    'reports freed when the remove answered 0 and only the prune was REFUSED (R32-2)',
    () => {
      // The refusal arm of the miskeying the two cases above pin for the
      // null-status arm. Each probe re-asks `launchDirRefusal()` from
      // scratch, so the two can disagree — and the disjunct that forced
      // `freed: false` on `removed?.refusal ?? pruned.refusal` was NOT gated
      // on "neither arm cleared the registration", while `couldNotRun`
      // beside it was. So a refusal landing on either probe negated a
      // release the other had completed.
      //
      // Staged with real git and no mocks: the launch directory is inside a
      // `.qwen/tmp` spelling, so the gate consults the kernel; the shim
      // renames that directory out from under the process AFTER the remove
      // has answered 0, which splits the cached spelling from the kernel's
      // and refuses the prune alone. The mirror direction (a refused remove
      // whose follow-up prune clears the registration) is the same
      // expression with the arms swapped.
      // The launch directory is a LINKED worktree under the marker, which
      // is the geometry the gate is written for: a plain directory in the
      // main checkout is refused outright by the common-dir question, so the
      // remove would never reach git at all.
      // 上の 2 つのケースが null ステータスの分岐について固定した取り違えの、refusal（拒否）側の分岐。各確認関数は `launchDirRefusal()` を
      // 毎回最初から問い直すので、2 つの答えが食い違い得る。そして `removed?.refusal ?? pruned.refusal` で `freed: false` を強制する選言は
      // 「どちらの分岐も登録を消さなかった」ことを条件にしていなかった（隣の `couldNotRun` は条件にしていた）。
      // そのため、どちらかの確認関数で拒否が出ると、もう一方が完了させた解放まで否定していた。
      //
      // 本物の git でモックなしに再現する: 起動ディレクトリを `.qwen/tmp` という表記の中に置くので、ゲートはカーネルに問い合わせる。
      // shim は remove が 0 を返した「後」にそのディレクトリをプロセスの足元から改名し、キャッシュされた表記とカーネルの表記を食い違わせて、
      // prune だけを拒否させる。逆方向（拒否された remove の後、prune が登録を消す）は、分岐を入れ替えた同じ式である。
      // 起動ディレクトリはマーカーの下にある「リンクされた」ワークツリーで、これがゲートの想定する形である。メインのチェックアウト内の
      // 普通のディレクトリだと共通ディレクトリ（common-dir）の問いで即座に拒否され、remove が git に届くことすらない。
      const launch = join(repo, '.qwen', 'tmp', 'launch-wt');
      git('worktree', 'add', '-q', '--detach', launch, 'HEAD');
      git('worktree', 'add', '-q', 'wt', '-b', 'topic');

      const shimDir = join(repo, 'git-shim-rename');
      mkdirSync(shimDir, { recursive: true });
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shimDir, 'git'),
        `#!/bin/sh\n` +
          `if [ "$1" = worktree ] && [ "$2" = remove ]; then\n` +
          `  ${realGit} "$@"; st=$?\n` +
          `  mv "${launch}" "${join(repo, '.qwen', 'tmp', 'renamed')}"\n` +
          `  exit $st\n` +
          `fi\n` +
          `exec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );

      const savedPath = process.env['PATH'];
      let got: ReturnType<typeof releaseWorktree> | undefined;
      process.chdir(launch);
      try {
        process.env['PATH'] = `${shimDir}:${savedPath}`;
        got = releaseWorktree(join(repo, 'wt'));
      } finally {
        process.env['PATH'] = savedPath;
        process.chdir(repo);
      }

      // The premise, pinned rather than assumed: the prune really was
      // REFUSED (a launch-dir verdict), not merely unable to run — otherwise
      // this case would be re-testing the null-status arm above.
      // 前提を仮定せずに固定する: prune は単に実行できなかったのではなく、本当に拒否された（起動ディレクトリによる判定）。
      // そうでなければ、このケースは上の null ステータスの分岐を再テストしているだけになる。
      process.chdir(join(repo, '.qwen', 'tmp', 'renamed'));
      try {
        expect(gitProbe('worktree', 'prune').refusal).toBeTruthy();
      } finally {
        process.chdir(repo);
      }

      expect(got).toEqual({ existed: true, freed: true, reason: undefined });
      // Ground truth, not the verdict's word: `remove` cleared the
      // registration itself, so the release the refusal used to negate had
      // in fact completed.
      // 判定の言い分ではなく実際の状態で確認する: `remove` 自身が登録を消したので、拒否が否定していた解放は実際には完了していた。
      expect(fwd(git('worktree', 'list'))).not.toContain(fwd(join(repo, 'wt')));
      expect(() => git('branch', '-D', 'topic')).not.toThrow();
    },
  );

  it('degrades through the result — never throws — when the cwd is deleted mid-release', (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    // The never-throws contract starts before the first git call: `resolve`
    // of the RELATIVE path production callers pass reads the cwd, and so does
    // `redirectedAncestor`'s default `stopAt = process.cwd()` — both threw
    // `uv_cwd` ENOENT here once the directory was gone, ahead of every
    // degradation the probe carries.
    // 「例外を投げない」契約は最初の git 呼び出しより前から始まる: 本番の呼び出し元が渡す相対パスの `resolve` は cwd を読み、
    // `redirectedAncestor` の既定値 `stopAt = process.cwd()` も同様である。ディレクトリが消えると、確認関数が持つどの代替処理よりも前に、
    // 両方が `uv_cwd` の ENOENT を投げていた。
    git('worktree', 'add', '-q', 'wt', '-b', 'topic');
    const gone = join(repo, 'gone');
    mkdirSync(gone);
    process.chdir(gone);
    let got: ReturnType<typeof releaseWorktree> | undefined;
    try {
      rmSync(gone, { recursive: true, force: true });
      // The precondition, asserted rather than assumed.
      // 前提条件を、仮定せずに検証する。
      expect(process.cwd).toThrow(/uv_cwd/);
      expect(() => {
        got = releaseWorktree('wt');
      }).not.toThrow();
    } finally {
      process.chdir(repo);
    }
    expect(got).toMatchObject({ existed: true, freed: false });
    expect(got?.reason).toBeTruthy();
    // Nothing was removed — and the release retried from a live cwd completes.
    // 何も削除されておらず、生きている cwd から解放をやり直せば完了する。
    expect(existsSync(join(repo, 'wt'))).toBe(true);
    expect(releaseWorktree(join(repo, 'wt'))).toMatchObject({
      existed: true,
      freed: true,
    });
  });
});

// 【補足】`git diff --no-index -- <ヌルデバイス> <ファイル>` は未追跡の新規ファイルを差分として取り出す方法で、差分があると終了コード 1 になる。
// 終了コード 1 でも出力があれば差分として返し、出力が空なら失敗として例外を投げることを検証する。
describe('gitRawTolerateDiff', () => {
  it('returns the diff when git exits 1 because the inputs differ', () => {
    writeFileSync(join(repo, 'new.ts'), 'export const a = 1;\n');
    const out = gitRawTolerateDiff(
      '-C',
      repo,
      'diff',
      '--no-index',
      '--',
      NULL_DEVICE,
      'new.ts',
    );
    expect(out.toString('utf8')).toContain('+++ b/new.ts');
  });

  it('throws when git exits 1 with NO output — that is a failure, not a diff', () => {
    // The distinction this whole helper turns on. `git diff --no-index` against
    // a **directory** — which is what an embedded git repo or a symlink to one
    // looks like coming out of `ls-files --others` — also exits 1, but with
    // empty stdout and an error on stderr.
    //
    // An empty `Buffer` is a truthy object. A guard of `e.status === 1 &&
    // e.stdout` therefore accepted that as a successful diff of nothing, and the
    // caller went on to record the path as reviewed. Exit 1 with no output must
    // fail loudly so the caller can record the truth instead.
    // この補助関数の要となる区別。**ディレクトリ**（`ls-files --others` から出てくる埋め込み git リポジトリや、それへのシンボリックリンクがこう見える）
    // に対する `git diff --no-index` も終了コード 1 で終わるが、標準出力は空で、標準エラーにエラーが出る。
    //
    // 空の `Buffer` は真と評価されるオブジェクトである。そのため `e.status === 1 && e.stdout` というガードは、それを「何もない差分の成功」として受け入れ、
    // 呼び出し元はそのパスをレビュー済みとして記録していた。出力なしの終了コード 1 は大きな音を立てて失敗し、呼び出し元が事実を記録できるようにしなければならない。
    mkdirSync(join(repo, 'subdir'));
    writeFileSync(join(repo, 'subdir', 'inner.ts'), 'export const b = 2;\n');
    expect(() =>
      gitRawTolerateDiff(
        '-C',
        repo,
        'diff',
        '--no-index',
        '--',
        NULL_DEVICE,
        'subdir',
      ),
    ).toThrow();
  });
});

describe('gitProbe — the exit status the anchor taxonomy rests on', () => {
  // Every fetch-pr test mocks this module, so nothing else consumes the real
  // `status`. A rewrite returning `{status: 1}` for every failure, or
  // dropping the field, would reclassify every deterministic anchor refusal
  // as retryable infrastructure (and vice versa) with the whole suite green.
  // fetch-pr のテストはすべてこのモジュールをモックするので、本物の `status` を使う箇所は他にない。
  // すべての失敗に `{status: 1}` を返したり、このフィールドを落としたりする書き換えがあると、確定的な起点（anchor）の拒否がすべて
  // 再試行可能なインフラ障害に（またはその逆に）分類し直されるのに、スイート全体は通ってしまう。
  // 【補足】0（はい/成功）、1（述語の「いいえ」）、128（エラー）、null（起動不可）を区別できることを、実際の git で 1 つずつ確認する。
  it('reports 0, the predicate NO, and an error apart from each other', () => {
    const repo = mkdtempSync(join(tmpdir(), 'gitprobe-'));
    try {
      execFileSync('git', ['init', '-q', repo], { stdio: 'pipe' });
      execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@b.c']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 'a']);
      writeFileSync(join(repo, 'f.txt'), 'x\n');
      execFileSync('git', ['-C', repo, 'add', 'f.txt'], { stdio: 'pipe' });
      execFileSync('git', ['-C', repo, 'commit', '-qm', 'one'], {
        stdio: 'pipe',
      });
      const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();

      // 0: the object is here.
      // 0: オブジェクトは存在する。
      expect(gitProbe('-C', repo, 'cat-file', '-e', head).status).toBe(0);
      // 1: a well-formed FULL sha this history does not hold — the
      // definitive no.
      // 1: 形式は正しい完全な SHA だが、この履歴には存在しない。確定的な「いいえ」。
      expect(
        gitProbe('-C', repo, 'cat-file', '-e', '0'.repeat(40)).status,
      ).toBe(1);
      // 128: not a valid object NAME — what git says for an abbreviation
      // that resolves to nothing. Deterministic too, which is why
      // `commitExists` treats it as absence rather than as a failure.
      // 128: 有効なオブジェクト名ではない。何にも解決されない短縮形に対して git が返す値。これも確定的なので、
      // `commitExists` はこれを失敗ではなく「存在しない」として扱う。
      expect(gitProbe('-C', repo, 'cat-file', '-e', '0000000').status).toBe(
        128,
      );
      // The predicate's own yes, its no, and its error — all three, from
      // real git. `--is-ancestor` is the one probe whose three answers the
      // reason taxonomy splits three ways, and this describe is the only
      // consumer of a REAL status anywhere (every fetch-pr test mocks
      // `./lib/git.js`), so a wrapper change that surfaced the predicate's
      // NO as an error status would rename every deterministic
      // `not-an-ancestor` refusal to the retryable `capture-failed` with
      // nothing red.
      // 述語の「はい」「いいえ」「エラー」の 3 つすべてを本物の git から得る。`--is-ancestor` は、理由の分類がその 3 つの答えを 3 通りに分ける
      // 唯一の確認であり、本物のステータスを使うのはどこを探してもこの describe だけである（fetch-pr のテストはすべて `./lib/git.js` をモックする）。
      // そのため、述語の「いいえ」をエラーのステータスとして返すようなラッパーの変更があると、確定的な `not-an-ancestor` の拒否がすべて
      // 再試行可能な `capture-failed` に名前を変えるのに、何も赤くならない。
      writeFileSync(join(repo, 'f.txt'), 'y\n');
      execFileSync('git', ['-C', repo, 'add', 'f.txt'], { stdio: 'pipe' });
      execFileSync('git', ['-C', repo, 'commit', '-qm', 'two'], {
        stdio: 'pipe',
      });
      const newer = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim();

      // 0: yes — a commit is its own ancestor, and the older is the newer's.
      // 0: はい。コミットは自分自身の祖先であり、古いコミットは新しいコミットの祖先である。
      expect(
        gitProbe('-C', repo, 'merge-base', '--is-ancestor', head, head).status,
      ).toBe(0);
      expect(
        gitProbe('-C', repo, 'merge-base', '--is-ancestor', head, newer).status,
      ).toBe(0);
      // 1: no — the newer commit is not an ancestor of the older.
      // 1: いいえ。新しいコミットは古いコミットの祖先ではない。
      expect(
        gitProbe('-C', repo, 'merge-base', '--is-ancestor', newer, head).status,
      ).toBe(1);
      // 128: not a valid object name — an ERROR, not a no. This is the
      // status `commitExists`/`resolveCommit` must settle before ancestry is
      // ever asked, since the predicate cannot answer it.
      // 128: 有効なオブジェクト名ではない。「いいえ」ではなくエラーである。述語はこれに答えられないので、
      // 祖先関係を問う前に `commitExists` / `resolveCommit` が決着を付けておかなければならないステータスである。
      expect(
        gitProbe(
          '-C',
          repo,
          'merge-base',
          '--is-ancestor',
          '0'.repeat(40),
          head,
        ).status,
      ).toBe(128);

      // The `out` half, from real git. `resolveCommit` returns this value
      // verbatim as the anchor's `diffBase`, so the trim is load-bearing: a
      // refactor dropping it makes `resolved === fetchedSha` false and
      // `merge-base --is-ancestor "<sha>\n" <head>` exit 128 → the anchor is
      // called `capture-failed` and retried forever. On Windows, where
      // rev-parse output carries CRLF, that is the DEFAULT shape, not a mutant.
      // `out` の側も本物の git から確認する。`resolveCommit` はこの値をそのまま起点の `diffBase` として返すので、trim が欠かせない。
      // trim を落とすリファクタリングをすると `resolved === fetchedSha` が偽になり、`merge-base --is-ancestor "<sha>\n" <head>` が 128 で終わる。
      // すると起点は `capture-failed` と呼ばれ、永遠に再試行される。rev-parse の出力が CRLF を含む Windows では、それが既定の形であって変異体（mutant）ではない。
      expect(gitProbe('-C', repo, 'rev-parse', `${head}^{commit}`).out).toBe(
        head,
      );

      // `status: null` — no exit code at all, which is what a spawn failure
      // or a timeout kill leaves. It is the whole reason the probe returns a
      // nullable status instead of a number: this is the retryable half of
      // the split, and every fetch-pr test mocks `./lib/git.js`, so nothing
      // else exercises the real catch. A mutant returning a number here reads
      // a killed probe as the predicate's answer and permanently retires a
      // valid anchor on a transient fault.
      // `status: null`: 終了コードがまったくない。起動失敗やタイムアウトの kill が残す状態である。確認関数が数値ではなく null 許容の
      // ステータスを返す理由はまさにこれで、分類のうち再試行可能な側にあたる。fetch-pr のテストはすべて `./lib/git.js` をモックするので、
      // 本物の catch を動かすものは他にない。ここで数値を返す変異体は、kill された確認を述語の答えとして読み、
      // 一時的な障害で有効な起点を永久に退役させてしまう。
      const savedPath = process.env['PATH'];
      try {
        process.env['PATH'] = join(repo, 'no-such-bin');
        expect(gitProbe('-C', repo, 'rev-parse', 'HEAD')).toEqual({
          out: null,
          status: null,
          refusal: null,
        });
      } finally {
        process.env['PATH'] = savedPath;
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('answers "could not be run" when the process cwd no longer exists', (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    // The launch-dir pre-check reads `process.cwd()`, which throws ENOENT once
    // the directory is gone. Left outside the try it took the whole probe with
    // it — and `releaseWorktree`'s documented never-throws contract, cleanup's
    // `report()` and fetch-pr's `cleanStale` all call this with no catch of
    // their own, so a review whose worktree was swept out from under it (the
    // nested geometry, an operator `rm -rf` mid-run) aborted the sweep before
    // the branch delete and the lease release, leaving the stale lease that
    // refuses every later cleanup of that target. The pre-gate spawn degraded
    // here instead of throwing: its own ENOENT landed in the catch.
    // 起動ディレクトリの事前確認は `process.cwd()` を読み、ディレクトリが消えているとそれが ENOENT を投げる。try の外にあったときは
    // 確認関数全体を巻き込んで例外になっていた。そして `releaseWorktree` の文書化された「例外を投げない」契約、cleanup の `report()`、
    // fetch-pr の `cleanStale` はどれも自前の catch なしにこれを呼ぶので、ワークツリーを足元から片付けられたレビュー
    // （入れ子の配置や、実行中に運用者が `rm -rf` した場合）は、ブランチ削除とリースの解放より前に片付けを中断し、
    // その対象の以後の cleanup をすべて拒否する古いリースを残していた。ゲート導入前の起動処理は例外を投げずにここで劣化していた（自身の ENOENT が catch に入った）。
    const gone = join(repo, 'deleted-out-from-under');
    mkdirSync(gone, { recursive: true });
    process.chdir(gone);
    try {
      rmSync(gone, { recursive: true, force: true });
      // The precondition, asserted rather than assumed: this is the throw the
      // pre-check used to let escape.
      // 前提条件を仮定せずに検証する: これが、事前確認が以前外へ漏らしていた例外である。
      expect(process.cwd).toThrow(/uv_cwd/);

      expect(gitProbe('worktree', 'prune')).toEqual({
        out: null,
        status: null,
        refusal: null,
      });
      // `gitOpt` and `refExists` delegate here, and every degradation route
      // reads their null rather than catching a throw.
      // `gitOpt` と `refExists` はここに委譲し、すべての代替経路は例外を捕まえるのではなく、それらの null を読む。
      expect(gitOpt('worktree', 'prune')).toBeNull();
    } finally {
      process.chdir(cwd);
    }
  });
});

// 【補足】メインワークツリーからでも、リンクされたワークツリー（wt）の中からでも、repoRoot() が同じメインワークツリーのパスを返すことを検証する。
describe('repoRoot', () => {
  it('names the main worktree from a linked worktree', () => {
    git('worktree', 'add', '-q', 'wt', '-b', 'topic');
    const main = fwd(realpathSync(repo));
    expect(fwd(realpathSync(repoRoot()))).toBe(main);
    process.chdir(join(repo, 'wt'));
    expect(fwd(realpathSync(repoRoot()))).toBe(main);
  });
});
