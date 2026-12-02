/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-git.ts が登録する Git 状態取得ルートの単体テスト。
// - registerWorkspaceGitRoutes(): プライマリ用 `GET /workspace/git`
// - registerWorkspaceQualifiedGitRoutes(): ワークスペース指定版 `GET /workspaces/:workspace/git`
// Git の実処理（WorkspaceGitState.getStatus）はモックし、ルート層の責務である
// 「正しいランタイムの cwd / bridge を渡すこと」「?wait=1 の伝搬」「信頼・世代・存在チェックで
// getStatus 前に拒否すること」「エラーを構造化 JSON で返すこと」を検証する。
// 本番での登録元は packages/cli/src/serve/server.ts。
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import type { WorkspaceGitState } from '../workspace-git-state.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerWorkspaceGitRoutes,
  registerWorkspaceQualifiedGitRoutes,
} from './workspace-git.js';

// 【補足】テスト用 WorkspaceRuntime を作る。workspaceId が 'primary' のものをプライマリとし、
// bridge はイベント発行関数だけを持つダミー。trusted でフォルダ信頼の有無を切り替える。
function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as WorkspaceRuntime;
}

// 【補足】複数ランタイムを登録したレジストリを作る（URL の :workspace → ランタイムの解決に使われる）。
function registry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return createWorkspaceRegistry(runtimes);
}

describe('workspace Git routes', () => {
  // 【補足】プライマリ用ルートが、バインド済みワークスペースの cwd と bridge で getStatus を呼び、
  // 結果をそのまま 200 で返すことを検証する。wait 未指定時は wait:false になる。
  it('returns Git status for the bound workspace', async () => {
    const app = express();
    const bridge = runtime('primary', '/work/main', true).bridge;
    const getStatus = vi.fn(async () => ({
      v: 1 as const,
      workspaceCwd: '/work/main',
      branch: 'main',
    }));
    registerWorkspaceGitRoutes(app, {
      boundWorkspace: '/work/main',
      bridge,
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      branch: 'main',
    });
    expect(getStatus).toHaveBeenCalledWith('/work/main', bridge, {
      wait: false,
    });
  });

  // 【補足】クエリ `?wait=1` が getStatus の { wait: true } に変換されることを検証する
  // （最新の状態計算完了を待ってから応答するモード）。
  it('passes wait:true through to the bound workspace git state', async () => {
    const app = express();
    const bridge = runtime('primary', '/work/main', true).bridge;
    const getStatus = vi.fn(async () => ({
      v: 1 as const,
      workspaceCwd: '/work/main',
      branch: 'main',
    }));
    registerWorkspaceGitRoutes(app, {
      boundWorkspace: '/work/main',
      bridge,
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git?wait=1');

    expect(response.status).toBe(200);
    expect(getStatus).toHaveBeenCalledWith('/work/main', bridge, {
      wait: true,
    });
  });

  // 【補足】getStatus が code 付きのエラーを投げたとき、sendBridgeError により
  // error メッセージと code を含む 500 応答になることを検証する。
  it('returns a structured error when bound Git status fails', async () => {
    const app = express();
    const bridge = runtime('primary', '/work/main', true).bridge;
    const getStatus = vi.fn(async () => {
      throw Object.assign(new Error('git failed'), {
        code: 'git_status_failed',
      });
    });
    registerWorkspaceGitRoutes(app, {
      boundWorkspace: '/work/main',
      bridge,
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git');

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({
      error: 'git failed',
      code: 'git_status_failed',
    });
  });

  // 【補足】ワークスペース指定版で、URL の :workspace（secondary）に対応するランタイムの
  // cwd と bridge が使われ、プライマリと取り違えないことを検証する。
  it('uses the selected trusted workspace runtime', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const secondary = runtime('secondary', '/work/secondary', true);
    const getStatus = vi.fn(async () => ({
      v: 1 as const,
      workspaceCwd: secondary.workspaceCwd,
      branch: 'feature/web-shell',
    }));
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary, secondary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/secondary/git');

    expect(response.status).toBe(200);
    expect(response.body.branch).toBe('feature/web-shell');
    expect(getStatus).toHaveBeenCalledWith(
      secondary.workspaceCwd,
      secondary.bridge,
      { wait: false },
    );
  });

  // 【補足】ワークスペース指定版でも `?wait=1` が { wait: true } として伝搬することを検証する。
  it('passes wait:true through to the qualified workspace git state', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const getStatus = vi.fn(async () => ({
      v: 1 as const,
      workspaceCwd: primary.workspaceCwd,
      branch: 'main',
    }));
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/primary/git?wait=1');

    expect(response.status).toBe(200);
    expect(getStatus).toHaveBeenCalledWith(
      primary.workspaceCwd,
      primary.bridge,
      {
        wait: true,
      },
    );
  });

  // 【補足】信頼されていない（trusted: false）ワークスペースは 403 untrusted_workspace で拒否し、
  // getStatus（git コマンド実行）を一切呼ばないことを検証する。未信頼フォルダでの外部コマンド実行を防ぐため。
  it('rejects an untrusted workspace before reading Git status', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const untrusted = runtime('untrusted', '/work/untrusted', false);
    const getStatus = vi.fn();
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary, untrusted]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/untrusted/git');

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(getStatus).not.toHaveBeenCalled();
  });

  // 【補足】世代（generation）が閉じたランタイム（削除・再生成中など）は 503
  // workspace_runtime_unavailable で拒否し、getStatus を呼ばないことを検証する。
  it('rejects a closed generation before reading Git status', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const secondary = {
      ...runtime('secondary', '/work/secondary', true),
      generationGuard,
    };
    const getStatus = vi.fn();
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary, secondary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/secondary/git');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(getStatus).not.toHaveBeenCalled();
  });

  // 【補足】レジストリに存在しないワークスペース ID は 400 workspace_mismatch になり、
  // プライマリへフォールバックしないことを検証する。
  it('rejects an unknown workspace before reading Git status', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const getStatus = vi.fn();
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/missing/git');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: 'workspace_mismatch',
    });
    expect(getStatus).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース指定版でも、エラーの data プロパティが応答本文に引き継がれることを検証する。
  it('returns a structured error when qualified Git status fails', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const getStatus = vi.fn(async () => {
      throw Object.assign(new Error('qualified git failed'), {
        data: { reason: 'watcher' },
      });
    });
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/primary/git');

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({
      error: 'qualified git failed',
      data: { reason: 'watcher' },
    });
  });
});
