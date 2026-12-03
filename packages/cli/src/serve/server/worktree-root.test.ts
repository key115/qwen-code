/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモン側の worktree.root 設定読み取りと
// 包含（containment）判定（./worktree-root.ts）を検証するテスト。
// - readWorkspaceWorktreeRoot: 既定値、信頼済み/未信頼ワークスペースでの扱い、不正値でのフェイルクローズ。
// - resolveWorkspaceWorktreeRootSetting: 不正値のとき例外ではなく番兵値（INVALID_WORKTREE_ROOT_SENTINEL）を返すこと。
// - isWorktreePathInManagedRoots: カスタムルートがシンボリックリンクでリポジトリ外を指す場合に拒否すること。
// 実ファイルシステム上の一時ディレクトリ（os.tmpdir() 配下）を使い、モックは使わない。
// 関連: packages/core/src/utils/worktree-root.ts（parseWorktreeRoot / InvalidWorktreeRootError の定義元）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKTREE_ROOT,
  InvalidWorktreeRootError,
  parseWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import {
  INVALID_WORKTREE_ROOT_SENTINEL,
  isWorktreePathInManagedRoots,
  readWorkspaceWorktreeRoot,
  resolveWorkspaceWorktreeRootSetting,
} from './worktree-root.js';

describe('serve worktree-root settings reader and containment', () => {
  // 【補足】各テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
  // `dirs.splice(0)` は配列を空にしつつ取り出した要素を返すので、二重削除を防げる。
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // 【補足】テスト用の隔離環境を作るヘルパー。
  // 1. 一時ディレクトリ配下に home/ と repo/.git/ を作る（repo は Git リポジトリに見せかける）。
  // 2. HOME / USERPROFILE / QWEN_HOME を一時 home に向け、開発者自身のユーザー設定を読まないようにする。
  // 3. システム設定・システム既定値のパスを存在しないファイルに向け、マシン全体の設定の影響も排除する。
  // 戻り値の env は readWorkspaceWorktreeRoot の `environment` オプションに渡す（process.env 自体は変更しない）。
  async function makeFixture(): Promise<{
    root: string;
    home: string;
    repo: string;
    env: NodeJS.ProcessEnv;
  }> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'serve-wt-root-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const repo = path.join(root, 'repo');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    return {
      root,
      home,
      repo,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        QWEN_HOME: path.join(home, '.qwen'),
        QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
          root,
          'missing-system-settings.json',
        ),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
          root,
          'missing-system-defaults.json',
        ),
      },
    };
  }

  // 【補足】設定ファイルが無ければ既定値 `.qwen/worktrees`（DEFAULT_WORKTREE_ROOT）になり、
  // isDefault が true であることを確認する。
  it('defaults to .qwen/worktrees when unset', async () => {
    const { repo, env } = await makeFixture();
    const parsed = readWorkspaceWorktreeRoot(repo, {
      environment: env,
      workspaceTrusted: true,
    });
    expect(parsed.normalized).toBe(DEFAULT_WORKTREE_ROOT);
    expect(parsed.isDefault).toBe(true);
  });

  // 【補足】ワークスペース設定（repo/.qwen/settings.json）の worktree.root は、ワークスペースが
  // 信頼済みのときだけ採用され、未信頼なら無視されて既定値に戻ることを確認する。
  // 未信頼リポジトリが worktree の作成先を勝手に変えられないようにするためのセキュリティ上の検証。
  it('honors worktree.root from trusted workspace settings and ignores it when untrusted', async () => {
    const { repo, env } = await makeFixture();
    await fs.mkdir(path.join(repo, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.qwen', 'settings.json'),
      JSON.stringify({ worktree: { root: '.worktrees' } }),
    );

    const trusted = readWorkspaceWorktreeRoot(repo, {
      environment: env,
      workspaceTrusted: true,
    });
    expect(trusted.normalized).toBe('.worktrees');
    expect(trusted.isDefault).toBe(false);

    const untrusted = readWorkspaceWorktreeRoot(repo, {
      environment: env,
      workspaceTrusted: false,
    });
    expect(untrusted.normalized).toBe(DEFAULT_WORKTREE_ROOT);
    expect(untrusted.isDefault).toBe(true);
  });

  // 【補足】リポジトリ外へ抜ける `../escape` のような不正値では、黙って既定値にフォールバックせず
  // InvalidWorktreeRootError を投げる（フェイルクローズ）こと、そして例外を投げない版の
  // resolveWorkspaceWorktreeRootSetting は番兵値を返すことを確認する。
  // フォールバックすると、ユーザーの意図と違う場所に worktree が作られてしまうため。
  it('fails closed on invalid worktree.root instead of falling back to default', async () => {
    const { repo, env } = await makeFixture();
    await fs.mkdir(path.join(repo, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.qwen', 'settings.json'),
      JSON.stringify({ worktree: { root: '../escape' } }),
    );

    expect(() =>
      readWorkspaceWorktreeRoot(repo, {
        environment: env,
        workspaceTrusted: true,
      }),
    ).toThrow(InvalidWorktreeRootError);
    expect(
      resolveWorkspaceWorktreeRootSetting(repo, {
        environment: env,
        workspaceTrusted: true,
      }),
    ).toBe(INVALID_WORKTREE_ROOT_SENTINEL);
  });

  // 【補足】`worktree` セクションがオブジェクトでなく文字列の場合もエラーになることを確認する。
  // 設定のマージ処理で不正なセクションが黙って無視されるのを防ぐ検証。
  it('rejects a non-object worktree section', async () => {
    const { repo, env } = await makeFixture();
    await fs.mkdir(path.join(repo, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.qwen', 'settings.json'),
      JSON.stringify({ worktree: 'bad' }),
    );
    expect(() =>
      readWorkspaceWorktreeRoot(repo, {
        environment: env,
        workspaceTrusted: true,
      }),
    ).toThrow(InvalidWorktreeRootError);
  });

  // 【補足】カスタムルート `.worktrees` の包含チェックを検証する。
  // 1. 実ディレクトリのときは、その配下のチェックアウトが管理対象と判定される（true）。
  // 2. `.worktrees` をリポジトリ外を指すシンボリックリンクに差し替えると、リンク先のチェックアウトは
  //    管理対象外と判定される（false）。シンボリックリンク経由でリポジトリ外のディレクトリを
  //    操作・削除させる攻撃や事故を防ぐための検証。
  // realpath で一時ディレクトリを正規化しているのは、macOS の /var → /private/var のような
  // リンクで比較がずれるのを避けるため。
  it('enforces in-repo symlink containment for custom roots in isWorktreePathInManagedRoots', async () => {
    const { root, repo } = await makeFixture();
    const realRepo = await fs.realpath(repo);
    const inRepoCheckout = path.join(realRepo, '.worktrees', 'good-slug');
    await fs.mkdir(inRepoCheckout, { recursive: true });
    const parsed = parseWorktreeRoot('.worktrees');

    expect(
      isWorktreePathInManagedRoots(inRepoCheckout, [realRepo], parsed),
    ).toBe(true);

    // Replace .worktrees with a symlink pointing outside the repository.
    // .worktrees を、リポジトリ外を指すシンボリックリンクに置き換える。
    const outside = path.join(root, 'outside');
    const outsideCheckout = path.join(outside, 'escaped-slug');
    await fs.mkdir(outsideCheckout, { recursive: true });
    await fs.rm(path.join(realRepo, '.worktrees'), {
      recursive: true,
      force: true,
    });
    await fs.symlink(outside, path.join(realRepo, '.worktrees'));

    expect(
      isWorktreePathInManagedRoots(
        await fs.realpath(outsideCheckout),
        [realRepo],
        parsed,
      ),
    ).toBe(false);
  });
});
