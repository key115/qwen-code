/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ExitWorktreeTool } from './exit-worktree.js';
import { EnterWorktreeTool } from './enter-worktree.js';
import type { Config } from '../config/config.js';
import {
  GitWorktreeService,
  WORKTREE_SESSION_FILE,
  WorktreeSessionMarkerOwnerChangedError,
  worktreeBranchForSlug,
  writeWorktreeSessionMarker,
} from '../services/gitWorktreeService.js';
import {
  readWorktreeSession,
  writeWorktreeSession,
} from '../services/worktreeSessionService.js';
import { SessionService } from '../services/sessionService.js';
import { Storage } from '../config/storage.js';
import { writeRuntimeStatus } from '../utils/runtimeStatus.js';

// 【補足】このファイルの役割: exit_worktree ツール（exit-worktree.ts）の単体テスト兼統合テスト。
// exit_worktree は enter_worktree で入った git worktree から抜けるツールで、action=keep（残す）か
// action=remove（ディレクトリとブランチを削除）を選ぶ。削除は破壊的なので、次の安全装置を検証する:
//  - 引数検証（slug のパストラバーサル拒否、pr-<番号> 形式の許可、discard_changes の型）
//  - remove は確認種別を 'exec' にして AUTO_EDIT モードでも自動承認されないようにする
//  - セッションマーカー（.qwen-session ファイル）で所有セッションを確認し、他人の worktree は消さない
//  - マーカーが読み取り途中で変わる等、判断できない場合は「拒否」側に倒す（fail closed）
//  - 未マージのコミットがあれば削除を拒否する（基準は作成時のコミット worktreeBase）
//  - 置き換え（supersede）済みのサイドカーを所有の証拠として扱わない
//  - カスタム worktree.root 設定での解決と不正値の拒否
// 後半の describe は一時ディレクトリに本物の git リポジトリを作って実行する。

// 【補足】Parameters<F>[0] は関数型 F の第 1 引数の型を取り出すユーティリティ型。
type ExitParams = Parameters<ExitWorktreeTool['build']>[0];

function makeMockConfig(targetDir = process.cwd()): Config {
  // Default to cwd because `GitWorktreeService` constructs `simpleGit`
  // against the dir, which fails on a non-existent path. Tests that need a
  // real isolated repo create their own temp dir and pass it explicitly.
  //
  // 日本語
  // 既定値を cwd にしているのは、GitWorktreeService がそのディレクトリに対して simpleGit を生成し、
  // 存在しないパスだと失敗するため。隔離された本物のリポジトリが必要なテストは、
  // 自分で一時ディレクトリを作って明示的に渡す。
  return {
    getTargetDir: vi.fn(() => targetDir),
    getSessionId: vi.fn(() => 'mock-session-id'),
    // Phase D-2: EnterWorktreeTool (used here for setup) reads this setting
    // when creating a worktree; empty makes the symlink loop a no-op.
    // Phase D-2: 準備に使う EnterWorktreeTool は worktree 作成時にこの設定を読む。空にしてシンボリックリンク作成を何もしないようにする。
    getWorktreeSymlinkDirectories: vi.fn(() => []),
  } as unknown as Config;
}

const mockTool = () => new ExitWorktreeTool(makeMockConfig());

/** Initializes a git repo in `dir` with one commit on `main`. （`dir` に git リポジトリを作り、main ブランチに 1 コミットだけ作る） */
// 【補足】利用者の git 設定に左右されないよう、作者情報をローカル設定し、コミット署名（gpgsign）を無効化している。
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

const listBranches = (cwd: string) =>
  execFileSync('git', ['branch', '--list'], { cwd, encoding: 'utf8' });

const exitWith = (config: Config, params: ExitParams) =>
  new ExitWorktreeTool(config)
    .build(params)
    .execute(new AbortController().signal);

