/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペース設定 `.qwen/settings.json` の `worktree.root`
// （管理対象 git worktree の置き場所。既定は `.qwen/worktrees/`）をカスタム値にしたときの
// HTTP ルートの振る舞いを、本物の git リポジトリを使って検証する統合寄りテスト。
// 対象ルート: POST /session（worktree 付き作成）、POST /session/:id/worktree-handoff、
// worktree-reset、worktree-branch（いずれも routes/session.ts）と
// GET /workspaces/:workspace/git/worktrees（routes/workspace-git-worktrees.ts）。
// 主な観点:
//  - カスタム root 配下に worktree が作られ、一覧で「管理対象」と認識されること。
//  - root がリポジトリ外を指す（`../escape`、外部へのシンボリックリンク、途中経路のリンク）
//    場合は 400 `invalid_worktree_root` で拒否し、リポジトリ外に何も作らないこと（安全側に倒す）。
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import {
  SessionService,
  readWorktreeSessionStrict,
} from '@qwen-code/qwen-code-core';
import { type AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionRoutes } from './session.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

// 【補足】macOS の /var -> /private/var シンボリックリンク対策で realpath 済みの一時ルート。
const tmpRoot = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'session-worktree-custom-root-')),
);
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// 【補足】git を同期実行するヘルパー。GIT_CONFIG_GLOBAL/SYSTEM を /dev/null にして、
// 開発者マシンのグローバル git 設定（hook・署名等）がテスト結果に影響しないよう隔離する。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

