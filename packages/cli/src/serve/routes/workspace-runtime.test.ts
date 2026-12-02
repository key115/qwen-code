/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./workspace-runtime.ts が登録するワークスペースランタイムのライフサイクル API
// （POST .../runtime/ensure と GET .../runtime/status）のテスト。
// - registerWorkspaceRuntimeRoutes(): 単数形 `/workspace/runtime/*`（プライマリ固定）
// - registerWorkspaceQualifiedRuntimeRoutes(): `/workspaces/:workspace/runtime/*`（セレクターで選択）
// 実処理は ../workspace-runtime-coordinator.ts の WorkspaceRuntimeCoordinator が行い、ここでは
// ブリッジ（ACP 子プロセスとの橋渡し）の preheat() とライフサイクルスナップショットを偽実装に差し替えて、
// 起動成功・パラメーター拒否・信頼チェック・エラーの HTTP ステータス変換・フォールバック禁止を検証する。

import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { BridgeWorkspaceRuntimeLifecycleSnapshot } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerWorkspaceQualifiedRuntimeRoutes,
  registerWorkspaceRuntimeRoutes,
} from './workspace-runtime.js';
import { WorkspaceRuntimeStillStartingError } from '../workspace-runtime-coordinator.js';

// 【補足】偽のワークスペースランタイムを作る。初期状態は 'cold'（子プロセス未起動、runtimeEpoch=0）で、
// preheat() が呼ばれると 'idle'・runtimeLive=true・runtimeEpoch+1 に遷移する。
// snapshot はクロージャー内の let 変数で、getWorkspaceRuntimeLifecycleSnapshot() が常に最新値を返す。
function createRuntime(workspaceCwd = '/workspace') {
  let snapshot: BridgeWorkspaceRuntimeLifecycleSnapshot = {
    state: 'cold',
    runtimeLive: false,
    runtimeEpoch: 0,
    activeWork: false,
  };
  const preheat = vi.fn(async () => {
    snapshot = {
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: snapshot.runtimeEpoch + 1,
      activeWork: false,
    };
  });
  return {
    workspaceCwd,
    workspaceId: `ws-${workspaceCwd}`,
    trusted: true,
    bridge: {
      sessionCount: 0,
      preheat,
      getWorkspaceRuntimeLifecycleSnapshot: () => snapshot,
      publishWorkspaceEvent: vi.fn(),
    },
  } as unknown as WorkspaceRuntime;
}

// 【補足】単数形ルートを登録した Express アプリを作る。
// - denyStrictMutations: true にすると、strict 指定の mutate ゲートだけを 401 で拒否する偽ゲートになる
//   （ensure が strict ではなく通常の mutate ゲートを使っていることの検証用）
// - runtimeState: プライマリエントリの状態。'transitioning' で入れ替え中（利用不可）を再現する
function createApp(
  runtime: WorkspaceRuntime,
  options: {
    denyStrictMutations?: boolean;
    runtimeState?: 'active' | 'transitioning';
  } = {},
) {
  const app = express();
  app.use(express.json());
  const workspaceRegistry = {
    primaryEntry: {
      state: options.runtimeState ?? 'active',
      workspaceId: runtime.workspaceId,
      workspaceCwd: runtime.workspaceCwd,
      current: { runtime },
    },
  } as unknown as WorkspaceRegistry;
  registerWorkspaceRuntimeRoutes(app, {
    workspaceRegistry,
    mutate:
      (gateOptions) => (_req: Request, res: Response, next: NextFunction) => {
        if (gateOptions?.strict && options.denyStrictMutations) {
          res.status(401).json({ code: 'token_required' });
          return;
        }
        next();
      },
    safeBody: (req) => (req.body ?? {}) as Record<string, unknown>,
    sendBridgeError,
  });
  return app;
}

