/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  resolveContainedCwd,
  resolveContainedCwdOrFail,
  resolveSessionManagedGitCwd,
  resolveSessionManagedGitCwdForRoute,
  resolveRegisteredWorkspaceRuntimeByPathSelector,
  resolveTrustedRuntime,
  resolveWorkspaceEntryBySelector,
  resolveWorkspaceEntryFromParam,
  resolveWorkspaceRuntimeFromParam,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
} from './workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from './workspace-runtime-storage.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】このファイルの役割: workspace-route-runtime.ts（serve デーモンの HTTP ルートが、リクエスト中の
// ワークスペース指定や `?cwd=` を「どのランタイム・どのディレクトリで処理するか」に解決するヘルパー群）の単体テスト。
// - resolveContainedCwd / resolveContainedCwdOrFail: `?cwd=` をワークスペース内に閉じ込める（読み取り用は寛容、変更用は厳格）。
// - resolveSessionManagedGitCwd(ForRoute): git 系ルート（routes/workspace-git*.ts 等）で、セッション管理の
//   git worktree を所有セッションにだけ許可する。実際に一時ディレクトリへ git リポジトリを作って検証する。
// - resolveWorkspaceEntryBySelector / resolveWorkspaceRuntimeFromParam / resolveTrustedRuntime /
//   resolveWorkspaceRuntimeWithLiveCompatibilityFromParam: `/workspaces/:workspace/...` の :workspace を
//   ワークスペースレジストリ（workspace-registry.ts）のエントリ・ランタイムに解決し、未知/利用不可/未信頼を区別して応答する。
// 主な利用元は serve/routes/*.ts の各ワークスペースルートと serve/server.ts。

// 【補足】`?cwd=` クエリだけを持つ最小限の express Request を作る（cwd 未指定なら query は空）。
function fakeReq(cwd?: unknown): Request {
  return { query: cwd !== undefined ? { cwd } : {} } as Request;
}

// 【補足】読み取り系ルート向けの寛容版。不正・境界外・存在しない `?cwd=` はすべて「ワークスペースルートに
// フォールバック」する仕様を検証する。各テストの前に実ディレクトリ（ワークスペースと外部ディレクトリ）を一時作成し、後で削除する。
describe('resolveContainedCwd', () => {
  let workspace: string;
  let outside: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('returns workspaceCwd when cwd is absent', () => {
    expect(resolveContainedCwd(fakeReq(), workspace)).toBe(workspace);
  });

  it('returns workspaceCwd when cwd is an empty string', () => {
    expect(resolveContainedCwd(fakeReq(''), workspace)).toBe(workspace);
  });

  it('returns workspaceCwd when cwd is not a string (array)', () => {
    expect(resolveContainedCwd(fakeReq(['a', 'b']), workspace)).toBe(workspace);
  });

  it('returns the resolved path for a valid subdirectory', () => {
    const sub = path.join(workspace, 'sub');
    fs.mkdirSync(sub);
    expect(resolveContainedCwd(fakeReq(sub), workspace)).toBe(
      fs.realpathSync(sub),
    );
  });

  // 【補足】"..build" のように ".." で始まる名前のディレクトリは親ディレクトリ参照ではない。
  // 相対パスが ".." で始まるかを文字列で雑に判定すると誤って「境界外」と扱ってしまうため、その回帰を防ぐ。
  it('returns the resolved path for a contained directory starting with dotdot', () => {
    const sub = path.join(workspace, '..build');
    fs.mkdirSync(sub);
    expect(resolveContainedCwd(fakeReq(sub), workspace)).toBe(
      fs.realpathSync(sub),
    );
  });

  it('accepts the workspace root itself', () => {
    expect(resolveContainedCwd(fakeReq(workspace), workspace)).toBe(
      fs.realpathSync(workspace),
    );
  });

  it('returns workspaceCwd for a path outside the workspace', () => {
    expect(resolveContainedCwd(fakeReq(outside), workspace)).toBe(workspace);
  });

  // 【補足】ワークスペース内に置いた「外部を指すシンボリックリンク」は、realpath で解決すると境界外になるので拒否される。
  it('returns workspaceCwd for a symlink escaping the workspace', () => {
    const link = path.join(workspace, 'link');
    fs.symlinkSync(outside, link);
    expect(resolveContainedCwd(fakeReq(link), workspace)).toBe(workspace);
  });

  it('returns workspaceCwd when the path does not exist', () => {
    const missing = path.join(workspace, 'missing');
    expect(resolveContainedCwd(fakeReq(missing), workspace)).toBe(workspace);
  });
});

// 【補足】変更系ルート向けの厳格版。`?cwd=` が「本当に無い」ときだけルートを返し、指定されたが不正
// （配列・空文字・オブジェクト・境界外・シンボリックリンク脱出・存在しない）なら null（fail closed＝安全側に失敗）を返す。
// 変更操作が意図しないディレクトリ（登録ルート）で黙って実行されるのを防ぐための仕様。
describe('resolveContainedCwdOrFail', () => {
  let workspace: string;
  let outside: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('returns workspaceCwd when cwd is genuinely absent', () => {
    expect(resolveContainedCwdOrFail(fakeReq(), workspace)).toBe(workspace);
  });

  it('fails closed when cwd is an array (a duplicated ?cwd= param)', () => {
    expect(
      resolveContainedCwdOrFail(fakeReq(['/a', '/b']), workspace),
    ).toBeNull();
  });

  it('fails closed when cwd is an empty string', () => {
    expect(resolveContainedCwdOrFail(fakeReq(''), workspace)).toBeNull();
  });

  it('fails closed when cwd is an object', () => {
    expect(resolveContainedCwdOrFail(fakeReq({}), workspace)).toBeNull();
  });

  it('returns the resolved path for a valid contained cwd', () => {
    const sub = path.join(workspace, 'sub');
    fs.mkdirSync(sub);
    expect(resolveContainedCwdOrFail(fakeReq(sub), workspace)).toBe(
      fs.realpathSync(sub),
    );
  });

  it('returns the resolved path for a contained cwd starting with dotdot', () => {
    const sub = path.join(workspace, '..build');
    fs.mkdirSync(sub);
    expect(resolveContainedCwdOrFail(fakeReq(sub), workspace)).toBe(
      fs.realpathSync(sub),
    );
  });

  it('fails closed for a cwd that escapes the workspace', () => {
    expect(resolveContainedCwdOrFail(fakeReq(outside), workspace)).toBeNull();
  });

  it('fails closed for a symlink escaping the workspace', () => {
    const link = path.join(workspace, 'link');
    fs.symlinkSync(outside, link);
    expect(resolveContainedCwdOrFail(fakeReq(link), workspace)).toBeNull();
  });

  it('fails closed when the path does not exist', () => {
    const missing = path.join(workspace, 'missing');
    expect(resolveContainedCwdOrFail(fakeReq(missing), workspace)).toBeNull();
  });
});

