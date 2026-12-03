/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration tests for detached managed worktrees (Codex parity, P3):
 * creation without a branch, lifecycle gates that judge by HEAD, and
 * coexistence with named-branch worktrees. Real git against a temp repo.
 *
 * 日本語
 * detached（ブランチを持たない）管理 worktree の結合テスト（Codex との機能対等化, P3）:
 * ブランチなしでの作成、HEAD を基準に判定するライフサイクルのゲート（削除可否など）、
 * 名前付きブランチの worktree との共存を検証する。一時リポジトリに対して実際の git を使う。
 *
 * 【補足】このファイルの役割: createUserWorktree(slug, base, { detached: true }) で
 * `git worktree add --detach` により作られる worktree が、通常の `worktree-<slug>` ブランチ付き worktree と
 * 同じ削除・掃除の安全規則を満たすかを確認する。detached HEAD（ブランチを指さず特定コミットを直接指す状態）では
 * 「ブランチに未マージのコミットがあるか」という従来の判定が使えないため、HEAD やスラッグ由来の参照（slug ref）、
 * 作成時の基点コミット（baseCommit）で判定する。また、ユーザーが自分で作った同名ブランチ
 * （worktree-<slug>）や作業中に作ったブランチを誤って削除しないことが重要な検証点。
 * 関連: removeUserWorktree() / removePreparedUserWorktree() / hasUnmergedWorktreeCommits() /
 * createWorktreeBranch()（detached worktree をその場でブランチ化する。UI の「ここにブランチを作成」）/
 * getRegisteredWorktreeBranch()（サイドカーとの照合用にブランチ名と HEAD を取得）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitWorktreeService } from './gitWorktreeService.js';

// 【補足】git を同期実行して標準出力を返す（失敗時は例外）。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