describe('workspace runtime routes', () => {
  // 【補足】正常系。本文なしの ensure でプライマリランタイムを起動し、200 で最新状態（idle, epoch=1）を返すこと、
  // preheat が keep-alive 10 分（600_000ms = ENSURE_KEEP_ALIVE_MS）付きで呼ばれることを検証する。
  it('starts the primary runtime without capability selection', async () => {
    const runtime = createRuntime();

    const response = await request(createApp(runtime)).post(
      '/workspace/runtime/ensure',
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    });
    expect(runtime.bridge.preheat).toHaveBeenCalledWith({
      keepAliveMs: 600_000,
    });
  });

  // 【補足】ensure はパラメーターを受け付けない。capabilities 指定などの本文があれば 400 を返し、
  // ランタイムを起動しないことを検証する（旧 API の「機能を選んで起動」を明示的に拒否する）。
  it('rejects parameters on the unified ensure route', async () => {
    const runtime = createRuntime();

    const response = await request(createApp(runtime))
      .post('/workspace/runtime/ensure')
      .send({ capabilities: ['mcp'] });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe(
      'workspace_runtime_ensure_takes_no_parameters',
    );
    expect(runtime.bridge.preheat).not.toHaveBeenCalled();
  });

  // 【補足】プライマリでも未信頼ワークスペースなら status が 403 になることを検証する（信頼ゲート）。
  it('trust-gates the primary runtime routes', async () => {
    const runtime = createRuntime();
    (runtime as { trusted: boolean }).trusted = false;

    const response = await request(createApp(runtime)).get(
      '/workspace/runtime/status',
    );

    expect(response.status).toBe(403);
  });

  // 【補足】strict ゲートを拒否する設定でも ensure は 200 になる＝ensure は strict ではない
  // 通常の mutate() ゲートを使っていることを検証する（ランタイム起動は運用者権限を必要としない）。
  it('uses the ordinary mutation gate for ensure', async () => {
    const response = await request(
      createApp(createRuntime(), { denyStrictMutations: true }),
    ).post('/workspace/runtime/ensure');

    expect(response.status).toBe(200);
  });

  // 【補足】子プロセスの初期化失敗（preheat が一般の Error で reject）は、内部メッセージを漏らさず
  // 固定文言の 503 runtime_initialization_failed（Retry-After: 5）に変換されることを検証する。
  it('maps initialization failures to a retryable 503 response', async () => {
    const runtime = createRuntime();
    vi.mocked(runtime.bridge.preheat).mockRejectedValue(
      new Error('child failed'),
    );

    const response = await request(createApp(runtime)).post(
      '/workspace/runtime/ensure',
    );

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body).toEqual({
      error: 'Workspace runtime failed to initialize',
      code: 'runtime_initialization_failed',
    });
  });

  // 【補足】起動待ちのタイムアウト（WorkspaceRuntimeStillStartingError）は 503 runtime_still_starting
  // （Retry-After: 5）になり、クライアントが少し待って再試行できることを検証する。
  it('maps observer timeouts to a retryable 503 response', async () => {
    const runtime = createRuntime();
    vi.mocked(runtime.bridge.preheat).mockRejectedValue(
      new WorkspaceRuntimeStillStartingError(),
    );

    const response = await request(createApp(runtime)).post(
      '/workspace/runtime/ensure',
    );

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body).toEqual({
      error: 'Workspace runtime is still starting',
      code: 'runtime_still_starting',
    });
  });

  // 【補足】ライフサイクル API（getWorkspaceRuntimeLifecycleSnapshot）を持たないブリッジでは、
  // status / ensure の両方が 501 workspace_runtime_not_supported になることを検証する。
  // it.each の配列要素 [method, path] がテスト名の %s %s に順に埋め込まれる。
  it.each([
    ['GET', '/workspace/runtime/status'],
    ['POST', '/workspace/runtime/ensure'],
  ])('returns 501 when %s %s is unsupported', async (method, path) => {
    const runtime = createRuntime();
    delete runtime.bridge.getWorkspaceRuntimeLifecycleSnapshot;
    const agent = request(createApp(runtime));

    const response =
      method === 'GET' ? await agent.get(path) : await agent.post(path);

    expect(response.status).toBe(501);
    expect(response.body.code).toBe('workspace_runtime_not_supported');
  });

  // 【補足】プライマリエントリが入れ替え中（transitioning）の間は、status / ensure とも
  // 503 workspace_runtime_unavailable（Retry-After: 1）を返し、対象の ID・cwd を添えること、
  // また古いランタイムを起動しないことを検証する。
  it.each([
    ['GET', '/workspace/runtime/status'],
    ['POST', '/workspace/runtime/ensure'],
  ])(
    'returns a retryable 503 while the primary runtime is transitioning for %s %s',
    async (method, path) => {
      const runtime = createRuntime();
      const agent = request(
        createApp(runtime, { runtimeState: 'transitioning' }),
      );

      const response =
        method === 'GET' ? await agent.get(path) : await agent.post(path);

      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.body).toMatchObject({
        code: 'workspace_runtime_unavailable',
        workspaceCwd: runtime.workspaceCwd,
        workspaceId: runtime.workspaceId,
      });
      expect(runtime.bridge.preheat).not.toHaveBeenCalled();
    },
  );

  // 【補足】workspace-qualified ルートで、ID セレクターなら secondary が選ばれ（200, cwd=/secondary）、
  // 未知のセレクターは 400 になってプライマリにフォールバックしないことを検証する。
  it('resolves a qualified runtime without falling back to primary', async () => {
    const primary = createRuntime('/primary');
    const secondary = createRuntime('/secondary');
    const registry = {
      primaryEntry: {
        state: 'active',
        workspaceId: primary.workspaceId,
        workspaceCwd: primary.workspaceCwd,
        current: { runtime: primary },
      },
      getEntryByWorkspaceId: vi.fn((workspaceId: string) =>
        workspaceId === secondary.workspaceId
          ? {
              state: 'active',
              workspaceId: secondary.workspaceId,
              workspaceCwd: secondary.workspaceCwd,
              current: { runtime: secondary },
            }
          : undefined,
      ),
    } as unknown as WorkspaceRegistry;
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedRuntimeRoutes(app, {
      workspaceRegistry: registry,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => (req.body ?? {}) as Record<string, unknown>,
      sendBridgeError,
    });

    const selected = await request(app).get(
      `/workspaces/${encodeURIComponent(secondary.workspaceId)}/runtime/status`,
    );
    const missing = await request(app).get(
      '/workspaces/missing/runtime/status',
    );

    expect(selected.status).toBe(200);
    expect(selected.body.workspaceCwd).toBe('/secondary');
    expect(missing.status).toBe(400);
    expect(primary.bridge.preheat).not.toHaveBeenCalled();
  });
});