// 【補足】テストケースごとのフィクスチャを作る:
//  1. case-xxx ディレクトリ内に home / repo / storage を作り、repo を main ブランチで初期化。
//  2. worktreeSettings が渡されたら `.qwen/settings.json` に `{ worktree: ... }` を書いてコミット
//     （ワークスペース設定として読み込まれる）。
//  3. 偽ブリッジ: sessions マップでセッション状態（実効 cwd・worktree）をメモリ上に保持し、
//     changeSessionCwd の呼び出し（cd 先と許可ルート allowedRoots）を cdCalls に記録する。
//  4. ランタイムの effectiveEnv で HOME・QWEN_HOME・システム設定パスを一時ディレクトリ配下
//     （存在しないファイル）に向け、実ユーザーの設定が混入しないようにする。
//  5. セッションルートとワークスペース修飾の git worktree ルートを Express に登録する。
function makeFixture(worktreeSettings?: Record<string, unknown>) {
  const dir = mkdtempSync(path.join(tmpRoot, 'case-'));
  const home = path.join(dir, 'home');
  const repoRoot = path.join(dir, 'repo');
  const runtimeBaseDir = path.join(dir, 'storage');
  mkdirSync(home, { recursive: true });
  mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, 'init', '-q', '-b', 'main');
  git(repoRoot, 'config', 'user.email', 't@e.com');
  git(repoRoot, 'config', 'user.name', 't');
  git(repoRoot, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repoRoot, 'README.md'), 'base\n');
  git(repoRoot, 'add', 'README.md');
  git(repoRoot, 'commit', '-q', '-m', 'init', '--no-verify');

  if (worktreeSettings !== undefined) {
    mkdirSync(path.join(repoRoot, '.qwen'), { recursive: true });
    writeFileSync(
      path.join(repoRoot, '.qwen', 'settings.json'),
      JSON.stringify({ worktree: worktreeSettings }),
    );
    git(repoRoot, 'add', '.qwen/settings.json');
    git(repoRoot, 'commit', '-q', '-m', 'configure worktree', '--no-verify');
  }

  const sessionService = new SessionService(repoRoot, { runtimeBaseDir });
  const sessions = new Map<
    string,
    {
      sessionId: string;
      effectiveCwd: string;
      worktree?: { slug: string; path: string; branch: string };
      clientCount: number;
    }
  >();
  const cdCalls: Array<{
    sessionId: string;
    path: string;
    allowedRoots?: string[];
  }> = [];

  const bridge = {
    spawnOrAttach: async () => {
      const sessionId = randomUUID();
      sessions.set(sessionId, {
        sessionId,
        effectiveCwd: repoRoot,
        clientCount: 1,
      });
      return {
        sessionId,
        clientId: randomUUID(),
        attached: false,
        currentCwd: repoRoot,
        workspaceCwd: repoRoot,
      };
    },
    getSessionSummary: (id: string) => {
      const s = sessions.get(id);
      if (!s) throw new Error(`Session not found: ${id}`);
      return {
        sessionId: s.sessionId,
        workspaceCwd: repoRoot,
        hasActivePrompt: false,
        activePromptId: undefined,
        worktree: s.worktree,
      };
    },
    getSessionExecutionSnapshot: (id: string) => {
      const s = sessions.get(id);
      if (!s) throw new Error(`Session not found: ${id}`);
      return {
        sessionId: s.sessionId,
        workspaceCwd: repoRoot,
        effectiveCwd: s.effectiveCwd,
        worktree: s.worktree,
      };
    },
    listWorkspaceSessions: () => [...sessions.values()],
    hasAdmittedPrompt: () => false,
    changeSessionCwd: async (
      id: string,
      req: { path: string; allowedRoots?: string[] },
    ) => {
      cdCalls.push({
        sessionId: id,
        path: req.path,
        allowedRoots: req.allowedRoots,
      });
      const s = sessions.get(id)!;
      const previousCwd = s.effectiveCwd;
      const landed = realpathSync(req.path);
      s.effectiveCwd = landed;
      return { previousCwd, newCwd: landed, warnings: [] };
    },
    setSessionWorktree: (
      id: string,
      wt: { slug: string; path: string; branch: string },
    ) => {
      const s = sessions.get(id);
      if (s) s.worktree = wt;
    },
    clearSessionWorktree: (id: string) => {
      const s = sessions.get(id);
      if (s) s.worktree = undefined;
    },
    setSessionBaseCommit: () => {},
    setSessionResetPending: () => true,
    clearSessionResetPending: () => {},
    isWorktreePathLive: () => false,
  } as unknown as AcpSessionBridge;

  const runtime = {
    workspaceId: 'primary',
    workspaceCwd: repoRoot,
    primary: true,
    trusted: true,
    removable: false,
    sessionRuntimeBaseDir: runtimeBaseDir,
    generationGuard: createWorkspaceGenerationGuard(),
    routeFileSystemFactory: { sshWorkspace: false },
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: {
        PATH: process.env['PATH'],
        HOME: home,
        USERPROFILE: home,
        QWEN_HOME: path.join(home, '.qwen'),
        QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
          dir,
          'missing-system-settings.json',
        ),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
          dir,
          'missing-system-defaults.json',
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
    },
    bridge,
  } as unknown as WorkspaceRuntime;

  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry([runtime]);
  registerSessionRoutes(app, {
    boundWorkspace: repoRoot,
    bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_ids: string[], fn: () => Promise<unknown>) =>
        await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: registry,
    mutate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    sendBridgeError,
  });

  return { dir, repoRoot, app, sessions, cdCalls, sessionService };
}

