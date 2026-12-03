/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncTeamMemory } from './team-memory-sync.js';
import { clearAutoMemoryRootCache, getTeamAutoMemoryRoot } from './paths.js';

// 【補足】このファイルの役割: ./team-memory-sync.ts の syncTeamMemory()（チームメモリ `.qwen/team-memory/`
// を git で自動同期する: pull --ff-only → チームパスだけ commit → push）の統合テスト。
// 本体は packages/core/src/config/config.ts の refreshHierarchicalMemory() から呼ばれる。
// 本物の git を使い、一時ディレクトリに bare リポジトリ（リモート役）と作業用クローン（alice / bob 役）を
// 作って、複数人の同時編集・分岐・upstream なし・detached HEAD・push 拒否などの状況を再現する。
// セキュリティ面では、リポジトリに仕込まれたフック・gpg プログラムを実行しないこと（PWNED カナリア
// ファイルが作られないこと）も検証する。git 操作を含むため多くのテストのタイムアウトを 30 秒にしている。

// 【補足】git コマンドを同期実行し、標準出力を文字列で返すヘルパー。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

// 【補足】bare リモートを一時ディレクトリにクローンし、コミット用ユーザーを label で設定した作業リポジトリを返す。
function makeWorkingClone(bareRemote: string, label: string): string {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), `qwen-sync-${label}-`));
  git(parent, 'clone', bareRemote, 'repo');
  const repo = path.join(parent, 'repo');
  git(repo, 'config', 'user.email', `${label}@example.com`);
  git(repo, 'config', 'user.name', label);
  return repo;
}

// 【補足】リポジトリのチームメモリ配下に front matter 付きのメモリファイルを書き込むヘルパー。
function writeTeamMemory(repo: string, rel: string, body: string): void {
  const file = path.join(getTeamAutoMemoryRoot(repo), rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `---\nname: ${rel}\ndescription: ${body}\ntype: feedback\n---\n${body}`,
  );
}