// 【補足】git 系ルートの `?cwd=` 検証（resolveSessionManagedGitCwd）を、本物の git コマンドで作った一時リポジトリで検証する。
// 重点は「セッション管理用 worktree（<repo>/.qwen/worktrees/<slug>）は、それを所有する実行中セッションにだけ許可する」点。
// 所有の確認には 3 つの証拠を突き合わせる:
//   - worktree 内のマーカーファイル `.qwen-session`（中身がセッション ID）
//   - ランタイムの SessionService が管理するサイドカー JSON（worktreePath 等を記録）
//   - ブリッジの getSessionExecutionSnapshot（そのセッションが実行中で、このワークスペース・worktree に属するか）
// beforeEach では git init・ユーザー設定・GPG 署名無効化・空の hooksPath 指定（利用者の git フックの影響を排除）を行い、
// 1 コミット作っておく。
describe('resolveSessionManagedGitCwd', () => {
  let repo: string;
  let runtimeBase: string;
  const sessionId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-git-cwd-'));
    runtimeBase = fs.mkdtempSync(
      path.join(os.tmpdir(), 'managed-git-runtime-'),
    );
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    execFileSync(
      'git',
      ['config', 'core.hooksPath', path.join(runtimeBase, 'empty-hooks')],
      { cwd: repo },
    );
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: repo });
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(runtimeBase, { recursive: true, force: true });
  });

  // 【補足】所有判定の総合テスト。1 つの worktree を作り、条件を 1 つずつ崩して null（拒否）になることを順に確認する:
  // 1. 正規の所有セッション（?sessionId 付き）と、sessionId なしのレガシー要求（マーカーから ID を読む）は許可。
  // 2. 不正な sessionId（空・形式違い・配列・別 ID）は拒否。
  // 3. セッションが実行中でない／スナップショットのワークスペースが違う場合は拒否。
  // 4. worktree 内のサブディレクトリは許可。
  // 5. 環境変数 GIT_DIR / GIT_WORK_TREE で別リポジトリ（おとり）を指しても判定が影響されない。
  // 6. マーカーが大きすぎる・サイドカー JSON が壊れている（ルート版では 400 invalid_cwd）・マーカーの ID 不一致・
  //    マーカー削除・シンボリックリンクのマーカー・.git ファイルを別 worktree のものにすり替え、はいずれも拒否。
  it('authorizes only the live session that owns the managed worktree', async () => {
    const worktree = path.join(repo, '.qwen', 'worktrees', 'branch-a');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-branch-a', worktree, 'HEAD'],
      { cwd: repo },
    );
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir: runtimeBase,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionExecutionSnapshot: () => ({
          workspaceCwd: repo,
          effectiveCwd: worktree,
          worktree: {
            slug: 'branch-a',
            path: worktree,
            branch: 'worktree-branch-a',
          },
        }),
      },
    } as unknown as WorkspaceRuntime;
    // 【補足】本番と同じ SessionService からサイドカーの保存パスを求め、所有情報を JSON で書き込む。
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        slug: 'branch-a',
        worktreePath: worktree,
        worktreeBranch: 'worktree-branch-a',
        originalCwd: repo,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim(),
      }),
    );

    const owned = {
      query: { cwd: worktree, sessionId },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(owned, runtime)).toBe(
      fs.realpathSync(worktree),
    );
    const legacy = fakeReq(worktree);
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBe(
      fs.realpathSync(worktree),
    );

    // 【補足】vi.spyOn で既存メソッドを監視・一時差し替えする。mockImplementationOnce / mockReturnValueOnce は
    // 次の 1 回の呼び出しだけ挙動を変える（「セッションが生きていない」「別ワークスペースのセッション」を再現）。
    const getSnapshot = vi.spyOn(runtime.bridge, 'getSessionExecutionSnapshot');
    for (const invalidSessionId of [
      '',
      'not-a-session',
      [sessionId, sessionId],
      '22222222-2222-4222-8222-222222222222',
    ]) {
      expect(
        await resolveSessionManagedGitCwd(
          {
            query: { cwd: worktree, sessionId: invalidSessionId },
          } as unknown as Request,
          runtime,
        ),
      ).toBeNull();
    }
    getSnapshot.mockImplementationOnce(() => {
      throw new Error('Session not live');
    });
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    const snapshot = runtime.bridge.getSessionExecutionSnapshot(sessionId);
    getSnapshot.mockReturnValueOnce({
      ...snapshot,
      workspaceCwd: runtimeBase,
    });
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();

    const nested = path.join(worktree, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    const nestedOwned = {
      query: { cwd: nested, sessionId },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(nestedOwned, runtime)).toBe(
      fs.realpathSync(nested),
    );
    expect(await resolveSessionManagedGitCwd(fakeReq(nested), runtime)).toBe(
      fs.realpathSync(nested),
    );

    // 【補足】GIT_DIR / GIT_WORK_TREE はデーモンの親環境から git に引き継がれうる。判定用の git 実行が
    // これらに影響されて別リポジトリを見てしまわないこと（gitEnv() で除去されること）を、おとりリポジトリで確認する。
    // finally で環境変数を元に戻すのは、他のテストへ影響を残さないため。
    const decoy = fs.mkdtempSync(path.join(os.tmpdir(), 'git-env-decoy-'));
    execFileSync('git', ['init', '-q'], { cwd: decoy });
    const previousGitDir = process.env['GIT_DIR'];
    const previousGitWorkTree = process.env['GIT_WORK_TREE'];
    process.env['GIT_DIR'] = path.join(decoy, '.git');
    process.env['GIT_WORK_TREE'] = decoy;
    try {
      expect(await resolveSessionManagedGitCwd(owned, runtime)).toBe(
        fs.realpathSync(worktree),
      );
      expect(
        await resolveSessionManagedGitCwd(
          { query: { cwd: worktree } } as unknown as Request,
          runtime,
        ),
      ).toBe(fs.realpathSync(worktree));
    } finally {
      if (previousGitDir === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = previousGitDir;
      if (previousGitWorkTree === undefined) {
        delete process.env['GIT_WORK_TREE'];
      } else {
        process.env['GIT_WORK_TREE'] = previousGitWorkTree;
      }
      fs.rmSync(decoy, { recursive: true, force: true });
    }

    // 【補足】ここから所有の証拠を 1 つずつ壊していく。まずマーカーがサイズ上限を超える場合。
    fs.writeFileSync(path.join(worktree, '.qwen-session'), 'x'.repeat(257));
    expect(await resolveSessionManagedGitCwd(owned, runtime)).toBeNull();
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);

    // 【補足】サイドカー JSON が壊れている場合。ルート版（…ForRoute）では、デーモン障害扱い（sendBridgeError）ではなく
    // クライアント入力の問題として 400 invalid_cwd を返すことも確認する。
    const validSidecar = fs.readFileSync(sidecarPath, 'utf8');
    fs.writeFileSync(sidecarPath, '{ malformed');
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    const response = makeResponse();
    const sendBridgeError = vi.fn();
    expect(
      await resolveSessionManagedGitCwdForRoute(
        owned,
        response,
        runtime,
        'GET /workspaces/:workspace/git',
        sendBridgeError,
      ),
    ).toBeUndefined();
    expect(sendBridgeError).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'invalid_cwd' }),
    );
    fs.writeFileSync(sidecarPath, validSidecar);

    fs.writeFileSync(path.join(worktree, '.qwen-session'), 'another-session');
    expect(await resolveSessionManagedGitCwd(owned, runtime)).toBeNull();
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    fs.rmSync(path.join(worktree, '.qwen-session'));
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    fs.writeFileSync(
      path.join(worktree, '.qwen-session'),
      '22222222-2222-4222-8222-222222222222',
    );
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();

    // 【補足】マーカーがシンボリックリンクの場合（中身が正しくても）拒否する。リンク先の差し替えによる偽装を防ぐ。
    // Windows ではシンボリックリンク作成に権限が要るため対象外。
    if (process.platform !== 'win32') {
      const target = path.join(worktree, 'marker-target');
      fs.writeFileSync(target, sessionId);
      fs.rmSync(path.join(worktree, '.qwen-session'));
      fs.symlinkSync(target, path.join(worktree, '.qwen-session'));
      expect(await resolveSessionManagedGitCwd(owned, runtime)).toBeNull();
      expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    }

    fs.rmSync(path.join(worktree, '.qwen-session'));
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    // 【補足】最後に、worktree の `.git` ファイル（gitdir: へのポインタ）を別 worktree のものにすり替える。
    // .git/worktrees/<name>/gitdir の逆参照と一致しなくなるので拒否される。
    const otherWorktree = path.join(repo, '.qwen', 'worktrees', 'branch-other');
    execFileSync(
      'git',
      [
        'worktree',
        'add',
        '-q',
        '-b',
        'worktree-branch-other',
        otherWorktree,
        'HEAD',
      ],
      { cwd: repo },
    );
    fs.writeFileSync(
      path.join(worktree, '.git'),
      fs.readFileSync(path.join(otherWorktree, '.git'), 'utf8'),
    );
    expect(await resolveSessionManagedGitCwd(owned, runtime)).toBeNull();
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
  });

  // 【補足】ワークスペースがリポジトリのサブディレクトリ（packages/app）で、サイドカーの originalCwd もそこを指す場合でも、
  // リポジトリ直下の管理 worktree を所有セッションとして許可できることを確認する（モノレポの一部をワークスペースにする構成）。
  it('accepts an existing sidecar whose original cwd is a repo subdirectory', async () => {
    const workspace = path.join(repo, 'packages', 'app');
    fs.mkdirSync(workspace, { recursive: true });
    const worktree = path.join(repo, '.qwen', 'worktrees', 'branch-b');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-branch-b', worktree, 'HEAD'],
      { cwd: repo },
    );
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: workspace,
      sessionRuntimeBaseDir: runtimeBase,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionExecutionSnapshot: () => ({
          workspaceCwd: workspace,
          effectiveCwd: worktree,
          worktree: {
            slug: 'branch-b',
            path: worktree,
            branch: 'worktree-branch-b',
          },
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        slug: 'branch-b',
        worktreePath: worktree,
        worktreeBranch: 'worktree-branch-b',
        originalCwd: workspace,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim(),
      }),
    );

    const request = {
      query: { cwd: worktree, sessionId },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(request, runtime)).toBe(
      fs.realpathSync(worktree),
    );
  });

  // 【補足】2 つのエッジケースを同時に検証する:
  // 1. サイドカー公開途中でのクラッシュ残骸（ハードリンク数 nlink=2 のサイドカー）も正当なものとして受け入れる。
  // 2. read() が要求より少ないバイト数しか返さない「短い読み取り（short read）」でも、EOF まで読み切って正しく解析する。
  //    FileHandle のプロトタイプの read をスパイで差し替え、1 回 16 バイトまでしか返さないようにして再現する。
  it('accepts a publish-window sidecar and reads it to EOF under short reads', async () => {
    const worktree = path.join(repo, '.qwen', 'worktrees', 'branch-residue');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      [
        'worktree',
        'add',
        '-q',
        '-b',
        'worktree-branch-residue',
        worktree,
        'HEAD',
      ],
      { cwd: repo },
    );
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir: runtimeBase,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionExecutionSnapshot: () => ({
          workspaceCwd: repo,
          effectiveCwd: worktree,
          worktree: {
            slug: 'branch-residue',
            path: worktree,
            branch: 'worktree-branch-residue',
          },
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    // Publish-window residue: createWorktreeSession links the staged
    // sibling onto the sidecar path and only then unlinks the sibling, so
    // a crash leaves a complete, fsync'd sidecar at nlink 2.
    //
    // 日本語
    // 公開途中の残骸: createWorktreeSession は準備した兄弟ファイルをサイドカーのパスにハードリンクし、
    // その後で兄弟ファイルを unlink する。そのため途中でクラッシュすると、完全かつ fsync 済みのサイドカーが nlink 2 で残る。
    const stagedPath = `${sidecarPath}.deadbeef.tmp`;
    fs.writeFileSync(
      stagedPath,
      JSON.stringify({
        slug: 'branch-residue',
        worktreePath: worktree,
        worktreeBranch: 'worktree-branch-residue',
        originalCwd: repo,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim(),
      }),
    );
    fs.linkSync(stagedPath, sidecarPath);

    // POSIX permits short reads on regular files (FUSE/NFS); the resolver
    // must read to EOF rather than mistake a truncated document for the
    // whole sidecar.
    //
    // 日本語
    // POSIX では通常ファイルでも短い読み取り（short read）が起こりうる（FUSE や NFS など）。リゾルバーは
    // 途中で切れた内容をサイドカー全体と誤認せず、EOF まで読み切らなければならない。
    const probe = await fsPromises.open(sidecarPath, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    const originalRead = prototype.read;
    await probe.close();
    const shortRead = function (
      this: typeof probe,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      return originalRead.call(this, {
        buffer,
        offset,
        length: Math.min(length, 16),
        position,
      });
    };
    const readSpy = vi
      .spyOn(prototype, 'read')
      .mockImplementation(shortRead as typeof prototype.read);
    try {
      const request = {
        query: { cwd: worktree, sessionId },
      } as unknown as Request;
      expect(await resolveSessionManagedGitCwd(request, runtime)).toBe(
        fs.realpathSync(worktree),
      );
      expect(readSpy.mock.calls.length).toBeGreaterThan(1);
    } finally {
      readSpy.mockRestore();
    }
  });

  // 【補足】管理 worktree ルートの下に `git init` した独立リポジトリ（linked worktree ではない）は、
  // マーカーやサイドカーが揃っていても同じリポジトリ（common-dir 一致）ではないため拒否されることを確認する。
  it('rejects a standalone repository under the managed worktree root', async () => {
    const worktree = path.join(repo, '.qwen', 'worktrees', 'standalone');
    fs.mkdirSync(worktree, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: worktree });
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir: runtimeBase,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionExecutionSnapshot: () => ({
          workspaceCwd: repo,
          effectiveCwd: worktree,
          worktree: {
            slug: 'standalone',
            path: worktree,
            branch: 'worktree-standalone',
          },
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        slug: 'standalone',
        worktreePath: worktree,
        worktreeBranch: 'worktree-standalone',
        originalCwd: repo,
        originalBranch: 'main',
        originalHeadCommit: '0'.repeat(40),
      }),
    );

    const request = {
      query: { cwd: worktree, sessionId },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(request, runtime)).toBeNull();
  });

  // 【補足】PATH を空にして git が見つからない（ENOENT）状況を作り、ルート版がこれをクライアントの入力エラー（400）ではなく
  // デーモン側のインフラ障害として sendBridgeError に渡すことを確認する。finally で PATH を戻す。
  it('reports a missing git executable as an infrastructure error', async () => {
    const subdirectory = path.join(repo, 'packages', 'app');
    fs.mkdirSync(subdirectory, { recursive: true });
    const runtime = {
      workspaceCwd: repo,
    } as unknown as WorkspaceRuntime;
    const originalPath = process.env['PATH'];
    process.env['PATH'] = '';
    try {
      const response = makeResponse();
      const sendBridgeError = vi.fn();
      expect(
        await resolveSessionManagedGitCwdForRoute(
          fakeReq(subdirectory),
          response,
          runtime,
          'GET /workspaces/:workspace/git',
          sendBridgeError,
        ),
      ).toBeUndefined();
      expect(sendBridgeError).toHaveBeenCalledWith(
        response,
        expect.objectContaining({ code: 'ENOENT' }),
        { route: 'GET /workspaces/:workspace/git' },
      );
      expect(response.status).not.toHaveBeenCalled();
    } finally {
      process.env['PATH'] = originalPath;
    }
  });

  // 【補足】権限 000 のディレクトリを cwd に指定した場合、git の起動失敗はクライアント指定パスの問題なので
  // 500 ではなく 400 にすることを確認する。it.skipIf は条件が真ならテストをスキップする（root 実行や Windows など
  // パーミッションビットが効かない環境では検証できないため）。
  it.skipIf(!arePermissionBitsEnforced())(
    'reports an unsearchable client cwd as invalid_cwd, not a daemon error',
    async () => {
      // realpath needs +x only on the parents, so the path resolves and the
      // failure surfaces one step later: git cannot spawn with a mode-000
      // cwd. That is a property of the client-supplied path, not of the
      // daemon's git installation, so it must answer 400, never 500.
      //
      // 日本語
      // realpath に必要なのは親ディレクトリの実行（+x）権限だけなのでパスは解決でき、失敗はその次の段階で表に出る:
      // モード 000 の cwd では git を起動できない。これはクライアントが指定したパスの性質であって、デーモンの
      // git インストールの問題ではないため、400 を返さなければならず、500 を返してはならない。
      const locked = path.join(repo, 'locked');
      fs.mkdirSync(locked, { mode: 0o000 });
      const runtime = { workspaceCwd: repo } as unknown as WorkspaceRuntime;
      try {
        expect(
          await resolveSessionManagedGitCwd(fakeReq(locked), runtime),
        ).toBeNull();

        const response = makeResponse();
        const sendBridgeError = vi.fn();
        expect(
          await resolveSessionManagedGitCwdForRoute(
            fakeReq(locked),
            response,
            runtime,
            'GET /workspaces/:workspace/git',
            sendBridgeError,
          ),
        ).toBeUndefined();
        expect(response.status).toHaveBeenCalledWith(400);
        expect(sendBridgeError).not.toHaveBeenCalled();
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    },
  );

  // 【補足】cwd 解決の途中でランタイムがドレイン（停止・削除処理）に入った場合、generationGuard.assertOpen の例外を
  // sendBridgeError に渡してエラー応答にし、古いランタイムの cwd で処理を続けないことを確認する。
  it('rejects a runtime that drains during cwd resolution', async () => {
    const error = new Error('runtime draining');
    const response = makeResponse();
    const sendBridgeError = vi.fn();
    const runtime = {
      workspaceCwd: repo,
      generationGuard: {
        assertOpen: () => {
          throw error;
        },
      },
    } as unknown as WorkspaceRuntime;

    expect(
      await resolveSessionManagedGitCwdForRoute(
        fakeReq(repo),
        response,
        runtime,
        'GET /workspaces/:workspace/git',
        sendBridgeError,
      ),
    ).toBeUndefined();
    expect(sendBridgeError).toHaveBeenCalledWith(response, error, {
      route: 'GET /workspaces/:workspace/git',
    });
  });

  // 【補足】git の判定処理が非同期（execFile の Promise 版）で、イベントループをブロックしないことを確認する。
  // 50ms 眠ってから本物の git を呼ぶラッパースクリプトを PATH の先頭に置き、その間も 5ms 間隔の setInterval が
  // 進んでいる（ticks > 3）ことを見る。execFileSync のような同期実行だと ticks が増えず、他のリクエストも止まってしまう。
  it.skipIf(process.platform === 'win32')(
    'keeps the event loop responsive during slow git probes',
    async () => {
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      const bin = path.join(runtimeBase, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!/bin/sh\nsleep 0.05\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      const oldPath = process.env['PATH'];
      let ticks = 0;
      const timer = setInterval(() => ticks++, 5);
      try {
        process.env['PATH'] = `${bin}:${oldPath ?? ''}`;
        expect(
          await resolveSessionManagedGitCwd(fakeReq(repo), {
            workspaceCwd: repo,
          } as unknown as WorkspaceRuntime),
        ).toBe(fs.realpathSync(repo));
      } finally {
        clearInterval(timer);
        process.env['PATH'] = oldPath;
      }
      expect(ticks).toBeGreaterThan(3);
    },
  );

  // 【補足】ワークスペース自体が git 管理外の場合: 通常のサブディレクトリは許可するが、内部に入れ子になった
  // 別リポジトリの linked worktree は拒否することを確認する（セッション所有を確認できない worktree での git 操作を防ぐ）。
  it('allows a contained cwd when the workspace is deterministically non-git', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-'));
    const subdirectory = path.join(workspace, 'packages', 'app');
    const nestedRepo = path.join(workspace, 'inner');
    const worktree = path.join(nestedRepo, '.qwen', 'worktrees', 'task');
    fs.mkdirSync(subdirectory, { recursive: true });
    fs.mkdirSync(nestedRepo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: nestedRepo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
      cwd: nestedRepo,
    });
    execFileSync(
      'git',
      ['config', 'core.hooksPath', path.join(runtimeBase, 'empty-hooks')],
      { cwd: nestedRepo },
    );
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: nestedRepo,
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: nestedRepo });
    fs.writeFileSync(path.join(nestedRepo, 'base.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: nestedRepo });
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: nestedRepo });
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-task', worktree, 'HEAD'],
      { cwd: nestedRepo },
    );
    try {
      expect(
        await resolveSessionManagedGitCwd(fakeReq(subdirectory), {
          workspaceCwd: workspace,
        } as unknown as WorkspaceRuntime),
      ).toBe(fs.realpathSync(subdirectory));
      expect(
        await resolveSessionManagedGitCwd(fakeReq(worktree), {
          workspaceCwd: workspace,
        } as unknown as WorkspaceRuntime),
      ).toBeNull();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  // 【補足】git 管理下のワークスペース内に入れ子になった別リポジトリの linked worktree も拒否されることを確認する。
  it('rejects a nested repository worktree inside a git workspace', async () => {
    const workspace = path.join(repo, 'packages', 'app');
    const nestedRepo = path.join(workspace, 'inner');
    const worktree = path.join(nestedRepo, '.qwen', 'worktrees', 'task');
    fs.mkdirSync(nestedRepo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: nestedRepo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
      cwd: nestedRepo,
    });
    execFileSync(
      'git',
      ['config', 'core.hooksPath', path.join(runtimeBase, 'empty-hooks')],
      { cwd: nestedRepo },
    );
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: nestedRepo,
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: nestedRepo });
    fs.writeFileSync(path.join(nestedRepo, 'base.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: nestedRepo });
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: nestedRepo });
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-task', worktree, 'HEAD'],
      { cwd: nestedRepo },
    );

    expect(
      await resolveSessionManagedGitCwd(fakeReq(worktree), {
        workspaceCwd: workspace,
      } as unknown as WorkspaceRuntime),
    ).toBeNull();
  });

  // 【補足】入れ子リポジトリの .git 本体をワークスペース外に置いた（--separate-git-dir）場合でも、その linked worktree が
  // 拒否されることを、git 管理外／管理下の両ワークスペースで確認する。`as const` は配列要素を文字列リテラル型
  // （'non-git' | 'git'）として扱わせる指定で、kind の型が string に広がらないようにしている。
  it.each(['non-git', 'git'] as const)(
    'rejects an external-gitdir worktree nested in a %s workspace',
    async (kind) => {
      const workspace =
        kind === 'git'
          ? repo
          : fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-workspace-'));
      const nestedRepo = path.join(workspace, 'inner');
      const metadata = path.join(runtimeBase, `metadata-${kind}`);
      const worktree = path.join(nestedRepo, '.qwen', 'worktrees', 'task');
      fs.mkdirSync(nestedRepo, { recursive: true });
      try {
        execFileSync(
          'git',
          ['init', '-q', '-b', 'main', `--separate-git-dir=${metadata}`],
          { cwd: nestedRepo },
        );
        execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
          cwd: nestedRepo,
        });
        execFileSync(
          'git',
          ['config', 'core.hooksPath', path.join(runtimeBase, 'empty-hooks')],
          { cwd: nestedRepo },
        );
        fs.writeFileSync(path.join(nestedRepo, 'base.txt'), 'base\n');
        execFileSync('git', ['add', '.'], { cwd: nestedRepo });
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-q',
            '-m',
            'base',
          ],
          { cwd: nestedRepo },
        );
        fs.mkdirSync(path.dirname(worktree), { recursive: true });
        execFileSync(
          'git',
          ['worktree', 'add', '-q', '-b', 'worktree-task', worktree, 'HEAD'],
          { cwd: nestedRepo },
        );

        expect(
          await resolveSessionManagedGitCwd(fakeReq(worktree), {
            workspaceCwd: workspace,
          } as unknown as WorkspaceRuntime),
        ).toBeNull();
      } finally {
        if (kind === 'non-git') {
          fs.rmSync(workspace, { recursive: true, force: true });
        }
      }
    },
  );

  // 【補足】linked worktree そのものがワークスペースとして登録されている場合は、cwd 省略・ルート指定・サブディレクトリ指定の
  // いずれも許可されることを確認する（ワークスペースと同じ git-dir を持つので「別の worktree」ではない）。
  it('accepts a linked worktree that is itself the registered workspace', async () => {
    const worktree = path.join(repo, '.qwen', 'worktrees', 'registered');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-registered', worktree, 'HEAD'],
      { cwd: repo },
    );
    const runtime = { workspaceCwd: worktree } as unknown as WorkspaceRuntime;

    expect(await resolveSessionManagedGitCwd(fakeReq(), runtime)).toBe(
      worktree,
    );
    expect(await resolveSessionManagedGitCwd(fakeReq(worktree), runtime)).toBe(
      fs.realpathSync(worktree),
    );

    // A contained subdirectory is the same checkout as the workspace even
    // though it also reports as a linked worktree.
    // 内部のサブディレクトリも linked worktree として報告されるが、ワークスペースと同じチェックアウトである。
    const subdirectory = path.join(worktree, 'src');
    fs.mkdirSync(subdirectory);
    expect(
      await resolveSessionManagedGitCwd(fakeReq(subdirectory), runtime),
    ).toBe(fs.realpathSync(subdirectory));
  });

  // 【補足】"..." や "..cache" のように ".." で始まる名前のディレクトリ配下も、境界外と誤判定されず許可されることを確認する。
  it.each(['...', '..cache'])(
    'accepts a contained cwd under a %s directory',
    async (segment) => {
      const nested = path.join(repo, segment, 'sub');
      fs.mkdirSync(nested, { recursive: true });

      expect(
        await resolveSessionManagedGitCwd(fakeReq(nested), {
          workspaceCwd: repo,
        } as unknown as WorkspaceRuntime),
      ).toBe(fs.realpathSync(nested));
    },
  );
});

