/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンの `POST /session/:id/worktree-branch` ルート
// （routes/session.ts の worktreeBranchHandler）の統合寄りテスト。
// このルートは、セッション用に作られた「detached HEAD（ブランチ無し）の管理対象 git worktree」に
// 後からブランチを作成する（Web UI 等の「Create branch here」操作。SDK では
// packages/sdk-typescript/src/daemon/DaemonClient.ts から呼ばれる）。
// モックではなく一時ディレクトリに本物の git リポジトリ・worktree・サイドカー
// （worktree セッション情報の JSON）・マーカーファイル（.qwen-session）を作り、
// 成功時の git/サイドカー/ブリッジ更新と、各種拒否（400/404/409）のエラーコードを確認する。
// ブリッジ（AcpSessionBridge）だけは最小限の偽物で、setSessionWorktree の呼び出しを記録する。
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import {
  GitWorktreeService,
  SessionService,
  createWorktreeSessionMarkerExclusive,
  readWorktreeSessionStrict,
  writeWorktreeSession,
  type ChatRecord,
} from '@qwen-code/qwen-code-core';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionRoutes } from './session.js';

// Canonicalize: macOS's default TMPDIR is a /var -> /private/var symlink,
// and the routes realpath their targets while plain fixture paths would
// not match.
//
// 日本語
// 正規化（canonicalize）する: macOS の既定 TMPDIR は /var -> /private/var のシンボリックリンクで、
// ルート側は対象パスを realpath するため、素のフィクスチャパスのままでは一致しない。
// 【補足】テスト用の一時ルート。全テスト終了時（afterAll）に丸ごと削除する。
const tmpRoot = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'session-worktree-branch-')),
);
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// 【補足】git コマンドを同期実行して標準出力（前後の空白除去）を返す小さなヘルパー。
// execFileSync はシェルを介さず引数配列で実行するので、引数のクォートを気にしなくてよい。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

// 【補足】テストごとに独立したフィクスチャを作る:
//  1. 一時ディレクトリに main ブランチ・初期コミット 1 つの git リポジトリを作る
//     （署名や hook の影響を受けないよう gpgsign 無効・--no-verify）。
//  2. 偽ブリッジ（getSessionSummary は summaries マップに登録済みの ID だけ返す）と
//     WorkspaceRuntime を用意し、Express アプリにセッションルートを登録する。
//  3. セッション ID を 1 つ作り「ライブ・プロンプト実行中でない」状態で登録する。
// 戻り値には worktree 作成・サイドカー書き込み・トランスクリプト書き込みなど、
// 各テストが前提状態を組み立てるための操作が含まれる。
function makeFixture() {
  const workspaceDir = path.join(tmpRoot, randomUUID());
  mkdirSync(workspaceDir, { recursive: true });
  git(workspaceDir, 'init', '-q', '-b', 'main');
  git(workspaceDir, 'config', 'user.email', 't@e.com');
  git(workspaceDir, 'config', 'user.name', 't');
  git(workspaceDir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(workspaceDir, 'README.md'), 'base\n');
  git(workspaceDir, 'add', '.');
  git(workspaceDir, 'commit', '-qm', 'init', '--no-verify');

  const slug = 'task';
  const service = new GitWorktreeService(workspaceDir);
  const worktreeDir = path.join(workspaceDir, '.qwen', 'worktrees', slug);

  const runtimeBaseDir = path.join(tmpRoot, randomUUID());
  const sessionService = new SessionService(workspaceDir, { runtimeBaseDir });
  const summaries = new Map<string, { hasActivePrompt: boolean }>();
  const setSessionWorktreeCalls: unknown[][] = [];
  const bridge = {
    getSessionSummary: (sessionId: string) => {
      const summary = summaries.get(sessionId);
      if (!summary) throw new SessionNotFoundError(sessionId);
      return summary;
    },
    setSessionWorktree: (...args: unknown[]) => {
      setSessionWorktreeCalls.push(args);
    },
    markSessionCatalogChanged: () => {},
    deleteSessionAttachments: async () => {},
  } as unknown as AcpSessionBridge;
  const runtime = {
    workspaceId: randomUUID(),
    workspaceCwd: workspaceDir,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary: true,
    trusted: true,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: process.env,
    },
    bridge,
  } as unknown as WorkspaceRuntime;
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry([runtime]);
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (
        _sessionIds: string[],
        fn: () => Promise<unknown>,
      ) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });

  const sessionId = randomUUID();
  summaries.set(sessionId, { hasActivePrompt: false });

  return {
    workspaceDir,
    worktreeDir,
    slug,
    service,
    sessionService,
    app,
    sessionId,
    setSessionWorktreeCalls,
    summaries,
    async createDetachedWorktree(): Promise<void> {
      const result = await service.createUserWorktree(slug, 'main', {
        detached: true,
      });
      if (!result.success) throw new Error(result.error);
      // Production always writes the marker at creation; the route's
      // ownership guard requires it.
      //
      // 日本語
      // 本番では作成時に必ずマーカーを書き込む。ルートの所有権ガードがそれを要求する。
      await createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
    },
    // 【補足】サイドカー（worktree とセッションの対応情報）を書く。worktreeBranch に ''
    // を渡すと「まだブランチが無い（detached）」状態を表す。
    async writeSidecar(worktreeBranch: string): Promise<void> {
      await writeWorktreeSession(
        sessionService.getWorktreeSessionPath(sessionId),
        {
          slug,
          worktreePath: worktreeDir,
          worktreeBranch,
          originalCwd: workspaceDir,
          workspaceCwd: workspaceDir,
          originalBranch: 'main',
          originalHeadCommit: git(workspaceDir, 'rev-parse', 'HEAD'),
        },
      );
    },
    // 【補足】ユーザー発話 1 件だけのトランスクリプト（JSONL: 1 行 1 JSON）をディスクに書き、
    // 「永続化済みセッション」として解決できる状態にする。
    writeTranscript(): void {
      const record: ChatRecord = {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        type: 'user',
        provenance: 'real_user',
        cwd: workspaceDir,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      };
      const transcriptPath = sessionService.getSessionTranscriptPath(sessionId);
      mkdirSync(path.dirname(transcriptPath), { recursive: true });
      writeFileSync(transcriptPath, `${JSON.stringify(record)}\n`, 'utf8');
    },
    // 【補足】サイドカーを厳密に読む。戻り値の state は 'valid' / 'missing' / 破損等の判別子。
    readSidecar() {
      return readWorktreeSessionStrict(
        sessionService.getWorktreeSessionPath(sessionId),
      );
    },
  };
}

