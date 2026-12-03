/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * simple-git 4 strips git-impacting environment variables from the child
 * unless the client names them in `allowEnvironment`. `gitEnv()` deliberately
 * preserves the operator's commit identity, TLS trust anchors and protocol
 * allowlist; the guarded loader must re-allow exactly those keys so a real
 * GitWorktreeService call still spawns when they are set. Real git + real
 * simple-git against a temp repo — the unit suites mock the factory and cannot
 * see the spawn-time guard.
 *
 * 日本語
 * simple-git 4 は、クライアントが `allowEnvironment` で明示しない限り、git の動作に影響する
 * 環境変数（GIT_* 系など）を子プロセスに渡す前に「危険」とみなして拒否する。一方 `gitEnv()` は
 * 運用者のコミット作成者情報（commit identity）、TLS の信頼アンカー（CA 証明書の場所）、
 * プロトコル許可リスト（GIT_ALLOW_PROTOCOL）を意図的に残す。そのためガード付きローダーは
 * ちょうどそれらのキーを再許可し、これらが設定されていても実際の GitWorktreeService の呼び出しが
 * git を起動できなければならない。ここでは実際の git と実際の simple-git を一時リポジトリに対して使う。
 * ユニットテスト側は simple-git のファクトリをモックするため、起動時（spawn 時）のガードを検証できない。
 */

// 【補足】このファイルの役割: utils/load-simple-git.ts の loadSimpleGit() が simple-git に渡す
// allowEnvironment 設定と、utils/git-branches.ts の gitEnv() が残す環境変数の組み合わせを、
// 実 git で結合テストする（*.integ.test.ts は実プロセスを起動する結合テストの命名）。
// 対象は gitWorktreeService.ts の getCurrentCommitHash() / getCurrentBranch() /
// createUserWorktree({ carryDirtyState }) で、いずれも内部で simple-git(...).env(gitEnv()) を使う。
// このテストが無いと、運用者が GIT_AUTHOR_NAME 等を設定している環境でだけ
// 「git が一切起動しない」という不具合が、モックだらけのユニットテストをすり抜けてしまう。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitWorktreeService } from './gitWorktreeService.js';

// 【補足】テスト用の小さなヘルパー。execFileSync で git を同期実行し、標準出力を文字列で返す。
// フィクスチャ（初期リポジトリ）の準備は simple-git を通さずに行い、テスト対象と切り離している。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('GitWorktreeService — gitEnv passthrough under the simple-git 4 env guard', () => {
  // 【補足】実 git を起動するので、テスト本体と beforeEach/afterEach のタイムアウトを 30 秒に延ばす。
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  let repoParent: string;
  let repoRoot: string;

  beforeEach(async () => {
    // 【補足】各テストごとに一時ディレクトリへ main ブランチ・コミット 1 つのリポジトリを作る。
    // realpath で解決するのは、macOS の /var → /private/var のようなシンボリックリンクで
    // パス比較がずれないようにするため。
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-envpass-'));
    repoParent = await fs.realpath(dir);
    repoRoot = path.join(repoParent, 'repo');
    await fs.mkdir(repoRoot);
    git(repoRoot, 'init', '-q', '-b', 'main');
    git(repoRoot, 'config', 'user.email', 't@e.com');
    git(repoRoot, 'config', 'user.name', 't');
    git(repoRoot, 'config', 'commit.gpgsign', 'false');
    // An ambient core.autocrlf=true rewrites the carried file to CRLF and
    // fails the content assertion; pin the fixture to LF.
    // 日本語
    // 環境側で core.autocrlf=true が設定されていると、持ち越したファイルが CRLF に書き換わって
    // 内容の検証に失敗する。フィクスチャでは LF に固定する。
    git(repoRoot, 'config', 'core.autocrlf', 'false');
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'base\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-q', '-m', 'init', '--no-verify');
  });

  // 【補足】vi.stubEnv で差し替えた環境変数を元に戻し、一時リポジトリを削除する。
  // 戻さないと後続テストやほかのテストファイルに GIT_* 変数が漏れる。
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(repoParent, { recursive: true, force: true });
  });

  // 【補足】GIT_AUTHOR_* / GIT_COMMITTER_*（コミット作成者情報）が環境にあっても、
  // HEAD のコミットハッシュ（40 桁の 16 進）とブランチ名を読めることを確認する。
  // 許可リスト漏れがあると simple-git が spawn 前に例外を投げ、ここが reject になる。
  it('reads HEAD with ambient commit identity variables set', async () => {
    vi.stubEnv('GIT_AUTHOR_NAME', 'Operator');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'operator@example.invalid');
    vi.stubEnv('GIT_COMMITTER_NAME', 'Operator');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'operator@example.invalid');
    const service = new GitWorktreeService(repoRoot);
    await expect(service.getCurrentCommitHash()).resolves.toMatch(
      /^[0-9a-f]{40}$/,
    );
    await expect(service.getCurrentBranch()).resolves.toBe('main');
  });

  // 【補足】GIT_ALLOW_PROTOCOL（gitEnv() が安全な値に整える＝scrubbed）と、
  // TLS の CA 指定（GIT_SSL_CAINFO / GIT_SSL_CAPATH）が設定されていても HEAD を読めることを確認する。
  // パスは存在しなくてよい（ローカル操作なので TLS は使われない。見たいのは spawn 時ガードの通過のみ）。
  it('reads HEAD with a scrubbed GIT_ALLOW_PROTOCOL and TLS anchors set', async () => {
    vi.stubEnv('GIT_ALLOW_PROTOCOL', 'https:ssh');
    vi.stubEnv('GIT_SSL_CAINFO', '/operator/ca.pem');
    vi.stubEnv('GIT_SSL_CAPATH', '/operator/certs');
    const service = new GitWorktreeService(repoRoot);
    await expect(service.getCurrentCommitHash()).resolves.toMatch(
      /^[0-9a-f]{40}$/,
    );
  });

  it('carries dirty state into a worktree with ambient identity set', async () => {
    vi.stubEnv('GIT_AUTHOR_NAME', 'Operator');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'operator@example.invalid');
    vi.stubEnv('GIT_COMMITTER_NAME', 'Operator');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'operator@example.invalid');
    // A tracked edit makes createUserWorktree({carryDirtyState}) run
    // `stash create` / `stash apply` through simple-git with gitEnv();
    // without the loader's allowEnvironment passthrough the ambient identity
    // keys throw at the spawn-time environment guard before any git runs.
    // 日本語
    // 追跡ファイルを編集しておくと、createUserWorktree({carryDirtyState}) が gitEnv() 付きの
    // simple-git 経由で `stash create` / `stash apply` を実行する。ローダーの allowEnvironment
    // による許可が無いと、環境にある作成者情報のキーのせいで、git が 1 回も走る前に
    // spawn 時の環境変数ガードで例外になる。
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'dirty\n');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('envpass', 'main', {
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    // The carried overlay landed: the worktree holds the dirty content, not
    // just the committed base — proof the guarded stash calls actually ran.
    // 日本語
    // 持ち越した変更（overlay）が反映されている: worktree にはコミット済みの内容ではなく
    // ダーティな内容がある。これがガード付きの stash 呼び出しが実際に動いた証拠になる。
    expect(await fs.readFile(path.join(wt, 'README.md'), 'utf8')).toBe(
      'dirty\n',
    );
  });
});