// 【補足】ここから下はワークスペース選択（:workspace パラメータ）系のテスト用ヘルパー。
// makeRuntime: レジストリ登録に必要な最小限のフィールドだけを持つプライマリランタイムのスタブ。
// 各テストではスプレッド構文（{ ...makeRuntime(), workspaceId: ... }）で一部だけ上書きしたコピーを作る。
function makeRuntime(): WorkspaceRuntime {
  return {
    workspaceId: 'ws-primary',
    workspaceCwd: '/work/primary',
    primary: true,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: {},
    workspaceService: {},
    routeFileSystemFactory: {},
    clientMcpSenderRegistry: {},
  } as unknown as WorkspaceRuntime;
}

// 【補足】express の Response のモック。status()/json() が自分自身を返すようにして、
// 実装側の `res.status(400).json({...})` というメソッドチェーンがそのまま動くようにしている。
function makeResponse(): Response {
  const response = {
    set: vi.fn(),
    status: vi.fn(),
    json: vi.fn(),
  };
  response.status.mockReturnValue(response);
  response.json.mockReturnValue(response);
  return response as unknown as Response;
}

// 【補足】セレクター（ワークスペース ID または絶対パス）からレジストリのエントリを引く処理の照合規則を検証する。
describe('resolveWorkspaceEntryBySelector', () => {
  // 【補足】'.' や 'sub/..' のような相対パスは、デーモンの cwd を基準に解決するとたまたま登録ワークスペースと
  // 一致してしまうが、それでも受け付けない（絶対パスか ID のみ）。ID 指定なら引けることも確認する。
  it('rejects relative selectors even when cwd is a registered workspace', () => {
    const runtime = { ...makeRuntime(), workspaceCwd: process.cwd() };
    const registry = createWorkspaceRegistry([runtime]);
    for (const selector of ['.', 'sub/..', '']) {
      expect(
        resolveWorkspaceEntryBySelector(registry, selector),
      ).toBeUndefined();
    }
    expect(resolveWorkspaceEntryBySelector(registry, runtime.workspaceId)).toBe(
      registry.primaryEntry,
    );
  });

  // 【補足】照合順の検証: ID がたまたまパス形式（'/work/secondary'）で、別ワークスペースの cwd と同じ文字列でも、
  // ID の完全一致が cwd 一致より優先される。
  it('resolves a workspace id before another workspace with the same cwd selector', () => {
    const primary = { ...makeRuntime(), workspaceId: '/work/secondary' };
    const secondary = {
      ...makeRuntime(),
      workspaceId: 'ws-secondary',
      workspaceCwd: '/work/secondary',
      primary: false,
    };
    const registry = createWorkspaceRegistry([primary, secondary]);

    expect(resolveWorkspaceEntryBySelector(registry, '/work/secondary')).toBe(
      registry.primaryEntry,
    );
  });

  // 【補足】シンボリックリンク（Windows ではジャンクション）経由の別名や、末尾に "/." を付けたパスも、
  // 実パスに正規化して登録済みエントリに一致させることを確認する。
  it('resolves canonical and symlink aliases to the registered entry', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selector-'));
    try {
      const workspace = path.join(directory, 'workspace');
      const alias = path.join(directory, 'alias');
      fs.mkdirSync(workspace);
      fs.symlinkSync(workspace, alias, 'junction');
      const registry = createSingleWorkspaceRegistry({
        ...makeRuntime(),
        workspaceCwd: fs.realpathSync(workspace),
      });

      expect(resolveWorkspaceEntryBySelector(registry, alias)).toBe(
        registry.primaryEntry,
      );
      expect(resolveWorkspaceEntryBySelector(registry, `${workspace}/.`)).toBe(
        registry.primaryEntry,
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  // 【補足】Windows 形式のパス（ドライブレター、UNC パス）は、実在しなくても字句的な正規化
  // （大文字小文字の無視・区切り文字の統一）で照合できることを確認する。テストを動かす OS に依存しない。
  it.each([
    ['C:\\Work\\Repo', 'c:/work/repo'],
    ['\\\\server\\share\\Repo', '\\\\SERVER\\share\\repo'],
  ])(
    'matches portable path %s without requiring it to exist',
    (cwd, selector) => {
      const registry = createSingleWorkspaceRegistry({
        ...makeRuntime(),
        workspaceCwd: cwd,
      });

      expect(resolveWorkspaceEntryBySelector(registry, selector)).toBe(
        registry.primaryEntry,
      );
    },
  );

  // 【補足】ドレイン中（削除処理中）のエントリはまだ引ける（＝「未知」ではなく「一時的に利用不可」と応答できる）が、
  // commitDrain → completeDrain で削除が完了したら ID でもパスでも引けなくなることを確認する。
  it('retains registered unavailable entries and excludes removed entries', () => {
    const secondary = {
      ...makeRuntime(),
      workspaceId: 'ws-secondary',
      workspaceCwd: '/work/secondary',
      primary: false,
    };
    const registry = createWorkspaceRegistry([makeRuntime(), secondary]);
    const entry = registry.getEntryByWorkspaceId(secondary.workspaceId);
    registry.beginDrain(secondary);

    expect(
      resolveWorkspaceEntryBySelector(registry, secondary.workspaceId),
    ).toBe(entry);
    expect(entry?.state).toBe('draining');
    registry.commitDrain(secondary);
    registry.completeDrain(secondary);

    expect(
      resolveWorkspaceEntryBySelector(registry, secondary.workspaceId),
    ).toBeUndefined();
    expect(
      resolveWorkspaceEntryBySelector(registry, secondary.workspaceCwd),
    ).toBeUndefined();
  });

  // 【補足】内部ランタイム（provenance='live-conversation'、会話用）・未登録 ID・登録ワークスペースの配下パスは、
  // いずれも通常のセレクター解決では見つからないことを確認する（内部ランタイムを一般ルートに露出させない）。
  it('excludes internal, unknown, and nested workspace selectors', () => {
    const registry = createWorkspaceRegistry([
      makeRuntime(),
      {
        ...makeRuntime(),
        workspaceId: 'ws-live',
        workspaceCwd: '/work/conversations',
        primary: false,
        provenance: 'live-conversation',
      },
    ]);

    for (const selector of [
      'ws-live',
      '/work/conversations',
      'missing',
      '/work/primary/nested',
    ]) {
      expect(
        resolveWorkspaceEntryBySelector(registry, selector),
      ).toBeUndefined();
    }
  });

  // 【補足】未登録の絶対パスを指定した場合、resolveWorkspaceEntryFromParam が従来どおりの 400 workspace_mismatch
  // （登録ワークスペース数 workspaceCount 付き）を返すことを確認する（既存クライアントが依存する応答形式の維持）。
  it('preserves the route response for an unknown absolute selector', () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    const response = makeResponse();

    expect(
      resolveWorkspaceEntryFromParam(
        registry,
        { params: { workspace: '/work/missing' } } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      error:
        'Workspace mismatch: the requested workspace is not registered with this daemon.',
      code: 'workspace_mismatch',
      workspaceCount: 1,
    });
  });
});

// 【補足】:workspace パラメータから「active なランタイム」を解決するルート用関数の応答の出し分けを検証する。
describe('resolveWorkspaceRuntimeFromParam', () => {
  // 【補足】内部ランタイムを ID でもパスでも指定した場合、通常の未登録と同じ 400 として扱い、
  // 応答 JSON に内部ランタイムの cwd や ID を一切含めない（存在自体を漏らさない）ことを確認する。
  it.each(['ws-live', '/work/conversations'])(
    'treats internal selector %s as an ordinary workspace mismatch',
    (selector) => {
      const primary = makeRuntime();
      const internal = {
        ...makeRuntime(),
        workspaceId: 'ws-live',
        workspaceCwd: '/work/conversations',
        primary: false,
        provenance: 'live-conversation' as const,
        removable: false,
      };
      const registry = createWorkspaceRegistry([primary, internal]);
      const response = makeResponse();
      const json = vi.mocked(response.json);

      expect(
        resolveWorkspaceRuntimeFromParam(
          registry,
          { params: { workspace: selector } } as unknown as Request,
          response,
        ),
      ).toBeNull();
      expect(
        resolveRegisteredWorkspaceRuntimeByPathSelector(
          registry,
          internal.workspaceCwd,
        ),
      ).toBeUndefined();
      expect(response.status).toHaveBeenCalledWith(400);
      expect(JSON.stringify(json.mock.calls)).not.toContain(
        internal.workspaceCwd,
      );
      expect(JSON.stringify(json.mock.calls)).not.toContain(
        internal.workspaceId,
      );
    },
  );

  // 【補足】登録済みだが置き換え中（beginReplacement: 設定変更などでランタイムを作り直している途中）の場合は、
  // 「未知」ではなく Retry-After: 1 付きの 503 workspace_runtime_unavailable を返し、クライアントに再試行を促すことを確認する。
  it('returns retryable unavailable for a registered transitioning workspace', () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    registry.beginReplacement(registry.primaryEntry, 'policy-2');
    const response = makeResponse();

    expect(
      resolveWorkspaceRuntimeFromParam(
        registry,
        { params: { workspace: 'ws-primary' } } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.set).toHaveBeenCalledWith('Retry-After', '1');
    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.json).toHaveBeenCalledWith({
      error: 'Workspace runtime is not active.',
      code: 'workspace_runtime_unavailable',
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
    });
  });

  // 【補足】未登録（ID でも絶対パスでもない 'missing'）は 503 ではなく 400 workspace_mismatch になり、
  // 「一時的に利用不可」と「存在しない」をクライアントが区別できることを確認する。
  it('keeps unknown workspaces distinct from unavailable registrations', () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    const response = makeResponse();

    expect(
      resolveWorkspaceRuntimeFromParam(
        registry,
        { params: { workspace: 'missing' } } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      error: '`:workspace` must decode to a workspace id or absolute path',
      code: 'workspace_mismatch',
    });
  });
});