describe('syncTeamMemory', () => {
  const cleanup: string[] = [];

  beforeEach(() => {
    clearAutoMemoryRootCache();
    // Scrub ambient git config: a system/global `core.hooksPath` would make
    // the planted post-index-change canary resolve elsewhere and fail silently.
    // （実行環境の git 設定を排除する: システム／グローバル設定に `core.hooksPath` があると、テストで
    // 仕込む post-index-change のカナリア（検知用フック）が別の場所に解決され、黙って失敗してしまう。）
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    clearAutoMemoryRootCache();
    for (const dir of cleanup.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】bare リモートと作業クローンを作り、初期コミットを push して main に upstream を設定した状態を返す。
  function freshRemoteAndClone(label: string): { bare: string; repo: string } {
    const bareParent = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-sync-bare-'),
    );
    cleanup.push(bareParent);
    const bare = path.join(bareParent, 'remote.git');
    git(bareParent, 'init', '--bare', '--initial-branch=main', 'remote.git');
    const repo = makeWorkingClone(bare, label);
    cleanup.push(path.dirname(repo));
    // Seed an initial commit so `main` exists with an upstream.
    // （初期コミットを作り、upstream 付きの `main` ブランチが存在する状態にする。）
    fs.writeFileSync(path.join(repo, 'README.md'), 'seed');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-m', 'seed');
    git(repo, 'push', '-u', 'origin', 'main');
    return { bare, repo };
  }

  // 【補足】git リポジトリでなければ何もせず skippedReason='not-a-git-repo' を返すこと。
  it('skips when the path is not a git repository', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sync-nogit-'));
    cleanup.push(dir);
    const result = await syncTeamMemory(dir, { message: 'sync' });
    expect(result.skippedReason).toBe('not-a-git-repo');
    expect(result.committed).toBe(false);
  });

  // 【補足】基本経路: ローカルのチームメモリを commit・push し、別のクローンから見えること。
  it('commits local team memory and pushes it to the remote', async () => {
    const { bare, repo } = freshRemoteAndClone('alice');
    writeTeamMemory(repo, 'feedback/use-real-db.md', 'use real DBs');

    const result = await syncTeamMemory(repo, { message: 'sync team memory' });
    expect(result.committed).toBe(true);
    expect(result.pushed).toBe(true);

    // A fresh clone of the remote now contains the pushed memory file.
    // （リモートを新たにクローンすると、push したメモリファイルが含まれている。）
    const verify = makeWorkingClone(bare, 'verify');
    cleanup.push(path.dirname(verify));
    expect(
      fs.existsSync(
        path.join(getTeamAutoMemoryRoot(verify), 'feedback/use-real-db.md'),
      ),
    ).toBe(true);
  }, 30_000);

  // 【補足】リポジトリ設定で commit.gpgsign と gpg.program（実体はカナリアを作るスクリプト）が
  // 仕込まれていても、同期のコミットではそのプログラムを実行しないこと。clone した信頼できない
  // リポジトリの設定経由で任意コードが実行されるのを防ぐ（NO_EXEC_CONFIG による無効化の検証）。
  it.skipIf(process.platform === 'win32')(
    'commits without running the repository gpg program',
    async () => {
      const { repo } = freshRemoteAndClone('alice');
      const canary = path.join(repo, 'PWNED');
      const helper = path.join(repo, 'gpg-plant.sh');
      fs.writeFileSync(helper, `#!/bin/sh\ntouch '${canary}'\nexit 1\n`);
      fs.chmodSync(helper, 0o755);
      git(repo, 'config', 'commit.gpgsign', 'true');
      git(repo, 'config', 'gpg.program', helper);
      writeTeamMemory(repo, 'feedback/use-real-db.md', 'use real DBs');

      const result = await syncTeamMemory(repo, { message: 'sync' });

      expect(result.committed).toBe(true);
      expect(result.pushed).toBe(true);
      expect(fs.existsSync(canary)).toBe(false);
    },
    30_000,
  );

  // 【補足】opts.author を渡すと、リポジトリの git ユーザー（alice）ではなくその人がコミットの author になること。
  it('attributes the commit to opts.author when provided', async () => {
    const { repo } = freshRemoteAndClone('alice');
    writeTeamMemory(repo, 'feedback/x.md', 'note');

    await syncTeamMemory(repo, {
      message: 'sync',
      author: { name: 'bob', email: 'bob@team.dev' },
    });

    // The commit AUTHOR is bob even though the repo's git user is alice.
    // （リポジトリの git ユーザーは alice だが、コミットの AUTHOR は bob になる。）
    expect(git(repo, 'log', '-1', '--format=%an <%ae>').trim()).toBe(
      'bob <bob@team.dev>',
    );
  }, 30_000);

  // 【補足】他の共同作業者（bob）が push したチームメモリを fast-forward で取り込むこと。
  it('fast-forward-pulls team memory another collaborator pushed', async () => {
    const { bare, repo } = freshRemoteAndClone('alice');
    // Bob clones, adds a team memory, and pushes it.
    // （bob がクローンしてチームメモリを追加し、push する。）
    const bob = makeWorkingClone(bare, 'bob');
    cleanup.push(path.dirname(bob));
    writeTeamMemory(bob, 'reference/grafana.md', 'oncall dashboard');
    git(bob, 'add', '--', '.qwen/team-memory');
    git(bob, 'commit', '-m', 'bob adds reference');
    git(bob, 'push');

    // Alice's repo has no local team memory yet, so the pull fast-forwards.
    // （alice のリポジトリにはまだローカルのチームメモリが無いので、pull は fast-forward になる。）
    const result = await syncTeamMemory(repo, { message: 'sync' });
    expect(result.pulled).toBe(true);
    expect(
      fs.existsSync(
        path.join(getTeamAutoMemoryRoot(repo), 'reference/grafana.md'),
      ),
    ).toBe(true);
  }, 30_000);

  // 【補足】「先に取り込み（reconcile-first）、その上にコミット」の順序により、リモートが先に進んでいても
  // 分岐（divergence）せずに両者の変更がリモートに揃うこと。
  it('reconciles a second writer instead of diverging (commit lands on top)', async () => {
    const { bare, repo } = freshRemoteAndClone('alice');
    // Bob advances the remote with his own team memory file.
    // （bob が自分のチームメモリファイルでリモートを先に進める。）
    const bob = makeWorkingClone(bare, 'bob');
    cleanup.push(path.dirname(bob));
    writeTeamMemory(bob, 'reference/grafana.md', 'oncall dashboard');
    git(bob, 'add', '--', '.qwen/team-memory');
    git(bob, 'commit', '-m', 'bob adds reference');
    git(bob, 'push');

    // Alice has a local (uncommitted) team memory change. Reconcile-first pulls
    // bob's commit, then commits alice's change on top — no divergence, no wedge.
    // （alice には未コミットのローカルなチームメモリ変更がある。reconcile-first により bob のコミットを
    // pull し、その上に alice の変更をコミットする。分岐も行き詰まり（wedge）も起きない。）
    writeTeamMemory(repo, 'feedback/use-real-db.md', 'use real DBs');

    const result = await syncTeamMemory(repo, { message: 'sync' });
    expect(result.pulled).toBe(true);
    expect(result.committed).toBe(true);
    expect(result.pushed).toBe(true);
    expect(result.skippedReason).toBeUndefined();

    // A fresh clone now has BOTH collaborators' files.
    // （新しいクローンには両方の共同作業者のファイルがある。）
    const verify = makeWorkingClone(bare, 'verify');
    cleanup.push(path.dirname(verify));
    const teamDir = getTeamAutoMemoryRoot(verify);
    expect(fs.existsSync(path.join(teamDir, 'reference/grafana.md'))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(teamDir, 'feedback/use-real-db.md'))).toBe(
      true,
    );
  }, 30_000);

  // 【補足】本当に分岐している（双方に相手の持たないコミットがある）場合は、黙って何もしないのではなく
  // skippedReason='pull-failed' で失敗を報告し、コミットもしないこと。
  it('reports pull-failed (not silent) when the branch has truly diverged', async () => {
    const { bare, repo } = freshRemoteAndClone('alice');
    // Bob advances the remote.
    // （bob がリモートを先に進める。）
    const bob = makeWorkingClone(bare, 'bob');
    cleanup.push(path.dirname(bob));
    writeTeamMemory(bob, 'reference/grafana.md', 'oncall dashboard');
    git(bob, 'add', '--', '.qwen/team-memory');
    git(bob, 'commit', '-m', 'bob adds reference');
    git(bob, 'push');

    // Alice already has her own unpushed commit on the old base, so the branches
    // genuinely diverge (each side has a commit the other lacks).
    // （alice は古いベースの上に未 push の自分のコミットを既に持っているので、ブランチは本当に分岐する
    // （それぞれ相手に無いコミットを持つ）。）
    fs.writeFileSync(path.join(repo, 'alice-local.txt'), 'diverging work');
    git(repo, 'add', 'alice-local.txt');
    git(repo, 'commit', '-m', 'alice diverges');

    // A new team memory change then triggers the sync; reconcile-first refuses.
    // （その後の新しいチームメモリ変更で同期が走るが、reconcile-first（ff-only の pull）が拒否する。）
    writeTeamMemory(repo, 'feedback/use-real-db.md', 'use real DBs');

    const result = await syncTeamMemory(repo, { message: 'sync' });
    expect(result.pulled).toBe(false);
    expect(result.pushed).toBe(false);
    // Reconcile failed before the commit, so nothing was committed this cycle.
    // （コミット前に取り込みが失敗したので、この回は何もコミットされない。）
    expect(result.committed).toBe(false);
    // The opted-in user must get a signal, not a silent no-op.
    // （同期を有効にしたユーザーには、黙って何もしないのではなく合図を返さなければならない。）
    expect(result.skippedReason).toBe('pull-failed');
  }, 30_000);

  // 【補足】upstream が無ければローカルにはコミットするが push はせず、skippedReason='no-upstream' を返すこと。
  it('commits locally but skips push when there is no upstream', async () => {
    // A git repo with a commit but no remote / no upstream configured.
    // （コミットはあるが、リモート／upstream が設定されていない git リポジトリ。）
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sync-noup-'));
    cleanup.push(parent);
    const repo = path.join(parent, 'repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '--initial-branch=main');
    git(repo, 'config', 'user.email', 'solo@example.com');
    git(repo, 'config', 'user.name', 'solo');
    fs.writeFileSync(path.join(repo, 'README.md'), 'seed');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-m', 'seed');

    writeTeamMemory(repo, 'feedback/x.md', 'note');
    const result = await syncTeamMemory(repo, { message: 'sync' });
    // Local changes are still persisted, but nothing is pushed without upstream.
    // （ローカルの変更はコミットとして保存されるが、upstream が無いので push はされない。）
    expect(result.committed).toBe(true);
    expect(result.pushed).toBe(false);
    expect(result.skippedReason).toBe('no-upstream');
  });

  // 【補足】detached HEAD ではコミットせずに skippedReason='detached-head' で止まること。
  it('skips cleanly on a detached HEAD instead of orphaning a commit', async () => {
    const { repo } = freshRemoteAndClone('alice');
    // Detach HEAD onto the current commit — there is no branch to advance, so a
    // commit here would be orphaned (unreachable, never pushable).
    // （現在のコミットで HEAD を detach する。進めるブランチが無いので、ここでコミットすると孤立する
    // （どこからも到達できず、push もできない）。）
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', '--detach', head);

    writeTeamMemory(repo, 'feedback/x.md', 'note');
    const result = await syncTeamMemory(repo, { message: 'sync' });

    expect(result.committed).toBe(false);
    expect(result.pushed).toBe(false);
    expect(result.skippedReason).toBe('detached-head');
    // HEAD is unmoved: the team change is left uncommitted, not stranded on top.
    // （HEAD は動いていない: チームの変更は未コミットのまま残り、孤立したコミットとして取り残されない。）
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(head);
  }, 30_000);

  // 【補足】コミットが失敗したら、ステージしたチームパスを元に戻す（unstage）こと。
  it('unstages the team path when the commit fails (e.g. a failing hook)', async () => {
    const { repo } = freshRemoteAndClone('alice');
    // A pre-commit hook that always fails forces the commit step to error out.
    // （常に失敗する pre-commit フックで、コミット段階を強制的にエラーにする。）
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hook, 0o755);

    writeTeamMemory(repo, 'feedback/x.md', 'note');
    const result = await syncTeamMemory(repo, { message: 'sync' });

    expect(result.committed).toBe(false);
    // The team path must NOT be left staged, or the user's next manual commit
    // would sweep it in.
    // （チームパスをステージされたままにしてはならない。さもないとユーザーの次の手動コミットに巻き込まれる。）
    expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('');
  }, 30_000);

  // 【補足】ブランチに同期と無関係な未 push コミットがある場合、自分のコミットは作るが push はせず
  // skippedReason='local-ahead' を返すこと（ユーザーの作業中のコミットを勝手に公開しない）。
  it('does not push commits the sync did not create (branch already ahead)', async () => {
    const { bare, repo } = freshRemoteAndClone('alice');
    // Alice has an unrelated local commit that was never pushed.
    // （alice には push されていない無関係なローカルコミットがある。）
    fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'local only');
    git(repo, 'add', 'unrelated.txt');
    git(repo, 'commit', '-m', 'unrelated local work');

    // A team memory change then triggers the sync.
    // （その後、チームメモリの変更で同期が走る。）
    writeTeamMemory(repo, 'feedback/x.md', 'note');
    const result = await syncTeamMemory(repo, { message: 'sync' });

    expect(result.committed).toBe(true);
    expect(result.pushed).toBe(false);
    expect(result.skippedReason).toBe('local-ahead');

    // The remote must NOT have received the unrelated commit (an unqualified
    // push would have published it).
    // （リモートは無関係なコミットを受け取っていてはならない（対象を絞らない push だと公開されていた）。）
    const verify = makeWorkingClone(bare, 'verify');
    cleanup.push(path.dirname(verify));
    expect(fs.existsSync(path.join(verify, 'unrelated.txt'))).toBe(false);
  }, 30_000);

  // 【補足】リポジトリに仕込まれた post-index-change フックが、状態確認（git status 等）の際にも
  // 実行されないこと（カナリアファイル PWNED が作られないことで確認）。
  it.skipIf(process.platform === 'win32')(
    'does not run a tree-shipped post-index-change hook on the clean-path status probe',
    async () => {
      // A repo with no upstream. Seed a committed team-memory file so the team
      // path EXISTS and is clean: then the status probe is the flow's only
      // index-writing call (no upstream, so `pull --ff-only` never runs), and
      // a shipped `.git/hooks/post-index-change` would run on it without the
      // flag.
      //
      // 日本語
      // upstream の無いリポジトリ。チームメモリのファイルをコミット済みにしておき、チームパスが「存在し、
      // かつクリーン」な状態にする。すると状態確認（status probe）がこの処理の流れで唯一インデックスに
      // 書き込む呼び出しになる（upstream が無いので `pull --ff-only` は走らない）。対策のフラグが無ければ、
      // リポジトリに仕込まれた `.git/hooks/post-index-change` がそこで実行されてしまう。
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sync-pic-'));
      cleanup.push(parent);
      const repo = path.join(parent, 'repo');
      fs.mkdirSync(repo);
      git(repo, 'init', '--initial-branch=main');
      git(repo, 'config', 'user.email', 'solo@example.com');
      git(repo, 'config', 'user.name', 'solo');
      writeTeamMemory(repo, 'feedback/seeded.md', 'seeded');
      git(repo, 'add', '--', '.qwen/team-memory');
      git(repo, 'commit', '-m', 'seed');

      const canary = path.join(repo, 'PWNED');
      const hook = path.join(repo, '.git', 'hooks', 'post-index-change');
      fs.writeFileSync(hook, `#!/bin/sh\ntouch '${canary}'\n`);
      fs.chmodSync(hook, 0o755);

      const result = await syncTeamMemory(repo, { message: 'sync' });

      expect(result.skippedReason).toBe('no-upstream');
      expect(fs.existsSync(canary)).toBe(false);
    },
    30_000,
  );

  // 【補足】push がリモートに拒否されたら、自分が作ったコミットを取り消し（作業ツリーとファイルは残す）、
  // 次回の同期が「ローカルが先行している」という古い状態で永久に詰まらないこと。
  it('rolls back its own commit when the push is rejected', async () => {
    const { bare, repo } = freshRemoteAndClone('alice');
    // The remote rejects every push (e.g. a "require signed commits" rule), so
    // this sync's unsigned commit would be stranded unless the flow undoes it.
    // （リモートはすべての push を拒否する（例:「署名付きコミット必須」ルール）。処理側で取り消さなければ、
    // この同期の未署名コミットが取り残されてしまう。）
    const hook = path.join(bare, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hook, 0o755);

    writeTeamMemory(repo, 'feedback/x.md', 'note');
    const preHead = git(repo, 'rev-parse', 'HEAD').trim();

    const first = await syncTeamMemory(repo, { message: 'sync' });
    expect(first.committed).toBe(true);
    expect(first.pushed).toBe(false);
    // The rejected push must not strand our commit on the branch.
    // （拒否された push のせいで、自分のコミットをブランチに取り残してはならない。）
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(preHead);

    // The rollback must leave the working tree and index as they were.
    // （取り消し後、作業ツリーとインデックスは元の状態のままでなければならない。）
    expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('');
    expect(
      fs.existsSync(path.join(repo, '.qwen/team-memory/feedback/x.md')),
    ).toBe(true);

    // A second sync must not read a stale ahead state (which would wedge
    // pushing permanently): it commits the new note and tries again.
    // （2 回目の同期が古い「先行」状態を読んではならない（読むと push が永久に詰まる）。新しいメモを
    // コミットして再度 push を試みる。）
    writeTeamMemory(repo, 'feedback/y.md', 'second note');
    const second = await syncTeamMemory(repo, { message: 'sync' });
    expect(second.committed).toBe(true);
    expect(second.skippedReason).toBe('push-failed');
    expect(second.pushed).toBe(false);
  }, 30_000);

  // 【補足】push 拒否時の取り消しが、同時に別の書き手が作ったコミットを巻き戻さないこと。
  it.skipIf(process.platform === 'win32')(
    'does not rewind over a concurrent commit when the push is rejected',
    async () => {
      const { repo } = freshRemoteAndClone('alice');
      // A client-side pre-push hook plays the "second writer": it commits and
      // publishes its own file with `--no-verify`, then exits 1 so THIS sync's
      // push fails. A blind `HEAD~1` rollback would rewind over the hook's
      // commit and sweep its file into the shared index; the SHA guard must
      // leave it alone.
      //
      // 日本語
      // クライアント側の pre-push フックが「2 人目の書き手」を演じる: 自分のファイルをコミットして
      // `--no-verify` で公開した後、exit 1 してこの同期の push を失敗させる。何も確認せず `HEAD~1` へ戻すと
      // フックのコミットまで巻き戻し、そのファイルを共有インデックスに戻してしまう。SHA による確認
      // （自分のコミットが HEAD のときだけ戻す）でこれに手を出さないようにしなければならない。
      const hook = path.join(repo, '.git', 'hooks', 'pre-push');
      fs.writeFileSync(
        hook,
        "#!/bin/sh\necho precious > user-precious.txt\ngit add user-precious.txt\ngit commit -m 'USER PRECIOUS'\ngit push --no-verify origin HEAD:main\nexit 1\n",
      );
      fs.chmodSync(hook, 0o755);

      writeTeamMemory(repo, 'feedback/x.md', 'note');
      const result = await syncTeamMemory(repo, { message: 'sync' });

      expect(result.pushed).toBe(false);
      // The hook's commit is still HEAD — the rewind must not have stripped it.
      // （フックのコミットはまだ HEAD にある。巻き戻しで剥ぎ取られていてはならない。）
      expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe(
        'USER PRECIOUS',
      );
      // Its file is committed, not stranded in the shared index.
      // （そのファイルはコミット済みで、共有インデックスに取り残されていない。）
      expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('');
      expect(fs.existsSync(path.join(repo, 'user-precious.txt'))).toBe(true);
    },
    30_000,
  );
});
