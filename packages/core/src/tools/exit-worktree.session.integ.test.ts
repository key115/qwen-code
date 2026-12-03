/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration tests for `ExitWorktreeTool.execute()` — specifically the
 * WorktreeSession sidecar cleanup introduced in Phase C.
 *
 * 日本語
 * `ExitWorktreeTool.execute()` の統合テスト。特に Phase C で導入された WorktreeSession
 * サイドカー（sidecar）ファイルの後片付けを検証する。
 *
 * 【補足】このファイルの役割: 本物の git リポジトリを一時ディレクトリに作り、enter_worktree で worktree に入り、
 * exit_worktree（exit-worktree.ts）で抜ける一連の流れを実際に動かして確認する。
 * サイドカーとは、セッションごとに保存される「このセッションはどの worktree にいるか」の記録ファイル
 * （services/worktreeSessionService.ts）。`--resume` でセッション再開時に worktree への紐付けを復元するのに使う。
 * 検証する観点:
 *  - keep ではサイドカーを残し、remove では消す（slug が一致する場合のみ）
 *  - worktree 削除時に消すブランチ/残すブランチをメッセージで正しく報告する
 *  - 別セッション（old-session）が作った worktree を、所有者の実行状態（runtime status の pid が生存しているか）
 *    に応じて削除してよいか判断する
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EnterWorktreeTool } from './enter-worktree.js';
import { ExitWorktreeTool } from './exit-worktree.js';
import {
  readWorktreeSession,
  writeWorktreeSession,
} from '../services/worktreeSessionService.js';
import { SessionService } from '../services/sessionService.js';
import { GitWorktreeService } from '../services/gitWorktreeService.js';
import { Storage } from '../config/storage.js';
import { writeRuntimeStatus } from '../utils/runtimeStatus.js';
import type { Config } from '../config/config.js';

// 【補足】Parameters<F>[0] は関数型 F の第 1 引数の型を取り出すユーティリティ型。build() の引数型を再利用している。
type ExitParams = Parameters<ExitWorktreeTool['build']>[0];

// 【補足】worktree を削除する引数。discard_changes: true は未コミットの変更があっても破棄して削除する指定。

const removeParams = (name: string): ExitParams => ({
  name,
  action: 'remove',
  discard_changes: true,
});

/** Exit config for a later session ('new-session' by default). （後から来た別セッション用の Config。既定は 'new-session'） */
const exitConfig = (
  targetDir: string,
  sessionService: SessionService,
  sessionId = 'new-session',
): Config =>
  ({
    getTargetDir: () => targetDir,
    getSessionId: () => sessionId,
    getSessionService: () => sessionService,
  }) as unknown as Config;

/** Records an 'old-session' runtime rooted at `dir` whose process is `pid`. （`dir` を作業ディレクトリとし、プロセス ID が `pid` の 'old-session' の実行状態を記録する） */
// 【補足】テストでは pid に 2147483647（存在しないプロセス＝停止済み扱い）か process.pid（自分自身＝稼働中扱い）を渡し、
// 所有セッションが生きているかどうかの判定を切り替える。
const writeOldSessionStatus = (dir: string, pid: number) =>
  writeRuntimeStatus(new Storage(dir).getRuntimeStatusPath('old-session'), {
    sessionId: 'old-session',
    workDir: dir,
    pid,
  });