// 【補足】信頼済みワークスペースのみを許可する版。信頼済みならランタイムを返し、未信頼なら 403 untrusted_workspace。
// 未信頼フォルダ（ユーザーが信頼を承認していないディレクトリ）で設定やツールを実行させないための関門。
describe('resolveTrustedRuntime', () => {
  it('returns an active trusted runtime', () => {
    const runtime = makeRuntime();
    const registry = createSingleWorkspaceRegistry(runtime);

    expect(
      resolveTrustedRuntime(
        registry,
        {
          params: { workspace: runtime.workspaceId },
        } as unknown as Request,
        makeResponse(),
      ),
    ).toBe(runtime);
  });

  it('rejects an active untrusted runtime', () => {
    const runtime = { ...makeRuntime(), trusted: false };
    const registry = createSingleWorkspaceRegistry(runtime);
    const response = makeResponse();

    expect(
      resolveTrustedRuntime(
        registry,
        {
          params: { workspace: runtime.workspaceId },
        } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(403);
    expect(response.json).toHaveBeenCalledWith({
      error: 'Workspace is not trusted.',
      code: 'untrusted_workspace',
    });
  });
});

// 【補足】内部ランタイム（会話用 live-conversation）にもアクセスできる特別な入口の検証。
// routes/goals.ts や routes/scheduled-tasks.ts などの一部ルートだけがこの関数を使う。
// setup() はプライマリと内部ランタイムの 2 つを登録したレジストリを作る。
describe('resolveWorkspaceRuntimeWithLiveCompatibilityFromParam', () => {
  function setup() {
    const primary = makeRuntime();
    const internal = {
      ...makeRuntime(),
      workspaceId: 'ws-live',
      workspaceCwd: '/work/conversations',
      primary: false,
      provenance: 'live-conversation' as const,
      removable: false,
    };
    return {
      internal,
      registry: createWorkspaceRegistry([primary, internal]),
    };
  }

  // 【補足】内部ランタイムの ID または cwd の完全一致なら、この専用関数経由でのみ解決できることを確認する。
  it.each(['ws-live', '/work/conversations'])(
    'allows the exact internal selector %s only through the explicit seam',
    (selector) => {
      const { internal, registry } = setup();

      expect(
        resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
          registry,
          { params: { workspace: selector } } as unknown as Request,
          makeResponse(),
        ),
      ).toBe(internal);
    },
  );

  // 【補足】内部ランタイムには正規化による別名（'/work/conversations/.'）での一致を許さず 400 にする（完全一致のみ）。
  it('does not allow a path alias for the internal runtime', () => {
    const { registry } = setup();
    const response = makeResponse();

    expect(
      resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
        registry,
        {
          params: { workspace: '/work/conversations/.' },
        } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(400);
  });

  // 【補足】内部ランタイムがドレイン中など非 active の場合、内部のパスや ID を含まない汎用の
  // 503 conversation_runtime_unavailable（retryable: true）を返すことを確認する。
  it('returns a sanitized unavailable response for inactive internal state', () => {
    const { internal, registry } = setup();
    registry.beginDrain(internal);
    const response = makeResponse();

    expect(
      resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
        registry,
        { params: { workspace: internal.workspaceId } } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.json).toHaveBeenCalledWith({
      error: 'The Conversations runtime is temporarily unavailable.',
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
  });
});
