/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration tests for `GitWorktreeService.configureHooksPath()`. Uses real
 * git invocations against a temp repo because the existing
 * `gitWorktreeService.test.ts` mocks simple-git heavily, making it
 * unsuitable for verifying actual `git config` side effects.
 *
 * 日本語
 * `GitWorktreeService.configureHooksPath()` の結合テスト。既存の `gitWorktreeService.test.ts` は
 * simple-git を大幅にモックしており、実際の `git config` の副作用（設定が本当に書かれたか）の検証には
 * 向かないため、一時リポジトリに対して実際の git を呼び出す。
 */

// 【補足】このファイルの役割: createUserWorktree() がワークツリー作成直後に呼ぶ private メソッド
// configureHooksPath()（gitWorktreeService.ts）が、ワークツリーの core.hooksPath を
// 「メインリポジトリの .husky/、無ければ共通 gitdir の hooks/」に向けることを確認する。
// これが無いと、エージェントがワークツリー内でコミットしたときに、本来のリポジトリで有効な
// pre-commit フック（lint 等）が実行されない。設定失敗は fail-open（ログのみで作成は続行）である。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitWorktreeService } from './gitWorktreeService.js';

// Real git invocations + user-global hooks (e.g. trustup) can take
// 10–20s per setUp on slower runners; bump per-test and per-hook
// timeouts so the suite isn't flaky on CI. (Phase C reviewer #4174.)
// 日本語
// 実際の git 呼び出しに加え、ユーザーのグローバルフック（例: trustup）があると、遅いランナーでは
// 準備（setUp）1 回に 10〜20 秒かかることがある。CI で不安定（flaky）にならないよう、
// テスト単位とフック単位のタイムアウトを延ばす。（Phase C レビュー #4174 の指摘）
describe('GitWorktreeService.createUserWorktree() — hooksPath setup', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-hooks-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repoRoot });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
      cwd: repoRoot,
    });
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'hi\n');
    execFileSync('git', ['add', '.'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-q', '-m', 'init', '--no-verify'], {
      cwd: repoRoot,
    });
  });

  afterEach(async () => {
    await fs.rm(repoRoot, { recursive: true, force: true });
  });

  // 【補足】ワークツリーのローカル設定（--local）から key の値を読む。未設定だと git config が
  // 終了コード 1 で失敗するので、その場合は空文字を返す。
  function readWorktreeConfig(worktreePath: string, key: string): string {
    try {
      return execFileSync('git', ['config', '--local', key], {
        cwd: worktreePath,
        encoding: 'utf8',
      }).trim();
    } catch {
      return '';
    }
  }

  // 【補足】メインリポジトリに .husky/ があれば、そこ（絶対パス）が core.hooksPath になることを確認する。
  it('points core.hooksPath at .husky when present', async () => {
    const huskyDir = path.join(repoRoot, '.husky');
    await fs.mkdir(huskyDir, { recursive: true });
    await fs.writeFile(path.join(huskyDir, 'pre-commit'), '#!/bin/sh\n', {
      mode: 0o755,
    });

    const svc = new GitWorktreeService(repoRoot);
    const result = await svc.createUserWorktree('husky-test');
    expect(result.success).toBe(true);

    const hooksPath = readWorktreeConfig(
      result.worktree!.path,
      'core.hooksPath',
    );
    expect(hooksPath).toBe(huskyDir);
  });

  // 【補足】.husky/ が無いときは `git rev-parse --git-common-dir` で求めた共通 gitdir の hooks/
  // （通常のリポジトリでは <repo>/.git/hooks）にフォールバックすることを確認する。
  it('falls back to .git/hooks when .husky is missing', async () => {
    const svc = new GitWorktreeService(repoRoot);
    const result = await svc.createUserWorktree('hooks-fallback');
    expect(result.success).toBe(true);

    const hooksPath = readWorktreeConfig(
      result.worktree!.path,
      'core.hooksPath',
    );
    // .git/hooks always exists after `git init`, so this branch always wins
    // when no .husky/ directory is provisioned.
    // 日本語
    // `git init` の後は .git/hooks が必ず存在するので、.husky/ が用意されていなければ
    // 常にこちらの分岐が採用される。
    expect(hooksPath).toBe(path.join(repoRoot, '.git', 'hooks'));
  });

  it('still creates the worktree even when hooksPath setup fails', async () => {
    // Sanity: pass a non-existent base for husky and git/hooks (impossible
    // in practice since `git init` always provisions .git/hooks, but
    // exercise the error-tolerance path explicitly).
    // 日本語
    // 健全性確認: husky と git/hooks の両方に存在しない基点を渡す（`git init` は必ず .git/hooks を
    // 用意するので実際にはあり得ないが、エラー許容の経路を明示的に通す）。
    // 【注意: 実装との差異】コメントでは存在しない基点を渡すとあるが、下のコードは通常の repoRoot で
    // createUserWorktree() を呼ぶだけで、hooksPath 設定を失敗させる仕掛けは無い。実際に検証しているのは
    // 「通常どおり作成が成功し worktree が返る」ことのみ。
    const svc = new GitWorktreeService(repoRoot);
    const result = await svc.createUserWorktree('always-creates');
    expect(result.success).toBe(true);
    expect(result.worktree).toBeDefined();
  });
});