// 【補足】git の成否だけを返す。例: `symbolic-ref HEAD` が失敗＝detached HEAD であることの確認に使う。
function gitOk(cwd: string, ...args: string[]): boolean {
  try {
    execFileSync('git', args, { cwd, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

// 【補足】main ブランチ・README.md 1 コミットのリポジトリを初期化する。
async function initRepo(dir: string): Promise<void> {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@e.com');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(dir, 'README.md'), 'base\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init', '--no-verify');
}

describe('GitWorktreeService — detached managed worktrees', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  let repoParent: string;
  let repoRoot: string;
  let service: GitWorktreeService;

  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-detached-'));
    repoParent = await fs.realpath(dir);
    repoRoot = path.join(repoParent, 'repo');
    await fs.mkdir(repoRoot);
    await initRepo(repoRoot);
    service = new GitWorktreeService(repoRoot);
  });

  afterEach(async () => {
    await fs.rm(repoParent, { recursive: true, force: true });
  });

  // 【補足】main を基点に detached な worktree を作り、成功を確認して worktree 情報を返すヘルパー。
  async function createDetached(slug: string) {
    const result = await service.createUserWorktree(slug, 'main', {
      detached: true,
    });
    expect(result.success).toBe(true);
    return result.worktree!;
  }

  // 【補足】ブランチ名は空、HEAD はシンボリック参照でない（detached）、HEAD は基点コミット、
  // そして worktree-* ブランチが 1 つも作られていないことを確認する。
  it('creates a worktree in detached HEAD without a branch', async () => {
    const baseHead = git(repoRoot, 'rev-parse', 'HEAD');
    const worktree = await createDetached('sess-a');

    expect(worktree.branch).toBe('');
    expect(gitOk(worktree.path, 'symbolic-ref', 'HEAD')).toBe(false);
    expect(git(worktree.path, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(git(repoRoot, 'branch', '--list', 'worktree-*')).toBe('');
  });

  // 【補足】detached と名前付きの worktree を並べて作っても、作られるブランチは名前付き側の 1 本だけ。
  it('coexists with named-branch worktrees', async () => {
    await createDetached('sess-detached');
    const named = await service.createUserWorktree('sess-named', 'main');
    expect(named.success).toBe(true);
    expect(named.worktree!.branch).toBe('worktree-sess-named');
    expect(
      git(
        repoRoot,
        'branch',
        '--list',
        'worktree-*',
        '--format=%(refname:short)',
      ),
    ).toBe('worktree-sess-named');
  });

  // 【補足】ダーティ状態（追跡ファイルの変更と未追跡ファイル）を持ち越しても、HEAD は基点のまま detached を保つ
  // （持ち越しのためにコミットを作ったりブランチに乗ったりしない）。
  it('carries dirty state while staying detached at the base commit', async () => {
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'dirty\n');
    await fs.writeFile(path.join(repoRoot, 'extra.txt'), 'untracked\n');
    const baseHead = git(repoRoot, 'rev-parse', 'HEAD');

    const result = await service.createUserWorktree('sess-dirty', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(result.success).toBe(true);
    const wt = result.worktree!;
    expect(await fs.readFile(path.join(wt.path, 'README.md'), 'utf8')).toBe(
      'dirty\n',
    );
    expect(await fs.readFile(path.join(wt.path, 'extra.txt'), 'utf8')).toBe(
      'untracked\n',
    );
    expect(git(wt.path, 'rev-parse', 'HEAD')).toBe(baseHead);
    expect(gitOk(wt.path, 'symbolic-ref', 'HEAD')).toBe(false);
  });

  // 【補足】コミットの無い detached worktree は削除でき、ブランチ保持（branchPreserved）も報告しない。
  it('removeUserWorktree deletes a detached worktree without branchPreserved', async () => {
    const worktree = await createDetached('sess-remove');
    const result = await service.removeUserWorktree('sess-remove', {
      deleteBranch: true,
    });
    expect(result.success).toBe(true);
    expect(result.branchPreserved).toBeFalsy();
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
  });

  // 【補足】detached worktree の「未マージのコミットがあるか」は HEAD が main から到達可能かで判定する。
  it('hasUnmergedWorktreeCommits judges a detached worktree by HEAD', async () => {
    const worktree = await createDetached('sess-unmerged');

    // At the base commit: HEAD is reachable from main — nothing unique.
    // 日本語: 基点コミットの状態では HEAD は main から到達可能 — 固有のものは何もない。
    expect(await service.hasUnmergedWorktreeCommits('sess-unmerged')).toBe(
      false,
    );

    // A commit made inside the detached worktree is unique.
    // 日本語: detached worktree 内で作ったコミットは固有（未マージ）となる。
    await fs.writeFile(path.join(worktree.path, 'work.txt'), 'work\n');
    git(worktree.path, 'add', 'work.txt');
    git(worktree.path, 'commit', '-q', '-m', 'session work', '--no-verify');
    expect(await service.hasUnmergedWorktreeCommits('sess-unmerged')).toBe(
      true,
    );

    // Once main contains the commit, it is covered again.
    // 日本語: main がそのコミットを含めば、再び「カバー済み」に戻る。
    const tip = git(worktree.path, 'rev-parse', 'HEAD');
    git(repoRoot, 'merge', '-q', '--no-edit', tip);
    expect(await service.hasUnmergedWorktreeCommits('sess-unmerged')).toBe(
      false,
    );
  });

  // 【補足】準備済み（未アタッチ）の detached worktree も、基点のまま清浄なら削除できる。
  it('removePreparedUserWorktree removes a clean detached worktree at base', async () => {
    const worktree = await createDetached('sess-prepared');
    const baseCommit = git(repoRoot, 'rev-parse', 'HEAD');

    const result = await service.removePreparedUserWorktree(
      'sess-prepared',
      null,
      baseCommit,
    );
    expect(result.success).toBe(true);
    expect(result.branchPreserved).toBeFalsy();
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
  });

  // 【補足】準備済みでもコミットがあれば削除を拒否し、ディレクトリを残す。
  it('removePreparedUserWorktree refuses a detached worktree with commits', async () => {
    const worktree = await createDetached('sess-prepared-dirty');
    const baseCommit = git(repoRoot, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(worktree.path, 'work.txt'), 'work\n');
    git(worktree.path, 'add', 'work.txt');
    git(worktree.path, 'commit', '-q', '-m', 'session work', '--no-verify');

    const result = await service.removePreparedUserWorktree(
      'sess-prepared-dirty',
      null,
      baseCommit,
    );
    expect(result.success).toBe(false);
    await expect(fs.lstat(worktree.path)).resolves.toBeTruthy();
  });

  // 【補足】getRegisteredWorktreeBranch() は detached worktree をブランチ空文字列・HEAD=基点として報告する。
  it('getRegisteredWorktreeBranch reports a detached worktree with empty branch', async () => {
    const worktree = await createDetached('sess-registered');
    const info = await service.getRegisteredWorktreeBranch(worktree.path);
    expect(info).not.toBeNull();
    expect(info!.branch).toBe('');
    expect(info!.headCommit).toBe(git(repoRoot, 'rev-parse', 'HEAD'));
  });

  // 【補足】createWorktreeBranch() は detached worktree の現在の HEAD に新ブランチを作って切り替える（HEAD は不変）。
  it('createWorktreeBranch branches a detached worktree at its HEAD', async () => {
    const worktree = await createDetached('sess-branch');
    const head = git(worktree.path, 'rev-parse', 'HEAD');

    await service.createWorktreeBranch(worktree.path, 'feat/from-detached');

    expect(git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/from-detached',
    );
    expect(git(worktree.path, 'rev-parse', 'HEAD')).toBe(head);
  });

  // 【補足】既にブランチ上にある worktree（detached でない）や、既存のブランチ名に対しては拒否する。
  it('createWorktreeBranch refuses a named worktree and a taken name', async () => {
    const named = await service.createUserWorktree('sess-named-2', 'main');
    expect(named.success).toBe(true);
    await expect(
      service.createWorktreeBranch(named.worktree!.path, 'feat/x'),
    ).rejects.toThrow(/not detached/);

    const detached = await createDetached('sess-branch-2');
    git(repoRoot, 'branch', 'feat/taken');
    await expect(
      service.createWorktreeBranch(detached.path, 'feat/taken'),
    ).rejects.toThrow(/already exists/);
  });

  // 【補足】ブランチと同名のタグがあると `--abbrev-ref` は `heads/release/2.0` と曖昧さ回避した名前を返す。
  // サイドカー（保存済みのブランチ名）との比較が崩れないよう、素のブランチ名を返すことを確認する。
  it('getRegisteredWorktreeBranch reports the bare branch when a same-named tag exists (R10-2)', async () => {
    const worktree = await createDetached('sess-tag-ambig');
    git(worktree.path, 'switch', '-qc', 'release/2.0');
    git(repoRoot, 'tag', 'release/2.0');
    // The short name really is ambiguous: --abbrev-ref qualifies it, which
    // is exactly what must NOT reach the sidecar comparison.
    // 日本語
    // 短縮名は本当に曖昧: --abbrev-ref は修飾した名前を返す。それこそがサイドカーとの比較に渡ってはならないもの。
    expect(git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'heads/release/2.0',
    );
    const info = await service.getRegisteredWorktreeBranch(worktree.path);
    expect(info).not.toBeNull();
    expect(info!.branch).toBe('release/2.0');
    expect(info!.headCommit).toBe(git(worktree.path, 'rev-parse', 'HEAD'));
  });

  it('getRegisteredWorktreeBranch keeps a branch literally named heads/foo (R10-2)', async () => {
    // Guards the normalization against a naive "strip heads/" rewrite: the
    // branch name itself starts with heads/, and only the refs/heads/
    // namespace prefix may be dropped.
    // 日本語
    // 単純な「heads/ を取り除く」書き換えに対する防御: ブランチ名そのものが heads/ で始まっており、
    // 取り除いてよいのは refs/heads/ という名前空間の接頭辞だけ。
    const worktree = await createDetached('sess-heads-foo');
    git(worktree.path, 'switch', '-qc', 'heads/foo');
    const info = await service.getRegisteredWorktreeBranch(worktree.path);
    expect(info).not.toBeNull();
    expect(info!.branch).toBe('heads/foo');
  });

  // The post-checkout hook is a POSIX shell script; Windows has no sh.
  // 日本語: post-checkout フックは POSIX シェルスクリプトで、Windows には sh が無い。
  it.skipIf(process.platform === 'win32')(
    'createWorktreeBranch accepts a landed switch despite a failing hook when a same-named tag exists (R10-2)',
    async () => {
      const worktree = await createDetached('sess-hook-tag');
      git(repoRoot, 'tag', 'release/2.0');
      const hooksDir = path.join(repoParent, 'hooks-r102');
      await fs.mkdir(hooksDir);
      const marker = path.join(repoParent, 'hook-ran-r102');
      await fs.writeFile(
        path.join(hooksDir, 'post-checkout'),
        `#!/bin/sh\ntouch ${marker}\nexit 1\n`,
        { mode: 0o755 },
      );
      git(worktree.path, 'config', 'core.hooksPath', hooksDir);
      // switch -c moves the checkout BEFORE the hook runs; the hook then
      // fails. The recovery must compare on the bare name (a same-named tag
      // makes --abbrev-ref report heads/release/2.0) and accept the landing.
      // 日本語
      // switch -c はフック実行「前」にチェックアウトを移動させ、その後フックが失敗する。復旧処理は素の名前で
      // 比較し（同名タグがあると --abbrev-ref は heads/release/2.0 を返す）、切り替え完了として受け入れなければならない。
      await service.createWorktreeBranch(worktree.path, 'release/2.0');
      // The hook really ran (so the recovery path, not a clean switch, is
      // what this test exercises).
      // 日本語
      // フックは本当に実行された（つまりこのテストが通しているのは、きれいな switch ではなく復旧の経路）。
      await expect(fs.lstat(marker)).resolves.toBeTruthy();
      expect(git(worktree.path, 'branch', '--show-current')).toBe(
        'release/2.0',
      );
    },
  );

  // 【補足】未マージのコミットを持つ detached worktree は、deleteBranch: true でも削除を拒否し、作業を保護する。
  it('removeUserWorktree refuses a detached worktree carrying unmerged commits', async () => {
    const worktree = await createDetached('sess-loss');
    await fs.writeFile(path.join(worktree.path, 'work.txt'), 'precious\n');
    git(worktree.path, 'add', 'work.txt');
    git(worktree.path, 'commit', '-qm', 'agent work', '--no-verify');
    const tip = git(worktree.path, 'rev-parse', 'HEAD');

    const result = await service.removeUserWorktree('sess-loss', {
      deleteBranch: true,
    });

    expect(result.success).toBe(false);
    expect(result.branchPreserved).toBe(true);
    await expect(fs.lstat(worktree.path)).resolves.toBeTruthy();
    // The commit survives and stays reachable from the worktree HEAD.
    // 日本語: コミットは残り、worktree の HEAD から到達可能なまま。
    expect(git(worktree.path, 'rev-parse', 'HEAD')).toBe(tip);
  });

  // 【補足】コミットの無い detached worktree は通常どおり削除できる。
  it('removeUserWorktree deletes a detached worktree at base without commits', async () => {
    const worktree = await createDetached('sess-clean');
    const result = await service.removeUserWorktree('sess-clean', {
      deleteBranch: true,
    });
    expect(result.success).toBe(true);
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
  });

  // 【補足】detached で作った後にブランチ化した worktree の判定を、スラッグ参照（slug ref）と作成基点で行うことを確認する。
  it('hasUnmergedWorktreeCommits judges a branched detached checkout by the slug ref (R8-2)', async () => {
    // A commit B reachable only from a tag (main reset back below), so the
    // reachability test alone would misread it as unmerged work.
    // 日本語
    // タグからしか到達できないコミット B を用意する（下で main を巻き戻す）。到達可能性だけで判定すると、
    // これを未マージの作業と誤読してしまう。
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(repoRoot, 'tagged.txt'), 'b\n');
    git(repoRoot, 'add', 'tagged.txt');
    git(repoRoot, 'commit', '-qm', 'B', '--no-verify');
    const bCommit = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'tag', 'v1');
    git(repoRoot, 'reset', '--hard', base);
    // Detached creation at B, then "Create branch here" -> feat/x at B.
    // 日本語: B で detached 作成し、その後「ここにブランチを作成」で B に feat/x を作る。
    const created = await service.createUserWorktree('sess-tag', bCommit, {
      detached: true,
    });
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    await service.createWorktreeBranch(wt, 'feat/x');
    // Zero commits at the creation base: the creation-base shortcut applies
    // to the named shape too, so removal loses nothing.
    // 日本語
    // 作成基点からのコミットはゼロ: 作成基点による近道は名前付きの形にも適用されるので、削除しても何も失わない。
    expect(await service.hasUnmergedWorktreeCommits('sess-tag', bCommit)).toBe(
      false,
    );
    // A commit on feat/x survives removal — removal deletes the slug ref
    // (still at B), never feat/x — so removal still loses nothing.
    // 日本語
    // feat/x 上のコミットは削除後も残る — 削除で消えるのはスラッグ参照（B のまま）で、feat/x は決して消さない —
    // ので、やはり削除しても何も失わない。
    await fs.writeFile(path.join(wt, 'work.txt'), 'work\n');
    git(wt, 'add', 'work.txt');
    git(wt, 'commit', '-qm', 'agent work', '--no-verify');
    expect(await service.hasUnmergedWorktreeCommits('sess-tag', bCommit)).toBe(
      false,
    );
  });

  // 【補足】forceDeleteBranch: true を指定すると、detached の保護（未マージコミットによる拒否）を明示的に外して削除できる。
  it('removeUserWorktree force delete opts out of the detached protection', async () => {
    const worktree = await createDetached('sess-force');
    await fs.writeFile(path.join(worktree.path, 'work.txt'), 'work\n');
    git(worktree.path, 'add', 'work.txt');
    git(worktree.path, 'commit', '-qm', 'agent work', '--no-verify');

    const result = await service.removeUserWorktree('sess-force', {
      deleteBranch: true,
      forceDeleteBranch: true,
    });

    expect(result.success).toBe(true);
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
  });

  // 【補足】detached worktree のコミットが main にマージ済みなら削除できる。
  it('removeUserWorktree deletes a detached worktree once its commits are merged', async () => {
    const worktree = await createDetached('sess-merged');
    await fs.writeFile(path.join(worktree.path, 'work.txt'), 'work\n');
    git(worktree.path, 'add', 'work.txt');
    git(worktree.path, 'commit', '-qm', 'agent work', '--no-verify');
    const tip = git(worktree.path, 'rev-parse', 'HEAD');
    git(repoRoot, 'merge', '-q', '--no-edit', tip);

    const result = await service.removeUserWorktree('sess-merged', {
      deleteBranch: true,
    });

    expect(result.success).toBe(true);
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
  });

  // 【補足】ユーザーが先に作っていた `worktree-<slug>` ブランチは、detached 作成では所有していないので削除しない。
  it('removeUserWorktree keeps a pre-existing worktree-<slug> branch it never owned', async () => {
    // The detached checkout is created with `worktree add --detach`, so
    // the slug-derived branch name may already belong to the user.
    // 日本語
    // detached のチェックアウトは `worktree add --detach` で作られるので、スラッグ由来のブランチ名は既にユーザーのものかもしれない。
    git(repoRoot, 'branch', 'worktree-sess-owned');
    const worktree = await createDetached('sess-owned');

    const result = await service.removeUserWorktree('sess-owned', {
      deleteBranch: true,
    });

    expect(result.success).toBe(true);
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
    expect(git(repoRoot, 'branch', '--list', 'worktree-sess-owned')).toBe(
      'worktree-sess-owned',
    );
  });

  // 【補足】ブランチ化後のコミットが削除されないユーザーブランチ上にあるなら、削除をブロックしない。
  it('hasUnmergedWorktreeCommits does not block removal for commits on a surviving user branch (R8-2)', async () => {
    const worktree = await createDetached('sess-branched');
    await service.createWorktreeBranch(worktree.path, 'feat/from-detached');
    await fs.writeFile(path.join(worktree.path, 'work.txt'), 'work\n');
    git(worktree.path, 'add', 'work.txt');
    git(worktree.path, 'commit', '-qm', 'agent work', '--no-verify');
    // The unique commit lives on feat/from-detached, a user branch removal
    // never deletes (the detached creation never owned the slug ref). The
    // commit survives the directory removal, so removal loses nothing —
    // the probe must not fail-closed on the checkout's current branch.
    // 日本語
    // 固有のコミットは feat/from-detached 上にあり、これは削除処理が決して消さないユーザーブランチ
    // （detached 作成はスラッグ参照を所有していない）。コミットはディレクトリ削除後も残るので、削除で失うものはない —
    // 調査処理が、チェックアウトの現在のブランチを理由に fail-closed（拒否）してはならない。
    expect(await service.hasUnmergedWorktreeCommits('sess-branched')).toBe(
      false,
    );
    // Merging into main keeps it covered.
    // 日本語: main へマージしてもカバー済みのまま。
    const tip = git(worktree.path, 'rev-parse', 'HEAD');
    git(repoRoot, 'merge', '-q', '--no-edit', tip);
    expect(await service.hasUnmergedWorktreeCommits('sess-branched')).toBe(
      false,
    );
  });

  // 【補足】ブランチ化後もスラッグ名のブランチ（ユーザー所有）は削除せず、branchSkipped（ブランチ削除を見送った）を報告する。
  it('removeUserWorktree keeps a merged slug branch after in-place branching', async () => {
    // A user branch at base, merged into HEAD; the session worktree is
    // branched in place, so it is no longer detached but never owned the
    // slug name. Removal must not delete the user's branch.
    // 日本語
    // 基点にあり HEAD にマージ済みのユーザーブランチ。セッションの worktree はその場でブランチ化されたので
    // もう detached ではないが、スラッグ名を所有したことは一度もない。削除処理はユーザーのブランチを消してはならない。
    git(repoRoot, 'branch', 'worktree-sess-renamed');
    const worktree = await createDetached('sess-renamed');
    await service.createWorktreeBranch(worktree.path, 'feat/x');
    const result = await service.removeUserWorktree('sess-renamed', {
      deleteBranch: true,
    });
    expect(result.success).toBe(true);
    expect(result.branchSkipped).toBe(true);
    expect(git(repoRoot, 'branch', '--list', 'worktree-sess-renamed')).toBe(
      'worktree-sess-renamed',
    );
    expect(git(repoRoot, 'branch', '--list', 'feat/x')).toBe('feat/x');
  });

  // 【補足】エージェントが worktree 内で別ブランチ（fix）に切り替えた場合も、スラッグ名ブランチを消さず branchSkipped を報告する。
  it('removeUserWorktree reports branchSkipped when the agent switched branches', async () => {
    git(repoRoot, 'branch', 'worktree-sess-switched');
    const worktree = await createDetached('sess-switched');
    git(worktree.path, 'checkout', '-q', '-b', 'fix');
    const result = await service.removeUserWorktree('sess-switched', {
      deleteBranch: true,
    });
    expect(result.success).toBe(true);
    expect(result.branchSkipped).toBe(true);
    expect(result.branchPreserved).toBeUndefined();
    expect(git(repoRoot, 'branch', '--list', 'worktree-sess-switched')).toBe(
      'worktree-sess-switched',
    );
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
  });

  // 【補足】worktree ディレクトリが既に消えている場合も、ディレクトリ以外の後始末は成功させ、ブランチは消さない。
  it('removeUserWorktree reports branchSkipped when the directory is already gone', async () => {
    git(repoRoot, 'branch', 'worktree-sess-gone');
    const worktree = await createDetached('sess-gone');
    await fs.rm(worktree.path, { recursive: true, force: true });
    const result = await service.removeUserWorktree('sess-gone', {
      deleteBranch: true,
    });
    expect(result.success).toBe(true);
    expect(result.branchSkipped).toBe(true);
    expect(git(repoRoot, 'branch', '--list', 'worktree-sess-gone')).toBe(
      'worktree-sess-gone',
    );
  });

  // 【補足】worktree の .git リンク（ファイル）が消えている場合、削除を fail-closed で拒否することを確認する。
  it('removeUserWorktree refuses a checkout whose .git link is missing (R11-18)', async () => {
    const worktree = await createDetached('sess-nogit');
    await fs.writeFile(path.join(worktree.path, 'work.txt'), 'precious\n');
    git(worktree.path, 'add', 'work.txt');
    git(worktree.path, 'commit', '-qm', 'agent work', '--no-verify');
    // Remove the .git link: git's upward discovery then answers for the
    // ENCLOSING repo, which would switch off the detached/unmerged guard and
    // let the fs.rm fallback destroy the checkout and its only-here commits.
    // The removal must fail closed while the directory exists.
    // 日本語
    // .git リンクを削除する: すると git は上位ディレクトリを探索して「外側の」リポジトリについて答えるので、
    // detached/未マージのガードが無効になり、fs.rm によるフォールバックでチェックアウトとそこにしか無いコミットを
    // 消してしまう。ディレクトリが存在する間は、削除は fail-closed でなければならない。
    await fs.rm(path.join(worktree.path, '.git'));
    const result = await service.removeUserWorktree('sess-nogit', {
      deleteBranch: true,
    });
    expect(result.success).toBe(false);
    await expect(fs.lstat(worktree.path)).resolves.toBeTruthy();
    expect(
      await fs.readFile(path.join(worktree.path, 'work.txt'), 'utf8'),
    ).toBe('precious\n');
  });

  // 【補足】同名タグがあっても、所有しているスラッグブランチは正しく削除する（タグの方は残る）。
  it('removeUserWorktree deletes the slug branch when a same-named tag exists', async () => {
    // A named worktree sits on worktree-<slug>; a same-named tag would make
    // --abbrev-ref report heads/worktree-<slug>, breaking the ownership
    // comparison and skipping the delete. The full-ref probe keeps the bare
    // name so the owned slug branch is still deleted.
    // 日本語
    // 名前付き worktree は worktree-<slug> 上にある。同名タグがあると --abbrev-ref は heads/worktree-<slug> を返し、
    // 所有判定の比較が壊れて削除が見送られてしまう。完全な参照名（full-ref）で調べれば素の名前が得られるので、
    // 所有するスラッグブランチは引き続き削除される。
    const created = await service.createUserWorktree('sess-tagbranch', 'main');
    expect(created.success).toBe(true);
    expect(created.worktree!.branch).toBe('worktree-sess-tagbranch');
    git(repoRoot, 'tag', 'worktree-sess-tagbranch');
    const result = await service.removeUserWorktree('sess-tagbranch', {
      deleteBranch: true,
    });
    expect(result.success).toBe(true);
    expect(result.deletedBranch).toBe('worktree-sess-tagbranch');
    expect(git(repoRoot, 'branch', '--list', 'worktree-sess-tagbranch')).toBe(
      '',
    );
  });

  // 【補足】removePreparedUserWorktree の第 5 引数 branchOwned=false は「このブランチは自分が作ったものではない」の意。
  // 基点にある同名ブランチ worktree-<slug> を消さないことを確認する。
  it('prepared finalize with branchOwned=false keeps a same-slug branch at base', async () => {
    git(repoRoot, 'branch', 'worktree-sess-fin');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const created = await service.createUserWorktree('sess-fin', 'main', {
      detached: true,
    });
    expect(created.success).toBe(true);
    const removed = await service.removePreparedUserWorktree(
      'sess-fin',
      null,
      base,
      undefined,
      false,
    );
    expect(removed.success).toBe(true);
    expect(git(repoRoot, 'branch', '--list', 'worktree-sess-fin')).toBe(
      'worktree-sess-fin',
    );
  });

  // 【補足】ユーザーが独自コミットを積んだ `worktree-<slug>` ブランチは、detached worktree 削除時も先端ごと残す。
  it('removeUserWorktree keeps an unrelated worktree-<slug> branch with its own commits', async () => {
    git(repoRoot, 'branch', 'worktree-sess-diverged');
    git(repoRoot, 'checkout', '-q', 'worktree-sess-diverged');
    await fs.writeFile(path.join(repoRoot, 'user.txt'), 'user work\n');
    git(repoRoot, 'add', 'user.txt');
    git(repoRoot, 'commit', '-qm', 'user work', '--no-verify');
    const userTip = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'checkout', '-q', 'main');
    const worktree = await createDetached('sess-diverged');

    const result = await service.removeUserWorktree('sess-diverged', {
      deleteBranch: true,
    });

    expect(result.success).toBe(true);
    expect(git(repoRoot, 'rev-parse', 'worktree-sess-diverged')).toBe(userTip);
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
  });

  // 【補足】サイドカー由来の所有情報（branchOwned=false）が「現在どのブランチにいるか」より優先されることを確認する。
  it('removeUserWorktree with branchOwned=false keeps a user worktree-<slug> branch the checkout was switched onto (6890579653)', async () => {
    // A detached session worktree later switched in place onto a user-created
    // worktree-<slug> branch: the recorded ownership (branchOwned=false, as
    // the sidecar-based callers pass for a detached creation) is authoritative.
    // The current branch must not infer ownership and delete the user's ref.
    // 日本語
    // detached のセッション worktree が後で、ユーザーが作った worktree-<slug> ブランチへその場で切り替えられたケース:
    // 記録された所有情報（branchOwned=false。サイドカーに基づく呼び出し側が detached 作成に対して渡す値）が正。
    // 現在のブランチから所有権を推測してユーザーの参照を削除してはならない。
    git(repoRoot, 'branch', 'worktree-sess-inplace');
    const userTip = git(repoRoot, 'rev-parse', 'worktree-sess-inplace');
    const worktree = await createDetached('sess-inplace');
    git(worktree.path, 'checkout', '-q', 'worktree-sess-inplace');

    const result = await service.removeUserWorktree('sess-inplace', {
      deleteBranch: true,
      branchOwned: false,
      baseCommit: git(repoRoot, 'rev-parse', 'HEAD'),
    });

    expect(result.success).toBe(true);
    expect(result.deletedBranch).toBeUndefined();
    expect(result.keptBranch).toBe('worktree-sess-inplace');
    expect(git(repoRoot, 'rev-parse', 'worktree-sess-inplace')).toBe(userTip);
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
  });

  // 【補足】ブランチ作成直後の post-checkout フックが失敗しても、切り替え自体は完了しているので成功扱いにする。
  it('createWorktreeBranch succeeds when the post-checkout hook fails after the switch', async () => {
    const worktree = await createDetached('sess-hooked');
    // The worktree inherits the repo's hooks (configureHooksPath). A
    // failing post-checkout hook throws AFTER `switch -c` moved the
    // checkout: the branch exists and the checkout sits on it, so the
    // operation must report success — treating it as "no branch" would
    // leave the sidecar naming a state that no longer exists.
    // 日本語
    // worktree はリポジトリのフックを継承する（configureHooksPath）。失敗する post-checkout フックは
    // `switch -c` がチェックアウトを移動した「後」に例外を投げる: ブランチは存在し、チェックアウトもその上にあるので、
    // 操作は成功を報告しなければならない — 「ブランチなし」と扱うと、サイドカーがもう存在しない状態を指したままになる。
    const hooksDir = path.join(repoRoot, '.git', 'hooks');
    await fs.mkdir(hooksDir, { recursive: true });
    const hook = path.join(hooksDir, 'post-checkout');
    await fs.writeFile(hook, '#!/bin/sh\nexit 1\n');
    await fs.chmod(hook, 0o755);

    await service.createWorktreeBranch(worktree.path, 'feat/hooked');

    expect(git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/hooked',
    );
    expect(
      git(
        repoRoot,
        'branch',
        '--list',
        'feat/hooked',
        '--format=%(refname:short)',
      ),
    ).toBe('feat/hooked');
  });

  // 【補足】基点コミットがどのブランチからも到達不能になっても、自前のコミットが無ければ baseCommit を手がかりに削除できる。
  it('removes a zero-commit detached worktree whose base is unreachable', async () => {
    // The base sha is reachable from no branch (main moved past it via a
    // force-reset to an unrelated root): the plain reachability guard
    // would refuse a worktree with zero commits of its own. With the
    // creation base in hand, removal proceeds.
    // 日本語
    // 基点の sha はどのブランチからも到達できない（main が無関係なルートへの強制リセットで先に進んだ）。
    // 単純な到達可能性のガードだと、自前のコミットがゼロの worktree でも拒否してしまう。作成基点が分かっていれば削除は進む。
    // 【補足】`checkout --orphan` で履歴の無いブランチを作り、それを main に改名して元の履歴から切り離している。
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const worktree = await createDetached('sess-unreachable');
    git(repoRoot, 'checkout', '-q', '--orphan', 'fresh');
    git(repoRoot, 'commit', '--allow-empty', '-qm', 'unrelated', '--no-verify');
    git(repoRoot, 'branch', '-M', 'fresh', 'main');
    // base is now unreachable from any branch.
    // 日本語: これで base はどのブランチからも到達不能。
    expect(
      git(
        repoRoot,
        'for-each-ref',
        '--contains',
        base,
        '--format=%(refname)',
        'refs/heads',
      ),
    ).toBe('');

    const withBase = await service.removeUserWorktree('sess-unreachable', {
      deleteBranch: true,
      baseCommit: base,
    });
    expect(withBase.success).toBe(true);
    await expect(fs.lstat(worktree.path)).rejects.toThrow();
  });

  // 【補足】ただし baseCommit を渡していても、自前の未マージコミットがあれば引き続き拒否する（上の近道の適用範囲の確認）。
  it('still refuses a detached worktree with its own unmerged commits', async () => {
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    const worktree = await createDetached('sess-agent-commits');
    await fs.writeFile(path.join(worktree.path, 'agent.txt'), 'work\n');
    git(worktree.path, 'add', 'agent.txt');
    git(worktree.path, 'commit', '-qm', 'agent work', '--no-verify');
    const result = await service.removeUserWorktree('sess-agent-commits', {
      deleteBranch: true,
      baseCommit: base,
    });
    expect(result.success).toBe(false);
    expect(result.branchPreserved).toBe(true);
    await expect(fs.lstat(worktree.path)).resolves.toBeDefined();
  });

  // 【補足】名前付き作成で所有が確実なスラッグブランチは、チェックアウトが別ブランチへ移っていても削除する。
  // 現在いるブランチ（fix）は keptBranch として残したことを報告する。
  it('deletes the owned slug branch even when the checkout moved away', async () => {
    // A named creation owns its slug ref provably; switching branches
    // inside the worktree must not leak the ref (which would block a
    // later enter_worktree of the same name).
    // 日本語
    // 名前付き作成はスラッグ参照を所有していることが証明できる。worktree 内でブランチを切り替えても参照を
    // 漏らしてはならない（漏れると、後で同じ名前で enter_worktree するのを妨げる）。
    const created = await service.createUserWorktree(
      'sess-named-drift',
      'main',
    );
    expect(created.success).toBe(true);
    git(created.worktree!.path, 'checkout', '-q', '-b', 'fix');
    const result = await service.removeUserWorktree('sess-named-drift', {
      deleteBranch: true,
      branchOwned: true,
    });
    expect(result.success).toBe(true);
    expect(result.deletedBranch).toBe('worktree-sess-named-drift');
    expect(result.keptBranch).toBe('fix');
    expect(git(repoRoot, 'branch', '--list', 'worktree-sess-named-drift')).toBe(
      '',
    );
  });

  // 【補足】その場でブランチ化した detached worktree の削除では、残るブランチ名（作業への手がかり）を keptBranch で報告する。
  it('reports the surviving branch for an in-place-branched detached worktree', async () => {
    // No slug ref was ever created: the removal deletes no branch and
    // must name the branch that survives (the handle to the work).
    // 日本語
    // スラッグ参照は一度も作られていない: 削除処理はブランチを何も消さず、残るブランチ（作業への手がかり）を示さなければならない。
    const worktree = await createDetached('sess-inplace');
    await service.createWorktreeBranch(worktree.path, 'feat/x');
    const result = await service.removeUserWorktree('sess-inplace', {
      deleteBranch: true,
    });
    expect(result.success).toBe(true);
    expect(result.deletedBranch).toBeUndefined();
    expect(result.keptBranch).toBe('feat/x');
    expect(
      git(repoRoot, 'branch', '--list', 'feat/x', '--format=%(refname:short)'),
    ).toBe('feat/x');
  });
});
