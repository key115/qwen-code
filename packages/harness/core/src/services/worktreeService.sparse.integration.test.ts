/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sparse-checkout coverage for worktree creation.
 *
 * This file deliberately does not mock `node:child_process`: the behaviour under
 * test is what Git actually materializes on disk, which a stubbed `git` cannot
 * demonstrate.
 *
 * 日本語
 * worktree 作成時の sparse-checkout（リポジトリの一部ディレクトリだけをチェックアウトする機能）のテスト。
 *
 * このファイルでは意図的に `node:child_process` をモックしない。検証したいのは
 * Git が実際にディスク上へ何を展開（materialize）するかであり、スタブ化した `git` ではそれを示せないため。
 *
 * 【補足】このファイルの役割: getOrCreateWorktree(repoRoot, slug, { sparsePaths }) について、
 *   - 指定ディレクトリだけが展開され、git status がクリーンなこと
 *   - 中断された sparse checkout を再開時に修復すること
 *   - 不正なパス指定を拒否し、失敗時にブランチや worktree の残骸を残さないこと
 *   - ユーザーのコミットを持つ既存ブランチを壊さないこと
 *   を本物の git で確認する。sparsePaths はモノレポで巨大なリポジトリの一部だけを扱うための設定。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  getOrCreateWorktree,
  getWorktreePath,
  worktreeBranchName,
} from './worktreeService.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    // Repository-level hooks would otherwise run against these fixtures.
    // こうしないと、リポジトリレベルのフック（開発者のグローバル設定経由のものも含む）がテスト用リポジトリに対して動いてしまう。
    env: { ...process.env, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

async function exists(target: string): Promise<boolean> {
  return fs
    .access(target)
    .then(() => true)
    .catch(() => false);
}

describe('getOrCreateWorktree sparsePaths (real git)', { timeout: 60_000 }, () => {
  let root: string;
  let repoRoot: string;

  // 【補足】各テストの前に pkg-a/ pkg-b/ docs/ の 3 ディレクトリと root.txt を持つ
  // 本物の git リポジトリを作る。sparsePaths でどのディレクトリが展開されたかを比べるための構成。
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-sparse-'));
    repoRoot = path.join(root, 'repo');
    await fs.mkdir(repoRoot, { recursive: true });

    git(repoRoot, 'init', '-q', '-b', 'main');
    git(repoRoot, 'config', 'user.email', 'sparse@test.invalid');
    git(repoRoot, 'config', 'user.name', 'Sparse Test');
    git(repoRoot, 'config', 'core.hooksPath', '/dev/null');

    for (const dir of ['pkg-a', 'pkg-b', 'docs']) {
      await fs.mkdir(path.join(repoRoot, dir), { recursive: true });
      await fs.writeFile(path.join(repoRoot, dir, 'file.txt'), `${dir}\n`);
    }
    await fs.writeFile(path.join(repoRoot, 'root.txt'), 'root\n');
    git(repoRoot, 'add', '-A');
    git(repoRoot, 'commit', '-qm', 'initial');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('checks out only the selected directories', async () => {
    const result = await getOrCreateWorktree(repoRoot, 'sparse-one', {
      baseRef: 'head',
      sparsePaths: ['pkg-a'],
    });

    expect(result.existed).toBe(false);
    expect(await exists(path.join(result.worktreePath, 'pkg-a/file.txt'))).toBe(
      true,
    );
    expect(await exists(path.join(result.worktreePath, 'pkg-b'))).toBe(false);
    expect(await exists(path.join(result.worktreePath, 'docs'))).toBe(false);
    // Cone mode always materializes top-level files.
    // cone モード（ディレクトリ単位で指定する sparse-checkout の方式）では、ルート直下のファイルは常に展開される。
    expect(await exists(path.join(result.worktreePath, 'root.txt'))).toBe(true);
  });

  // 【補足】展開しなかったファイルが「削除された変更」として git status に出ないこと。
  // 出てしまうと worktree 終了時の「未コミットの変更があるか」判定（countWorktreeChanges 等）が誤る。
  it('leaves the sparse worktree with a clean Git status', async () => {
    const result = await getOrCreateWorktree(repoRoot, 'sparse-status', {
      baseRef: 'head',
      sparsePaths: ['pkg-a'],
    });

    expect(git(result.worktreePath, 'status', '--porcelain').trim()).toBe('');
  });

  it('supports several selected directories', async () => {
    const result = await getOrCreateWorktree(repoRoot, 'sparse-many', {
      baseRef: 'head',
      sparsePaths: ['pkg-a', 'docs'],
    });

    expect(await exists(path.join(result.worktreePath, 'pkg-a/file.txt'))).toBe(
      true,
    );
    expect(await exists(path.join(result.worktreePath, 'docs/file.txt'))).toBe(
      true,
    );
    expect(await exists(path.join(result.worktreePath, 'pkg-b'))).toBe(false);
  });

  it('accepts a directory written with a trailing separator', async () => {
    // `pkg-a/` is how directories are written in gitignore and sparse-checkout,
    // so it must not be rejected as an empty path segment.
    // `pkg-a/` は gitignore や sparse-checkout でのディレクトリの一般的な書き方なので、
    // 末尾の区切り文字を「空のパス要素」とみなして拒否してはならない。
    const result = await getOrCreateWorktree(repoRoot, 'sparse-trailing', {
      baseRef: 'head',
      sparsePaths: ['pkg-a/'],
    });

    expect(await exists(path.join(result.worktreePath, 'pkg-a/file.txt'))).toBe(
      true,
    );
    expect(await exists(path.join(result.worktreePath, 'pkg-b'))).toBe(false);
  });

  it('checks out the whole tree when no sparsePaths are configured', async () => {
    const result = await getOrCreateWorktree(repoRoot, 'sparse-none', {
      baseRef: 'head',
    });

    for (const dir of ['pkg-a', 'pkg-b', 'docs']) {
      expect(await exists(path.join(result.worktreePath, dir, 'file.txt'))).toBe(
        true,
      );
    }
  });

  // 【補足】作成途中で中断された worktree（`git worktree add --no-checkout` まで済んで、ファイル展開前に
  // 止まった状態）を手作りし、再度 getOrCreateWorktree を呼ぶと修復して展開することを確認する。
  // configured=true は core.sparseCheckout 設定だけ書かれた状態（下のコメント参照）。
  // 実装が「設定がある＝展開済み」と誤判定しないことが重要。
  it.each([false, true])(
    'repairs an interrupted sparse checkout with persisted sparse config: %s',
    async (configured) => {
      const slug = 'sparse-resume';
      const worktreePath = getWorktreePath(repoRoot, slug);
      await fs.mkdir(path.dirname(worktreePath), { recursive: true });
      git(
        repoRoot,
        'worktree',
        'add',
        '--no-track',
        '--no-checkout',
        '-B',
        worktreeBranchName(slug),
        worktreePath,
        'HEAD',
      );
      if (configured) {
        // sparse-checkout 在写入索引前先保存配置；两步之间中断不能被判定为检出完成。
        // （中国語の訳）sparse-checkout はインデックスを書き込む前に設定を保存する。
        // この 2 ステップの間で中断した状態を「チェックアウト完了」と判定してはならない。
        git(worktreePath, 'config', 'core.sparseCheckout', 'true');
      }
      expect(await exists(path.join(worktreePath, 'pkg-a/file.txt'))).toBe(false);

      const resumed = await getOrCreateWorktree(repoRoot, slug, {
        baseRef: 'head',
        sparsePaths: ['pkg-a'],
      });

      expect(resumed.existed).toBe(true);
      expect(await exists(path.join(worktreePath, 'pkg-a/file.txt'))).toBe(true);
      expect(await exists(path.join(worktreePath, 'pkg-b'))).toBe(false);
    },
  );

  // 【補足】完成済みの sparse worktree を再開するとき、新しい sparsePaths（pkg-b）で
  // 展開範囲（cone）を書き換えないこと。既存 worktree の作業状態をユーザーの意図なく変えないため。
  it('does not rewrite the cone of a completed sparse worktree on resume', async () => {
    const initial = await getOrCreateWorktree(repoRoot, 'sparse-stable', {
      baseRef: 'head',
      sparsePaths: ['pkg-a'],
    });

    const resumed = await getOrCreateWorktree(repoRoot, 'sparse-stable', {
      baseRef: 'head',
      sparsePaths: ['pkg-b'],
    });

    expect(resumed.existed).toBe(true);
    expect(await exists(path.join(initial.worktreePath, 'pkg-a/file.txt'))).toBe(
      true,
    );
    expect(await exists(path.join(initial.worktreePath, 'pkg-b'))).toBe(false);
  });

  // 【補足】不正な sparsePaths（絶対パス・親への脱出・'.'・空文字）は、worktree を作る前の検証段階で
  // 拒否され、ディレクトリも `git worktree list` のエントリも残らないこと。
  it.each([
    ['an absolute path', '/etc'],
    ['a parent traversal', '../outside'],
    ['a nested parent traversal', 'pkg-a/../../outside'],
    ['a bare dot', '.'],
    ['an empty entry', ''],
  ])('rejects %s without creating a worktree', async (_label, candidate) => {
    const slug = 'sparse-invalid';

    await expect(
      getOrCreateWorktree(repoRoot, slug, {
        baseRef: 'head',
        sparsePaths: [candidate],
      }),
    ).rejects.toThrow(/Invalid worktree sparsePaths entry/);

    expect(await exists(getWorktreePath(repoRoot, slug))).toBe(false);
    expect(git(repoRoot, 'worktree', 'list')).not.toContain(slug);
  });

  it('leaves no worktree or orphan branch when creation fails', async () => {
    const slug = 'sparse-broken';
    // An occupied target makes `git worktree add` fail, but `-B` has already
    // created the branch by then.
    // 作成先パスが既に使われていると `git worktree add` は失敗するが、その時点で `-B` がブランチを
    // 作ってしまっている。【補足】実装がそのブランチを後始末し、孤立ブランチ（orphan branch）を残さないことを確認する。
    await fs.mkdir(getWorktreePath(repoRoot, slug), { recursive: true });
    await fs.writeFile(
      path.join(getWorktreePath(repoRoot, slug), 'occupied.txt'),
      'in the way\n',
    );

    await expect(
      getOrCreateWorktree(repoRoot, slug, {
        baseRef: 'head',
        sparsePaths: ['pkg-a'],
      }),
    ).rejects.toThrow(/Failed to create worktree/);

    expect(git(repoRoot, 'worktree', 'list')).not.toContain(slug);
    expect(git(repoRoot, 'branch', '--list')).not.toContain(
      worktreeBranchName(slug),
    );
  });

  it('preserves a pre-existing branch when creation fails', async () => {
    // Git validates the target path before `-B` takes effect, so a branch that
    // already carries user commits must survive a failed creation.
    // Git は `-B` が効く前に作成先パスを検証するので、ユーザーのコミットを既に持つブランチは
    // 作成失敗後も残っていなければならない。【補足】上のテストの後始末が、既存ブランチまで消さないことの確認。
    const slug = 'sparse-existing';
    const branch = worktreeBranchName(slug);

    git(repoRoot, 'branch', branch);
    await fs.writeFile(path.join(repoRoot, 'user-work.txt'), 'precious\n');
    git(repoRoot, 'add', '-A');
    git(repoRoot, 'commit', '-qm', 'user work');
    git(repoRoot, 'branch', '-f', branch, 'HEAD');
    const preservedSha = git(repoRoot, 'rev-parse', branch).trim();

    await fs.mkdir(getWorktreePath(repoRoot, slug), { recursive: true });
    await fs.writeFile(
      path.join(getWorktreePath(repoRoot, slug), 'occupied.txt'),
      'in the way\n',
    );

    await expect(
      getOrCreateWorktree(repoRoot, slug, {
        baseRef: 'head',
        sparsePaths: ['pkg-a'],
      }),
    ).rejects.toThrow(/Failed to create worktree/);

    expect(git(repoRoot, 'rev-parse', branch).trim()).toBe(preservedSha);
  });

  // 【補足】worktree 用ブランチ名（worktree-<slug>）と同名のブランチに main に無いコミットがある場合、
  // `-B`（強制リセット）で上書きせずエラーにすること。ユーザーの作業を失わないための安全策。
  it('refuses to reset a pre-existing branch with committed work', async () => {
    const slug = 'sparse-committed';
    const branch = worktreeBranchName(slug);

    git(repoRoot, 'switch', '-q', '-c', branch);
    await fs.writeFile(path.join(repoRoot, 'precious.txt'), 'keep me\n');
    git(repoRoot, 'add', 'precious.txt');
    git(repoRoot, 'commit', '-qm', 'precious worktree commit');
    const preservedSha = git(repoRoot, 'rev-parse', 'HEAD').trim();
    git(repoRoot, 'switch', '-q', 'main');

    await expect(
      getOrCreateWorktree(repoRoot, slug, {
        baseRef: 'head',
        sparsePaths: ['pkg-a'],
      }),
    ).rejects.toThrow(/Refusing to reset existing worktree branch/);

    expect(git(repoRoot, 'rev-parse', branch).trim()).toBe(preservedSha);
    expect(await exists(getWorktreePath(repoRoot, slug))).toBe(false);
  });
});