describe('POST /session/:id/worktree-branch', () => {
  // 【補足】正常系: detached worktree にブランチを作成すると、
  //  - 200 応答の worktree 情報に branch・baseCommit（worktree の HEAD）・baseBranch（main）が入る
  //  - worktree の実際の HEAD がそのブランチを指す
  //  - サイドカーの worktreeBranch が更新される
  //  - ブリッジの setSessionWorktree が同じ情報で 1 回呼ばれる（ライブセッションへ反映）
  it('branches the detached worktree and updates sidecar + bridge metadata', async () => {
    const fixture = makeFixture();
    await fixture.createDetachedWorktree();
    await fixture.writeSidecar('');
    fixture.writeTranscript();

    // The detached worktree's HEAD is the start commit the sidecar recorded;
    // branching must carry it (and the base branch) onto the live meta.
    //
    // 日本語
    // detached worktree の HEAD はサイドカーが記録した開始コミット。ブランチ作成では
    // それ（とベースブランチ）をライブのメタデータに引き継がなければならない。
    const baseCommit = git(fixture.worktreeDir, 'rev-parse', 'HEAD');
    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/from-detached' });

    expect(res.status).toBe(200);
    expect(res.body.worktree).toEqual({
      slug: fixture.slug,
      path: fixture.worktreeDir,
      branch: 'feat/from-detached',
      baseCommit,
      baseBranch: 'main',
    });
    expect(git(fixture.worktreeDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/from-detached',
    );
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.worktreeBranch).toBe('feat/from-detached');
    }
    expect(fixture.setSessionWorktreeCalls).toHaveLength(1);
    expect(fixture.setSessionWorktreeCalls[0]).toEqual([
      fixture.sessionId,
      {
        slug: fixture.slug,
        path: fixture.worktreeDir,
        branch: 'feat/from-detached',
        baseCommit,
        baseBranch: 'main',
      },
    ]);
  });

  // 【補足】トランスクリプトがまだ無い作成直後のセッションでも、ブリッジのライブ情報で
  // セッションを解決してブランチ作成できること。
  it('branches a freshly created session with no transcript yet', async () => {
    const fixture = makeFixture();
    await fixture.createDetachedWorktree();
    await fixture.writeSidecar('');
    // No transcript record: the live bridge summary resolves the session
    // (the user branches before sending the first prompt).
    //
    // 日本語
    // トランスクリプト記録なし: ライブのブリッジのサマリーでセッションを解決する
    // （ユーザーが最初のプロンプトを送る前にブランチを作るケース）。
    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/fresh' });

    expect(res.status).toBe(200);
    expect(res.body.worktree.branch).toBe('feat/fresh');
  });

  // 【補足】空白を含むなど git のブランチ名として不正な名前は、何も触る前に
  // 400 `branch_invalid_name` で拒否されること。
  it('rejects an invalid branch name with 400', async () => {
    const fixture = makeFixture();
    await fixture.createDetachedWorktree();
    await fixture.writeSidecar('');
    fixture.writeTranscript();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'bad name' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('branch_invalid_name');
  });

  // 【補足】サイドカーが無い（管理対象 worktree を持たない）セッションは
  // 409 `worktree_branch_unsupported`。
  it('refuses a session without a managed worktree with 409', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/x' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_branch_unsupported');
  });

  // 【補足】サイドカーに既にブランチ名がある worktree は 409 `worktree_already_branched`。
  it('refuses a worktree that already has a branch with 409', async () => {
    const fixture = makeFixture();
    await fixture.createDetachedWorktree();
    await fixture.writeSidecar('worktree-task');
    fixture.writeTranscript();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/x' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_already_branched');
  });

  // 【補足】リポジトリに同名のローカルブランチが既にある場合は上書きせず
  // 409 `branch_already_exists`。
  it('refuses a branch name that already exists with 409', async () => {
    const fixture = makeFixture();
    await fixture.createDetachedWorktree();
    await fixture.writeSidecar('');
    fixture.writeTranscript();
    git(fixture.workspaceDir, 'branch', 'feat/taken');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/taken' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('branch_already_exists');
  });

  // 【補足】ディスクにもブリッジにも存在しないセッション ID は 404 `session_not_found`。
  it('answers 404 for an unknown session', async () => {
    const fixture = makeFixture();

    const res = await request(fixture.app)
      .post(`/session/${randomUUID()}/worktree-branch`)
      .send({ name: 'feat/x' });

    expect(res.status).toBe(404);
    // The route's own typed refusal, not Express's default HTML 404 if
    // the registration were dropped.
    //
    // 日本語
    // ルート自身の型付き拒否であって、ルート登録が抜けた場合の Express 既定の HTML 404 ではないこと。
    expect(res.body.code).toBe('session_not_found');
  });

  // 【補足】workspaceCwd を持たない旧形式（レガシー）のサイドカーは、所有ワークスペースを
  // 確定できないため管理対象外として 409 `worktree_branch_unsupported`。
  it('refuses a legacy sidecar without workspaceCwd with 409', async () => {
    const fixture = makeFixture();
    await fixture.createDetachedWorktree();
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: '',
        originalCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: git(fixture.workspaceDir, 'rev-parse', 'HEAD'),
      },
    );
    fixture.writeTranscript();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/x' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_branch_unsupported');
  });

  // 【補足】supersededBy が付いた（チェックアウトが別の置き換え先へ移った）サイドカーは
  // 古い状態なので 409 `worktree_reset_invalid_state`。
  it('refuses a superseded sidecar (checkout moved to a replacement)', async () => {
    const fixture = makeFixture();
    await fixture.createDetachedWorktree();
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: '',
        originalCwd: fixture.workspaceDir,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: git(fixture.workspaceDir, 'rev-parse', 'HEAD'),
        supersededBy: randomUUID(),
      },
    );
    fixture.writeTranscript();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/x' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_invalid_state');
  });

  // 【補足】worktree 内のマーカーファイル（.qwen-session）が別セッションを指している場合は、
  // 他人の worktree を書き換えないよう 409 `worktree_reset_invalid_state`。
  it('refuses when the marker names another session', async () => {
    const fixture = makeFixture();
    await fixture.createDetachedWorktree();
    await fixture.writeSidecar('');
    fixture.writeTranscript();
    // Flip the marker to a different owner (reset-crash residue shape).
    // マーカーを別の所有者に差し替える（reset 処理がクラッシュした後に残る形を再現）。
    rmSync(path.join(fixture.worktreeDir, '.qwen-session'), { force: true });
    await createWorktreeSessionMarkerExclusive(
      fixture.worktreeDir,
      randomUUID(),
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/x' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_invalid_state');
  });

  // 【補足】プロンプト実行中（hasActivePrompt）はエージェントが worktree を操作中の可能性が
  // あるため 409 `branch_while_prompt_active` で拒否し、ブリッジも更新しないこと。
  it('refuses to branch while a prompt is active', async () => {
    const fixture = makeFixture();
    await fixture.createDetachedWorktree();
    await fixture.writeSidecar('');
    fixture.writeTranscript();
    fixture.summaries.set(fixture.sessionId, { hasActivePrompt: true });

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/x' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('branch_while_prompt_active');
    expect(fixture.setSessionWorktreeCalls).toHaveLength(0);
  });
});