describe('HTTP routes with custom worktree.root', () => {
  // 【補足】正常系の一連の流れ（root: '.worktrees'）:
  //  1. POST /session で worktree 付きセッションを作ると `.worktrees/p7-http` に作られ、
  //     既定の `.qwen/worktrees/` には作られない。cd の許可ルートにもカスタム root が含まれる。
  //  2. サイドカーにカスタムパスが永続化される。
  //  3. worktree 一覧 API がそれを slug 付きの管理対象として返す。
  //  4. handoff to local でワークスペースのルートへ戻り、サイドカーが消える。
  //  5. handoff to worktree で再び `.worktrees/` 配下に新しいチェックアウトが作られる。
  it('creates a worktree under custom worktree.root on POST /session, lists it as managed, and hands off to local and back', async () => {
    const fixture = makeFixture({ root: '.worktrees' });

    const created = await request(fixture.app)
      .post('/session')
      .send({ worktree: { slug: 'p7-http' } });
    expect(created.status).toBe(200);
    const sessionId = created.body.sessionId as string;
    const expectedPath = path.join(fixture.repoRoot, '.worktrees', 'p7-http');
    expect(created.body.worktree.path).toBe(expectedPath);
    expect(existsSync(expectedPath)).toBe(true);
    expect(
      existsSync(path.join(fixture.repoRoot, '.qwen', 'worktrees', 'p7-http')),
    ).toBe(false);
    expect(fixture.cdCalls[0]?.allowedRoots).toContain(
      path.join(fixture.repoRoot, '.worktrees'),
    );

    // Sidecar persisted with custom worktree path.
    // サイドカーはカスタムの worktree パスで永続化されている。
    const sidecar = await readWorktreeSessionStrict(
      fixture.sessionService.getWorktreeSessionPath(sessionId),
    );
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.worktreePath).toBe(expectedPath);
    }

    // GET /workspaces/:workspace/git/worktrees reports it as managed.
    // GET /workspaces/:workspace/git/worktrees がそれを管理対象として報告する。
    const listed = await request(fixture.app).get(
      '/workspaces/primary/git/worktrees',
    );
    expect(listed.status).toBe(200);
    const listedEntry = (
      listed.body.worktrees as Array<{ path: string; slug?: string }>
    ).find((w) => realpathSync(w.path) === expectedPath);
    expect(listedEntry?.slug).toBe('p7-http');

    // Handoff to local relocates the session back to the workspace root and
    // clears the worktree sidecar.
    //
    // 日本語
    // ローカルへのハンドオフは、セッションをワークスペースのルートへ戻し、worktree のサイドカーを消す。
    const toLocal = await request(fixture.app)
      .post(`/session/${sessionId}/worktree-handoff`)
      .send({ to: 'local' });
    expect(toLocal.status).toBe(200);
    expect(toLocal.body.worktree).toBeNull();
    expect(toLocal.body.currentCwd).toBe(fixture.repoRoot);
    const clearedSidecar = await readWorktreeSessionStrict(
      fixture.sessionService.getWorktreeSessionPath(sessionId),
    );
    expect(clearedSidecar.state).toBe('missing');

    // Handoff back to worktree creates the new checkout under .worktrees/.
    // worktree への再ハンドオフは .worktrees/ 配下に新しいチェックアウトを作る。
    const toWorktree = await request(fixture.app)
      .post(`/session/${sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });
    expect(toWorktree.status).toBe(200);
    const newWtPath = toWorktree.body.worktree.path as string;
    expect(path.dirname(newWtPath)).toBe(
      path.join(fixture.repoRoot, '.worktrees'),
    );
    expect(existsSync(newWtPath)).toBe(true);
  });

  // 【補足】root: '../escape'（リポジトリ外を指す相対パス）の場合、worktree 付き作成は
  // 400 で拒否されセッションも作られない。worktree なしの通常セッションは作れるが、
  // そこから worktree へのハンドオフは 400 で失敗する（fail closed）。
  it('rejects POST /session and handoff with 400 invalid_worktree_root when worktree.root is invalid', async () => {
    const fixture = makeFixture({ root: '../escape' });

    const created = await request(fixture.app)
      .post('/session')
      .send({ worktree: {} });
    expect(created.status).toBe(400);
    expect(created.body.code).toBe('invalid_worktree_root');
    expect(fixture.sessions.size).toBe(0);

    // Plain (non-worktree) session still starts, and handoff to worktree fails closed with 400.
    // 通常（worktree なし）のセッションは開始でき、worktree へのハンドオフは 400 で安全側に失敗する。
    const plain = await request(fixture.app).post('/session').send({});
    expect(plain.status).toBe(200);
    const handoff = await request(fixture.app)
      .post(`/session/${plain.body.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });
    expect(handoff.status).toBe(400);
    expect(handoff.body.code).toBe('invalid_worktree_root');
  });

  // 【補足】root 自体（.worktrees）がリポジトリ外へのシンボリックリンクの場合も 400 で拒否し、
  // リンク先（outside）には何も作られないこと（シンボリックリンク経由の書き込み脱出の防止）。
  it('rejects POST /session with 400 invalid_worktree_root when custom worktree.root symlinks outside the repository', async () => {
    const fixture = makeFixture({ root: '.worktrees' });
    const outside = path.join(fixture.dir, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.join(fixture.repoRoot, '.worktrees'));

    const created = await request(fixture.app)
      .post('/session')
      .send({ worktree: {} });
    expect(created.status).toBe(400);
    expect(created.body.code).toBe('invalid_worktree_root');
    expect(readdirSync(outside)).toEqual([]);
  });

  // 【補足】root 'build/wts' の途中経路 build がリポジトリ内のシンボリックリンクであっても
  // 拒否されること（リンクを辿るパスは検証が難しいため一律に不正扱い）。R1-3 はレビュー指摘番号【推測】。
  it('rejects POST /session with 400 invalid_worktree_root when custom worktree.root traverses an in-repo symlink (R1-3)', async () => {
    const fixture = makeFixture({ root: 'build/wts' });
    const realBuild = path.join(fixture.repoRoot, 'real-build');
    mkdirSync(realBuild, { recursive: true });
    symlinkSync(realBuild, path.join(fixture.repoRoot, 'build'));

    const created = await request(fixture.app)
      .post('/session')
      .send({ worktree: { slug: 'sym-prefix' } });
    expect(created.status).toBe(400);
    expect(created.body.code).toBe('invalid_worktree_root');
    expect(readdirSync(realBuild)).toEqual([]);
  });

  // 【補足】作成後に設定ファイルが手で書き換えられて root が不正になった場合、
  // worktree-reset・worktree-branch・handoff to local のいずれも 400 `invalid_worktree_root`
  // を返すこと（設定はリクエストごとに読み直され、不正な root のまま操作しない）。
  it('returns 400 invalid_worktree_root on worktree-reset and handoff to local when worktree.root becomes invalid (R1-12/R1-14)', async () => {
    const fixture = makeFixture({ root: '.worktrees' });
    const created = await request(fixture.app)
      .post('/session')
      .send({ worktree: { slug: 'corrupt-later' } });
    expect(created.status).toBe(200);
    const sessionId = created.body.sessionId as string;

    // Hand-edit workspace settings to an invalid worktree.root after creation.
    // 作成後にワークスペース設定を手で編集し、worktree.root を不正な値にする。
    writeFileSync(
      path.join(fixture.repoRoot, '.qwen', 'settings.json'),
      JSON.stringify({ worktree: { root: '../escape' } }),
    );

    const resetRes = await request(fixture.app)
      .post(`/session/${sessionId}/worktree-reset`)
      .send({});
    expect(resetRes.status).toBe(400);
    expect(resetRes.body.code).toBe('invalid_worktree_root');

    const branchRes = await request(fixture.app)
      .post(`/session/${sessionId}/worktree-branch`)
      .send({ name: 'feat/new-branch' });
    expect(branchRes.status).toBe(400);
    expect(branchRes.body.code).toBe('invalid_worktree_root');

    const handoffLocalRes = await request(fixture.app)
      .post(`/session/${sessionId}/worktree-handoff`)
      .send({ to: 'local' });
    expect(handoffLocalRes.status).toBe(400);
    expect(handoffLocalRes.body.code).toBe('invalid_worktree_root');
  });
});