describe('ExitWorktreeTool', () => {
  // Real git invocations + user-global hooks can spike to 10-20s alongside
  // other integ tests; bump timeouts so CI / busy local runs aren't flaky.
  // (Phase C #4174.)
  //
  // 日本語
  // 本物の git 呼び出しとユーザーのグローバル git フックは、他の統合テストと並行すると 10〜20 秒に跳ね上がることがある。
  // CI や負荷の高いローカル実行で不安定（flaky）にならないよう、タイムアウトを延ばす（遅いホストでは 60 秒）。
  const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
  vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

  describe('metadata', () => {
    it('exposes the correct tool name', () => {
      const tool = mockTool();
      expect(tool.name).toBe('exit_worktree');
      expect(tool.displayName).toBe('ExitWorktree');
    });
  });

  describe('validateToolParams', () => {
    const validate = (params: ExitParams) =>
      mockTool().validateToolParams(params);

    it('requires a non-empty name', () => {
      expect(validate({ name: '', action: 'keep' })).toMatch(/non-empty/i);
    });

    it('requires action to be keep or remove', () => {
      expect(
        validate({ name: 'foo', action: 'destroy' as 'keep' | 'remove' }),
      ).toMatch(/keep.*remove/i);
      expect(validate({ name: 'foo', action: 'keep' })).toBeNull();
      expect(validate({ name: 'foo', action: 'remove' })).toBeNull();
    });

    it('rejects slugs that would resolve outside the worktrees dir', () => {
      expect(validate({ name: 'a/b', action: 'remove' })).not.toBeNull();
      expect(validate({ name: '../etc', action: 'remove' })).not.toBeNull();
    });

    it('accepts the reserved pr-<number> shape of a PR-backed worktree', () => {
      // `--worktree=#<N>` creates `pr-<N>` worktrees; exit_worktree never
      // CREATES slugs, so the reservation must not lock users out of
      // leaving or removing one of those worktrees.
      //
      // 日本語
      // `--worktree=#<N>`（PR 番号指定の起動オプション）は `pr-<N>` という worktree を作る。exit_worktree は
      // slug を新しく作ることは無いので、この予約名のせいで、その worktree から抜けたり削除できなくなってはいけない。
      expect(validate({ name: 'pr-42', action: 'keep' })).toBeNull();
      expect(validate({ name: 'pr-42', action: 'remove' })).toBeNull();
    });

    // 【補足】discard_changes に文字列 'yes' を渡すと拒否される。下の ts-expect-error 指定は
    // 「次の行は型エラーになるはず」と宣言する特殊コメントで、わざと誤った型を渡すために使っている。
    it('rejects discard_changes when it is not a boolean', () => {
      expect(
        validate({
          name: 'foo',
          action: 'remove',
          // @ts-expect-error: deliberately wrong type
          discard_changes: 'yes',
        }),
      ).toMatch(/boolean/i);
    });
  });

  // 【補足】remove は破壊的なのでユーザー確認（ask）、keep は確認なしで許可（allow）。
  describe('default permission', () => {
    it.each([
      ["returns 'ask' when action is 'remove'", 'remove', 'ask'],
      ["returns 'allow' when action is 'keep'", 'keep', 'allow'],
    ] as const)('%s', async (_title, action, permission) => {
      const inv = mockTool().build({ name: 'foo', action });
      expect(await inv.getDefaultPermission()).toBe(permission);
    });
  });

  describe('confirmation type — round-7 AUTO_EDIT bypass guard', () => {
    // Round-7 regression: 'ask' from `getDefaultPermission` was not enough,
    // because the base `getConfirmationDetails` returned `type: 'info'`,
    // which `permissionFlow.isAutoEditApproved(AUTO_EDIT, 'info')` silently
    // approves. The override must return `type: 'exec'` for action=remove.
    //
    // 日本語
    // 第 7 ラウンドでの回帰: getDefaultPermission が 'ask' を返すだけでは不十分だった。基底クラスの
    // getConfirmationDetails が `type: 'info'` を返しており、permissionFlow.isAutoEditApproved(AUTO_EDIT, 'info')
    // がそれを黙って自動承認してしまうため。action=remove ではオーバーライドで `type: 'exec'`
    // （コマンド実行扱い＝AUTO_EDIT でも確認が必要）を返さなければならない。
    const confirmationFor = (action: 'keep' | 'remove') =>
      mockTool()
        .build({ name: 'foo', action })
        .getConfirmationDetails(new AbortController().signal);

    it("returns type 'exec' for action=remove (NOT auto-approved by AUTO_EDIT)", async () => {
      const details = await confirmationFor('remove');
      expect(details.type).toBe('exec');
      // The command must be populated so the prompt shows what would run.
      // 確認プロンプトに実行内容が表示されるよう、command を埋めておく必要がある。
      if (details.type === 'exec') {
        expect(details.command).toContain('git worktree remove');
        expect(details.command).toContain('git branch -d worktree-foo');
      }
    });

    it("returns the base 'info' type for action=keep (non-destructive)", async () => {
      expect((await confirmationFor('keep')).type).toBe('info');
    });
  });

  describe('getDescription', () => {
    it('mentions remove vs keep', () => {
      const tool = mockTool();
      const remove = tool.build({ name: 'foo', action: 'remove' });
      expect(remove.getDescription()).toMatch(/remove/i);
      const keep = tool.build({ name: 'foo', action: 'keep' });
      expect(keep.getDescription()).toMatch(/keep/i);
    });
  });

  // ── execute() integration: real git repo, real worktree ──────
  // A temp git repo exercises the session-ownership guard, the keep path
  // and the missing-marker fallback against the real implementation.
  //
  // 日本語
  // ── execute() の統合テスト: 本物の git リポジトリと worktree を使う ──
  // 一時 git リポジトリを使い、セッション所有権のガード、keep の経路、マーカーが無い場合の
  // フォールバックを本物の実装に対して検証する。
  describe('execute() — session ownership & lifecycle', () => {
    let repoRoot: string;

    beforeEach(async () => {
      repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-exit-wt-'));
      await initRepo(repoRoot);
    });

    afterEach(async () => {
      await fs.rm(repoRoot, { recursive: true, force: true });
    });

    async function provisionWorktree(slug: string): Promise<string> {
      // Create the worktree via EnterWorktreeTool, the path users hit.
      // ユーザーが実際に通る経路である EnterWorktreeTool で worktree を作る（'session-creator' がマーカーに記録される）。
      const enterCfg = {
        getTargetDir: () => repoRoot,
        getSessionId: () => 'session-creator',
        getWorktreeSymlinkDirectories: () => [],
      } as unknown as Config;
      const result = await new EnterWorktreeTool(enterCfg)
        .build({ name: slug })
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      return new GitWorktreeService(repoRoot).getUserWorktreePath(slug);
    }

    /** Runs exit_worktree from the repo root as `sessionId`. （リポジトリルートから `sessionId` として exit_worktree を実行する） */
    const exitAs = (sessionId: string, params: ExitParams) =>
      exitWith(
        {
          getTargetDir: () => repoRoot,
          getSessionId: () => sessionId,
        } as unknown as Config,
        params,
      );

    it('refuses remove when the marker names a different session', async () => {
      const wtPath = await provisionWorktree('owned-by-creator');
      // Verify the marker landed.
      // マーカーが書かれていることを確認する。
      const marker = await fs.readFile(
        path.join(wtPath, WORKTREE_SESSION_FILE),
        'utf8',
      );
      expect(marker.trim()).toBe('session-creator');

      const result = await exitAs('session-stranger', {
        name: 'owned-by-creator',
        action: 'remove',
      });
      expect(result.error?.message).toMatch(
        /different session.*owner=session-creator/i,
      );
      // Worktree must still be on disk.
      // worktree はディスク上に残っていなければならない。
      await expect(fs.access(wtPath)).resolves.toBeUndefined();
    });

    it('refuses remove when the marker sits at nlink 2 in the publish window', async () => {
      // Publish residue: the marker publisher links the staged sibling onto
      // the marker path and only then unlinks the sibling, so a crash leaves
      // `.qwen-session` at nlink 2 with the owner intact. The lenient marker
      // read must still resolve the owner — a null would read as "no marker"
      // and let a stranger delete the live worktree and its branch.
      //
      // 日本語
      // 書き込み途中の残骸: マーカーの書き込み処理は、一時ファイル（sibling）をマーカーパスにハードリンクしてから
      // 一時ファイルを unlink する。その間にクラッシュすると、所有者は正しいまま `.qwen-session` の
      // リンク数（nlink）が 2 で残る。寛容な読み取りでも所有者を解決できなければならない。
      // null を返すと「マーカー無し」と解釈され、他人が稼働中の worktree とブランチを削除できてしまう。
      const wtPath = await provisionWorktree('publish-residue');
      const markerPath = path.join(wtPath, WORKTREE_SESSION_FILE);
      await fs.link(
        markerPath,
        path.join(wtPath, `${WORKTREE_SESSION_FILE}.deadbeef.tmp`),
      );

      const otherCfg = {
        getTargetDir: () => repoRoot,
        getSessionId: () => 'session-stranger',
      } as unknown as Config;
      const result = await new ExitWorktreeTool(otherCfg)
        .build({ name: 'publish-residue', action: 'remove' })
        .execute(new AbortController().signal);

      expect(result.error?.message).toMatch(
        /different session.*owner=session-creator/i,
      );
      await expect(fs.access(wtPath)).resolves.toBeUndefined();
      const branches = execFileSync('git', ['branch', '--list'], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      expect(branches).toContain(worktreeBranchForSlug('publish-residue'));
    });

    it('refuses remove when the marker changes identity mid-read', async () => {
      // A concurrent ownership transfer publishes through atomicWriteFile
      // (sibling temp + rename), so the marker path gets a new inode while
      // the guard holds it open. Reading that as "no marker" would disable
      // the session-ownership guard exactly when it matters — fail closed.
      //
      // 日本語
      // 並行して所有権の移譲が起きると、atomicWriteFile（一時ファイル + rename）で書き込まれるため、
      // ガードがファイルを開いている間にマーカーパスの inode が変わる。これを「マーカー無し」と読むと、
      // まさに必要なときにセッション所有権のガードが無効になってしまう。判断できなければ拒否する（fail closed）。
      // 【補足】FileHandle.prototype.stat を spyOn し、返す inode 番号を毎回すり替えて「読み取り中に別ファイルに
      // 置き換わった」状況を作っている。prototype を得るため一度だけ実ファイルを open している。
      const wtPath = await provisionWorktree('inconclusive-marker');
      const markerPath = path.join(wtPath, WORKTREE_SESSION_FILE);

      const probe = await fs.open(markerPath, 'r');
      const prototype = Object.getPrototypeOf(probe) as typeof probe;
      await probe.close();
      const originalStat = prototype.stat;
      const statSpy = vi
        .spyOn(prototype, 'stat')
        .mockImplementation(async function (this: typeof probe) {
          const stats = await originalStat.call(this);
          return Object.assign(stats, { ino: stats.ino === 1 ? 2 : 1 });
        });
      try {
        const otherCfg = {
          getTargetDir: () => repoRoot,
          getSessionId: () => 'session-stranger',
        } as unknown as Config;
        const result = await new ExitWorktreeTool(otherCfg)
          .build({ name: 'inconclusive-marker', action: 'remove' })
          .execute(new AbortController().signal);
        expect(result.error?.message).toMatch(
          /could not be read conclusively/i,
        );
      } finally {
        statSpy.mockRestore();
      }
      // The worktree and its branch must survive the refused removal.
      // 削除が拒否されたので、worktree とブランチは残っていなければならない。
      await expect(fs.access(wtPath)).resolves.toBeUndefined();
      const branches = execFileSync('git', ['branch', '--list'], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      expect(branches).toContain(worktreeBranchForSlug('inconclusive-marker'));
    });

    it('keep returns success and leaves the worktree + branch intact', async () => {
      const wtPath = await provisionWorktree('keepme');
      const result = await exitAs('session-creator', {
        name: 'keepme',
        action: 'keep',
      });
      expect(result.error).toBeUndefined();
      await expect(fs.access(wtPath)).resolves.toBeUndefined();
      expect(listBranches(repoRoot)).toContain(worktreeBranchForSlug('keepme'));
    });

    it('allows removal when the worktree predates the session-marker guard', async () => {
      // Upgrade path: a worktree created without the marker (deliberately no
      // writeWorktreeSessionMarker). The tool should warn-log and proceed.
      // 旧バージョンからの移行経路: マーカー無しで作られた worktree（意図的に writeWorktreeSessionMarker を呼ばない）。
      // ツールは警告ログを出したうえで削除を進めるべき。
      const svc = new GitWorktreeService(repoRoot);
      const created = await svc.createUserWorktree('legacy');
      expect(created.success).toBe(true);
      const wtPath = svc.getUserWorktreePath('legacy');
      await expect(
        fs.access(path.join(wtPath, WORKTREE_SESSION_FILE)),
      ).rejects.toBeDefined();

      const result = await exitAs('session-stranger', {
        name: 'legacy',
        action: 'remove',
      });
      expect(result.error).toBeUndefined();
      await expect(fs.access(wtPath)).rejects.toBeDefined();
    });

    it('returns an error result when the worktree directory is missing', async () => {
      const result = await exitAs('session-creator', {
        name: 'nonexistent',
        action: 'remove',
      });
      expect(result.error?.message).toMatch(/not found/i);
    });

    // 【補足】worktree 内で他のどのブランチにも含まれないコミットを作った場合、discard_changes: true でも
    // 削除を拒否する。discard_changes は未コミット変更の破棄であり、コミット済みの作業を失わせてはいけないため。
    it('refuses removal when the worktree branch has unmerged commits', async () => {
      const wtPath = await provisionWorktree('committed');
      // Commit inside the worktree so it has work no other ref points at.
      // 他のどの参照も指していない作業を作るため、worktree 内でコミットする。
      await fs.writeFile(path.join(wtPath, 'new.txt'), 'work\n');
      execFileSync('git', ['add', '.'], { cwd: wtPath });
      execFileSync('git', ['commit', '-q', '-m', 'work', '--no-verify'], {
        cwd: wtPath,
      });
      const result = await exitAs('session-creator', {
        name: 'committed',
        action: 'remove',
        discard_changes: true,
      });
      expect(result.error?.message).toMatch(/unmerged|no other branch/i);
      // Both worktree and branch must still be present.
      // worktree とブランチの両方が残っていなければならない。
      await expect(fs.access(wtPath)).resolves.toBeUndefined();
    });

    it('removes a worktree switched to a user branch whose commits survive (R8-2)', async () => {
      // A named creation owns the slug ref; the agent then switches to a
      // user branch and commits there. Removal deletes the directory and
      // the slug ref (still at base, merged) — never feat/x — so it must
      // not refuse on feat/x's unmerged commits.
      //
      // 日本語
      // 名前付きで作った worktree は slug のブランチ参照を所有する。その後エージェントがユーザーのブランチ feat/x に
      // 切り替えてコミットした。削除で消えるのはディレクトリと slug の参照（作成時のまま＝マージ済み）だけで、
      // feat/x は決して消さない。したがって feat/x の未マージコミットを理由に拒否してはいけない
      // （コミットは feat/x に残るので失われない）。
      const service = new GitWorktreeService(repoRoot);
      const base = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim();
      const created = await service.createUserWorktree('switched', 'main');
      expect(created.success).toBe(true);
      const wtPath = created.worktree!.path;
      await writeWorktreeSessionMarker(wtPath, 'session-creator');
      await writeWorktreeSession(
        new SessionService(repoRoot).getWorktreeSessionPath('session-creator'),
        {
          slug: 'switched',
          worktreePath: wtPath,
          worktreeBranch: worktreeBranchForSlug('switched'),
          originalCwd: repoRoot,
          originalBranch: 'main',
          originalHeadCommit: base,
          worktreeBase: base,
        },
      );
      execFileSync('git', ['switch', '-c', 'feat/x'], { cwd: wtPath });
      await fs.writeFile(path.join(wtPath, 'new.txt'), 'work\n');
      execFileSync('git', ['add', '.'], { cwd: wtPath });
      execFileSync('git', ['commit', '-q', '-m', 'work', '--no-verify'], {
        cwd: wtPath,
      });
      const result = await exitWith(
        {
          getTargetDir: () => repoRoot,
          getSessionId: () => 'session-creator',
          getSessionService: () => new SessionService(repoRoot),
        } as unknown as Config,
        { name: 'switched', action: 'remove', discard_changes: true },
      );
      expect(result.error).toBeUndefined();
      await expect(fs.access(wtPath)).rejects.toBeDefined();
      const branches = listBranches(repoRoot);
      expect(branches).toContain('feat/x');
      expect(branches).not.toContain(worktreeBranchForSlug('switched'));
    });

    it('judges unmerged commits against worktreeBase, not originalHeadCommit (R5-4)', async () => {
      // The branch-route shape: a detached worktree created at a sibling
      // checkout's HEAD records originalHeadCommit = repo top HEAD. With
      // no commits of its own it is clean at its CREATION base; judging
      // against originalHeadCommit would read the sibling's commit as
      // unmerged work and refuse removal of a clean worktree forever.
      //
      // 日本語
      // ブランチ経由で作る形: 別の worktree（sibling）の HEAD から detached で作った worktree は、
      // originalHeadCommit としてリポジトリ本体の HEAD を記録する。自分のコミットが無ければ、作成時の基点
      // （worktreeBase）から見てクリーンである。originalHeadCommit を基準に判定すると sibling のコミットを
      // 未マージの作業とみなしてしまい、クリーンな worktree を永遠に削除できなくなる。
      const service = new GitWorktreeService(repoRoot);
      const rootHead = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim();
      const sibling = await service.createUserWorktree('sibling', 'main', {
        detached: true,
      });
      expect(sibling.success).toBe(true);
      const siblingPath = sibling.worktree!.path;
      await fs.writeFile(path.join(siblingPath, 'ahead.txt'), 'ahead\n');
      execFileSync('git', ['add', 'ahead.txt'], { cwd: siblingPath });
      execFileSync('git', ['commit', '-qm', 'sibling work', '--no-verify'], {
        cwd: siblingPath,
      });
      const siblingHead = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: siblingPath,
        encoding: 'utf8',
      }).trim();
      expect(siblingHead).not.toBe(rootHead);
      const created = await service.createUserWorktree('task', siblingHead, {
        detached: true,
      });
      expect(created.success).toBe(true);
      const wtPath = created.worktree!.path;
      await writeWorktreeSessionMarker(wtPath, 'session-creator');
      await writeWorktreeSession(
        new SessionService(repoRoot).getWorktreeSessionPath('session-creator'),
        {
          slug: 'task',
          worktreePath: wtPath,
          worktreeBranch: '',
          originalCwd: repoRoot,
          originalBranch: 'main',
          originalHeadCommit: rootHead,
          worktreeBase: siblingHead,
        },
      );

      const result = await exitWith(
        {
          getTargetDir: () => repoRoot,
          getSessionId: () => 'session-creator',
          getSessionService: () => new SessionService(repoRoot),
        } as unknown as Config,
        { name: 'task', action: 'remove' },
      );

      expect(result.error).toBeUndefined();
      await expect(fs.access(wtPath)).rejects.toBeDefined();
    });

    // 【補足】既にマーカーがある worktree に別の所有者を書こうとすると WorktreeSessionMarkerOwnerChangedError になり、
    // 同じ所有者の再書き込みは許される（所有者が勝手に書き換わらないこと）。
    it('keeps the marker owner stable across legacy writer calls', async () => {
      const wtPath = await provisionWorktree('roundtrip');
      await expect(
        writeWorktreeSessionMarker(wtPath, 'foreign-owner'),
      ).rejects.toBeInstanceOf(WorktreeSessionMarkerOwnerChangedError);
      await writeWorktreeSessionMarker(wtPath, 'session-creator');
      const re = await fs.readFile(
        path.join(wtPath, WORKTREE_SESSION_FILE),
        'utf8',
      );
      expect(re.trim()).toBe('session-creator');
    });
  });

  // ── execute() integration: superseded sidecar after a worktree reset ──
  // The reset transfer retains the superseded session's sidecar (same
  // slug, same worktreePath) and only adds `supersededBy`, so the
  // stale-marker hatch must not read that sidecar as proof the current
  // session owns the checkout.
  //
  // 日本語
  // ── execute() の統合テスト: worktree のリセット後に置き換えられた（superseded）サイドカー ──
  // リセットによる所有権移譲では、置き換えられた古いセッションのサイドカー（slug も worktreePath も同じ）は残され、
  // `supersededBy` だけが追加される。そのため「マーカーが古い（所有者停止済み）なら削除を許す」逃げ道で、
  // そのサイドカーを「現在のセッションがこのチェックアウトを所有している証拠」として扱ってはいけない。
  describe('execute() — superseded sidecar', () => {
    let repoRoot: string;

    beforeEach(async () => {
      const raw = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-exit-sup-'));
      repoRoot = await fs.realpath(raw);
      await initRepo(repoRoot);
      Storage.setRuntimeBaseDir(path.join(repoRoot, '.runtime'));
    });

    afterEach(async () => {
      Storage.setRuntimeBaseDir(null);
      await fs.rm(repoRoot, { recursive: true, force: true });
    });

    /**
     * A committed transfer: the marker names the replacement, the
     * replacement's runtime is dead (so `ownerActive` is false and the
     * stale-marker hatch is reachable), and the superseded session's
     * sidecar still names the slug and path.
     *
     * 日本語
     * 移譲が完了した状態を作る: マーカーは置き換え先（session-new）を指し、置き換え先の実行状態は停止済み
     * （pid 2147483647 は存在しないプロセス。よって ownerActive が false になり、古いマーカーの逃げ道に到達できる）、
     * 置き換えられた session-old のサイドカーは依然として slug とパスを指している。
     * supersededBy を渡すと、サイドカーに「session-new に置き換えられた」というリンクを付ける。
     */
    async function provisionTransferredWorktree(
      slug: string,
      supersededBy?: string,
    ): Promise<{ worktreePath: string; sidecarPath: string }> {
      const service = new GitWorktreeService(repoRoot);
      expect((await service.createUserWorktree(slug)).success).toBe(true);
      const worktreePath = service.getUserWorktreePath(slug);
      await writeWorktreeSessionMarker(worktreePath, 'session-new');
      await writeRuntimeStatus(
        new Storage(worktreePath).getRuntimeStatusPath('session-new'),
        {
          sessionId: 'session-new',
          workDir: worktreePath,
          pid: 2147483647,
        },
      );
      const sessionService = new SessionService(worktreePath);
      const sidecarPath = sessionService.getWorktreeSessionPath('session-old');
      const originalHeadCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim();
      await writeWorktreeSession(sidecarPath, {
        slug,
        worktreePath,
        worktreeBranch: worktreeBranchForSlug(slug),
        originalCwd: repoRoot,
        originalBranch: 'main',
        originalHeadCommit,
        ...(supersededBy === undefined ? {} : { supersededBy }),
      });
      return { worktreePath, sidecarPath };
    }

    /** Removes `name` as the superseded 'session-old' from its checkout. （置き換えられた 'session-old' として、そのチェックアウト内から `name` を削除する） */
    const removeAsSuperseded = (worktreePath: string, name: string) =>
      exitWith(
        {
          getTargetDir: () => worktreePath,
          getSessionId: () => 'session-old',
          getSessionService: () => new SessionService(worktreePath),
        } as unknown as Config,
        { name, action: 'remove', discard_changes: true },
      );

    it('refuses remove when the current sidecar is superseded by the marker owner', async () => {
      const { worktreePath, sidecarPath } = await provisionTransferredWorktree(
        'transferred',
        'session-new',
      );

      const result = await removeAsSuperseded(worktreePath, 'transferred');

      expect(result.error?.message ?? 'removal was allowed to proceed').toMatch(
        /different session.*owner=session-new/i,
      );
      // The replacement's checkout, branch, marker and the redirect link the
      // restore route depends on must all survive.
      // 置き換え先のチェックアウト、ブランチ、マーカー、そして復元処理が頼るリダイレクトリンク（supersededBy）がすべて残っていなければならない。
      await expect(fs.access(worktreePath)).resolves.toBeUndefined();
      expect(listBranches(repoRoot)).toContain(
        worktreeBranchForSlug('transferred'),
      );
      await expect(
        fs.readFile(path.join(worktreePath, WORKTREE_SESSION_FILE), 'utf8'),
      ).resolves.toBe('session-new');
      expect(await readWorktreeSession(sidecarPath)).toMatchObject({
        supersededBy: 'session-new',
      });
    });

    it('still recovers a stale marker when the sidecar carries no supersede link', async () => {
      // Fix constraint: the new term is a conjunction on
      // `currentSessionOwnsPath`, not a replacement of the `ownerActive`
      // check — legitimate stale-marker recovery must keep firing.
      //
      // 日本語
      // 修正時の制約: 追加した条件は currentSessionOwnsPath に AND で加えたもので、ownerActive の判定を
      // 置き換えたものではない。supersede リンクが無い正当なケースでは、古いマーカーからの復旧（削除許可）が引き続き働く必要がある。
      const { worktreePath, sidecarPath } =
        await provisionTransferredWorktree('stale-owned');

      const result = await removeAsSuperseded(worktreePath, 'stale-owned');

      expect(result.error).toBeUndefined();
      await expect(fs.access(worktreePath)).rejects.toBeDefined();
      expect(await readWorktreeSession(sidecarPath)).toBeNull();
    });
  });

  // 【補足】worktree.root 設定（worktree を置くディレクトリ）をカスタムした場合の解決とガード。
  describe('custom worktree.root resolution and guards (R2-6)', () => {
    let baseDir: string;

    beforeEach(async () => {
      baseDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'exit-wt-custom-')),
      );
    });

    afterEach(async () => {
      await fs.rm(baseDir, { recursive: true, force: true });
    });

    function makeCustomConfig(
      targetDir: string,
      worktreeRoot?: string,
    ): Config {
      return {
        getTargetDir: vi.fn(() => targetDir),
        getSessionId: vi.fn(() => 'session-r2-6'),
        getWorktreeSymlinkDirectories: vi.fn(() => []),
        getWorktreeRoot: vi.fn(() => worktreeRoot),
      } as unknown as Config;
    }

    // 【補足】サイドカーが無くても、worktree 内のサブディレクトリ（sub）を cwd として起動していれば、
    // カスタムルート配下の worktree を見つけて keep できる。
    it('resolves custom worktree.root from cwd without a sidecar on keep', async () => {
      const repoDir = path.join(baseDir, 'repo');
      await fs.mkdir(repoDir, { recursive: true });
      await initRepo(repoDir);
      const svc = new GitWorktreeService(repoDir, {
        worktreeRoot: 'worktrees',
      });
      const created = await svc.createUserWorktree('feat-cwd', 'main');
      expect(created.success).toBe(true);

      const nested = path.join(created.worktree!.path, 'sub');
      await fs.mkdir(nested, { recursive: true });

      const result = await new ExitWorktreeTool(
        makeCustomConfig(nested, 'worktrees'),
      )
        .build({ name: 'feat-cwd', action: 'keep' })
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(String(result.llmContent)).toContain(created.worktree!.path);
    });

    it('does not misidentify a standalone repo at <parent>/worktrees/<name> whose .git is a directory', async () => {
      // Parent also holds a `.git` directory so only the linked-worktree
      // `.git` file check separates a standalone repo from a managed worktree.
      //
      // 日本語
      // 親ディレクトリにも `.git` ディレクトリを置くので、独立したリポジトリと管理下の worktree を区別できるのは
      // 「linked worktree の `.git` はディレクトリではなくファイル」というチェックだけになる。
      // パスが <parent>/worktrees/<name> の形でも、独立リポジトリを worktree と誤認して操作してはいけない。
      await fs.mkdir(path.join(baseDir, '.git'), { recursive: true });
      const standalone = path.join(baseDir, 'worktrees', 'my-app');
      await fs.mkdir(standalone, { recursive: true });
      await initRepo(standalone);

      const result = await new ExitWorktreeTool(
        makeCustomConfig(standalone, 'worktrees'),
      )
        .build({ name: 'my-app', action: 'keep' })
        .execute(new AbortController().signal);
      expect(result.error?.message).toMatch(/not found/i);
    });

    it('rejects an invalid worktree.root setting cleanly', async () => {
      const repoDir = path.join(baseDir, 'repo');
      await fs.mkdir(repoDir, { recursive: true });
      await initRepo(repoDir);

      const result = await new ExitWorktreeTool(
        makeCustomConfig(repoDir, '../escape'),
      )
        .build({ name: 'any-slug', action: 'keep' })
        .execute(new AbortController().signal);
      expect(result.error?.message).toContain('Invalid worktree.root setting');
    });
  });
});