// Real git invocations + user-global hooks can take 10-20s on slow
// runners; bump per-test and per-hook timeouts. (Phase C #4174.)
//
// 日本語
// 本物の git 呼び出しとユーザーのグローバル git フックは、遅い CI ランナーでは 10〜20 秒かかることがある。
// そのためテストごと・フックごとのタイムアウトを延ばしている（Phase C #4174）。
describe('ExitWorktreeTool — WorktreeSession sidecar cleanup', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  let repoRoot: string;
  let sessionService: SessionService;
  let sessionId: string;

  // 【補足】各テストの前に、1 コミットだけある新しい git リポジトリを作る。
  // realpath で解決するのは、macOS の /tmp → /private/tmp のようなシンボリックリンクでパス比較がずれないため。
  // 実行状態ファイルの保存先（runtime base dir）もリポジトリ内に隔離し、afterEach で元に戻す。
  beforeEach(async () => {
    const raw = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-exit-sess-'));
    repoRoot = await fs.realpath(raw);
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

    sessionService = new SessionService(repoRoot);
    Storage.setRuntimeBaseDir(path.join(repoRoot, '.runtime'));
    sessionId = 'session-' + Math.random().toString(36).slice(2, 10);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fs.rm(repoRoot, { recursive: true, force: true });
  });

  function makeConfig(): Config {
    return {
      getTargetDir: () => repoRoot,
      getSessionId: () => sessionId,
      getSessionService: () => sessionService,
      // Phase D-2: EnterWorktreeTool (used here for setup) reads this
      // setting; return empty so the symlink loop is a no-op.
      // Phase D-2: 準備に使う EnterWorktreeTool がこの設定を読む。空を返してシンボリックリンク作成ループを何もしないようにする。
      getWorktreeSymlinkDirectories: () => [],
    } as unknown as Config;
  }

  async function enterWorktree(slug: string): Promise<void> {
    const enter = new EnterWorktreeTool(makeConfig());
    const result = await enter
      .build({ name: slug })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
  }

  const exit = (params: ExitParams, config = makeConfig()) =>
    new ExitWorktreeTool(config)
      .build(params)
      .execute(new AbortController().signal);

  /** Enters `slug` as 'old-session' and returns the worktree path. （'old-session' として `slug` の worktree に入り、そのパスを返す） */
  async function enterAsOldSession(slug: string): Promise<string> {
    sessionId = 'old-session';
    await enterWorktree(slug);
    return new GitWorktreeService(repoRoot).getUserWorktreePath(slug);
  }

  /** Writes a sidecar re-attaching `slug` to 'new-session'; returns its path. （`slug` を 'new-session' に再接続するサイドカーを書き、そのパスを返す） */
  // 【補足】old-session が作った worktree を、別の new-session が --resume 等で引き継いだ状況を再現する。
  async function reattach(slug: string, wtPath: string, svc: SessionService) {
    const originalHeadCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const sidecarPath = svc.getWorktreeSessionPath('new-session');
    await writeWorktreeSession(sidecarPath, {
      slug,
      worktreePath: wtPath,
      worktreeBranch: `worktree-${slug}`,
      originalCwd: repoRoot,
      originalBranch: 'main',
      originalHeadCommit,
    });
    return sidecarPath;
  }

  it('preserves the sidecar after keep so --resume can restore the worktree binding', async () => {
    // PR #4174 review #3259975245: `keep` used to clear the sidecar, which
    // broke --resume for kept worktrees; recovery relies on it persisting.
    //
    // 日本語
    // PR #4174 のレビュー指摘: 以前は keep でもサイドカーを消していたため、残した worktree に対する
    // --resume が壊れていた。復元処理はサイドカーが残っていることに依存している。
    await enterWorktree('keep-preserves-sidecar');
    const sessionPath = sessionService.getWorktreeSessionPath(sessionId);
    const before = await readWorktreeSession(sessionPath);
    expect(before).not.toBeNull();

    const result = await exit({
      name: 'keep-preserves-sidecar',
      action: 'keep',
    });
    expect(result.error).toBeUndefined();

    // Sidecar should remain untouched after keep — same slug, same path.
    // keep の後もサイドカーは変更されないはず（同じ slug、同じパス）。
    expect(await readWorktreeSession(sessionPath)).toEqual(before);
  });

  it('clears the sidecar after remove', async () => {
    await enterWorktree('remove-clears-sidecar');
    const sessionPath = sessionService.getWorktreeSessionPath(sessionId);
    expect(await readWorktreeSession(sessionPath)).not.toBeNull();

    // EnterWorktree's untracked .qwen-worktree-session marker makes the
    // worktree dirty; discard_changes bypasses that guard to reach clear.
    //
    // 日本語
    // enter_worktree が置く未追跡の .qwen-worktree-session マーカーのせいで worktree は「変更あり（dirty）」になる。
    // discard_changes でその安全確認を回避し、サイドカー削除の処理まで到達させる。
    const result = await exit(removeParams('remove-clears-sidecar'));
    expect(result.error).toBeUndefined();

    expect(await readWorktreeSession(sessionPath)).toBeNull();
  });

  // 【補足】worktree 内で別ブランチ fix に切り替えてから remove した場合:
  // 作成時のブランチ worktree-<slug> は削除し（残すと次回同名の enter_worktree が失敗する）、
  // チェックアウト中だった fix は残して「Kept branch fix」と報告する。
  it('reports the branch kept when the checkout switched away from it', async () => {
    await enterWorktree('switched-branch');
    const wtPath = new GitWorktreeService(repoRoot).getUserWorktreePath(
      'switched-branch',
    );
    execFileSync('git', ['checkout', '-q', '-b', 'fix'], { cwd: wtPath });

    const result = await exit(removeParams('switched-branch'));

    expect(result.error).toBeUndefined();
    // A named creation owns its slug ref even after the checkout moved
    // away: the ref is deleted (no leak blocking a later enter_worktree),
    // and the checkout's own branch is reported as kept.
    //
    // 日本語
    // 名前付きで作成した worktree は、チェックアウトが別ブランチに移った後も slug のブランチ参照を所有している。
    // その参照は削除され（残骸が後の enter_worktree を妨げない）、チェックアウト中のブランチは残したと報告される。
    const output = JSON.parse(String(result.llmContent)) as {
      message: string;
    };
    expect(output.message).toContain('deleted branch worktree-switched-branch');
    expect(output.message).toContain('Kept branch fix');
    expect(
      execFileSync('git', ['branch', '--list', 'worktree-switched-branch'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim(),
    ).toBe('');
    expect(
      execFileSync(
        'git',
        ['branch', '--list', 'fix', '--format=%(refname:short)'],
        {
          cwd: repoRoot,
          encoding: 'utf8',
        },
      ).trim(),
    ).toBe('fix');
  });

  it('reports the kept branch when exiting an in-place-branched worktree', async () => {
    // A detached session worktree branched in place never created the slug
    // ref: the removal deletes no branch and must name the one that
    // survives (the only handle to the work once the directory is gone).
    //
    // 日本語
    // detached HEAD で作ってからその場でブランチを切ったセッション worktree は、slug のブランチ参照を作っていない。
    // そのため削除時にはブランチを一切消さず、残ったブランチ名を報告しなければならない
    // （ディレクトリが消えた後、作業内容にたどり着く唯一の手がかりになるため）。
    const service = new GitWorktreeService(repoRoot);
    const base = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const created = await service.createUserWorktree('inplace-exit', 'main', {
      detached: true,
    });
    expect(created.success).toBe(true);
    const wtPath = created.worktree!.path;
    await service.createWorktreeBranch(wtPath, 'feat/x');
    await writeWorktreeSession(
      sessionService.getWorktreeSessionPath(sessionId),
      {
        slug: 'inplace-exit',
        worktreePath: wtPath,
        worktreeBranch: 'feat/x',
        originalCwd: repoRoot,
        workspaceCwd: repoRoot,
        originalBranch: 'main',
        originalHeadCommit: base,
      },
    );

    const result = await exit(removeParams('inplace-exit'));

    expect(result.error).toBeUndefined();
    const output = JSON.parse(String(result.llmContent)) as {
      message: string;
    };
    expect(output.message).toContain('kept branch feat/x');
    expect(output.message).not.toContain('deleted branch');
    expect(
      execFileSync(
        'git',
        ['branch', '--list', 'feat/x', '--format=%(refname:short)'],
        {
          cwd: repoRoot,
          encoding: 'utf8',
        },
      ).trim(),
    ).toBe('feat/x');
  });

  it('does not clear the sidecar when slug does not match', async () => {
    await enterWorktree('tracked-slug');
    const sessionPath = sessionService.getWorktreeSessionPath(sessionId);
    const before = await readWorktreeSession(sessionPath);
    expect(before!.slug).toBe('tracked-slug');

    // Provision a second worktree out-of-band so the sidecar is NOT
    // overwritten, then exit it: the sidecar must still name tracked-slug.
    //
    // 日本語
    // サイドカーを上書きしないよう、ツールを通さずに 2 つ目の worktree を直接作り、それから抜ける。
    // サイドカーは引き続き tracked-slug を指していなければならない。
    await new GitWorktreeService(repoRoot).createUserWorktree('other-slug');
    const result = await exit({ name: 'other-slug', action: 'keep' });
    expect(result.error).toBeUndefined();

    const after = await readWorktreeSession(sessionPath);
    expect(after).not.toBeNull();
    expect(after!.slug).toBe('tracked-slug');
  });

  it('is a no-op when no sidecar exists', async () => {
    // Provision a worktree directly via the service (no sidecar written).
    // サービス経由で直接 worktree を作る（サイドカーは書かれない）。
    await new GitWorktreeService(repoRoot).createUserWorktree('no-sidecar');

    const result = await exit({ name: 'no-sidecar', action: 'keep' });
    expect(result.error).toBeUndefined();
    // No throw is the assertion.
    // 例外が出ないこと自体が検証内容。
  });

  // 【補足】old-session が作り new-session に再接続された worktree は、old-session のプロセスが既に
  // 存在しない（pid 2147483647）なら、new-session から削除でき、サイドカーも消える。
  it('removes a re-attached worktree when the old marker owner is inactive', async () => {
    const wtPath = await enterAsOldSession('reattached-stale');
    const currentSessionService = new SessionService(wtPath);
    await writeOldSessionStatus(wtPath, 2147483647);
    const sidecarPath = await reattach(
      'reattached-stale',
      wtPath,
      currentSessionService,
    );

    const result = await exit(
      removeParams('reattached-stale'),
      exitConfig(wtPath, currentSessionService),
    );

    expect(result.error).toBeUndefined();
    await expect(fs.access(wtPath)).rejects.toBeDefined();
    expect(await readWorktreeSession(sidecarPath)).toBeNull();
  });

  // 【補足】サイドカーが無くても、worktree の内側（サブディレクトリ nested）から起動したセッションで、
  // 所有者が停止済みなら削除できる。確認ダイアログに出すコマンドが、cwd から組み立てた誤ったパス
  // （nested/.qwen/worktrees/...）ではなく、本物の worktree パスを指していることも確認する。
  it('removes a stale-owned worktree when launched from inside it without a sidecar', async () => {
    const wtPath = await enterAsOldSession('cwd-stale');
    const nestedCwd = path.join(wtPath, 'nested');
    await fs.mkdir(nestedCwd);
    await writeOldSessionStatus(wtPath, 2147483647);

    const invocation = new ExitWorktreeTool(
      exitConfig(nestedCwd, new SessionService(wtPath)),
    ).build(removeParams('cwd-stale'));
    const details = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    expect(details.type).toBe('exec');
    if (details.type === 'exec') {
      expect(details.command).toContain(`git worktree remove ${wtPath}`);
      expect(details.command).not.toContain(
        path.join(nestedCwd, '.qwen', 'worktrees', 'cwd-stale'),
      );
    }

    const result = await invocation.execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    await expect(fs.access(wtPath)).rejects.toBeDefined();
  });

  // 【補足】所有者 old-session が稼働中（pid = 自プロセス）なら、別セッションからの削除は拒否する。
  // 稼働中のセッションの作業ディレクトリを消すと、そちらの作業が壊れるため。
  it('refuses a re-attached remove when the marker owner runtime is active', async () => {
    const wtPath = await enterAsOldSession('reattached-active');
    await writeOldSessionStatus(wtPath, process.pid);
    const currentSessionService = new SessionService(wtPath);
    await reattach('reattached-active', wtPath, currentSessionService);

    const result = await exit(
      removeParams('reattached-active'),
      exitConfig(wtPath, currentSessionService),
    );

    expect(result.error?.message).toMatch(
      /different session.*owner=old-session/i,
    );
    await expect(fs.access(wtPath)).resolves.toBeUndefined();
  });

  // 【補足】実行状態の保存先（runtime dir）が相対パス '.qwen' で、所有者がリポジトリのサブディレクトリ
  // （packages/app）から起動していた場合でも、稼働中の所有者を見つけて削除を拒否できることを確認する。
  it('refuses a re-attached remove when the owner is active under a repo-subdir relative runtime dir', async () => {
    const wtPath = await enterAsOldSession('reattached-relative-active');
    const packageDir = path.join(repoRoot, 'packages', 'app');
    await fs.mkdir(packageDir, { recursive: true });
    Storage.setRuntimeBaseDir('.qwen', packageDir);
    await writeOldSessionStatus(packageDir, process.pid);

    Storage.setRuntimeBaseDir('.qwen', wtPath);
    const currentSessionService = new SessionService(wtPath);
    await reattach('reattached-relative-active', wtPath, currentSessionService);

    const result = await exit(
      removeParams('reattached-relative-active'),
      exitConfig(wtPath, currentSessionService),
    );

    expect(result.error?.message).toMatch(
      /different session.*owner=old-session/i,
    );
    await expect(fs.access(wtPath)).resolves.toBeUndefined();
  });
});
