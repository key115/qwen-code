/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-lifecycle.ts の registerWorkspaceQualifiedLifecycleRoutes()
// が登録する `/workspaces/:workspace/{init,reload,models/reload}` ルートの単体テスト。
// express アプリを最小構成で組み立て、supertest で HTTP リクエストを送って検証する。
// 主に次の 2 点を確認する:
// 1. reload 時だけフォルダ信頼（trust）の再照合（app.locals.requestTrustReconcile）が依頼され、
//    その失敗が reload 本体の成功を妨げないこと
// 2. 処理中にランタイムの世代（generation）が閉じられたら成功応答を返さないこと
// 本番での登録元は packages/cli/src/serve/server.ts。
import { describe, expect, it, vi } from 'vitest';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { registerWorkspaceQualifiedLifecycleRoutes } from './workspace-lifecycle.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】テスト用の WorkspaceRuntime を組み立てるヘルパー。
// workspaceService の initWorkspace / reload を vi.fn()（Mockito のモックに相当）で差し替え、
// 呼び出し回数を検証できるようにモック関数も一緒に返す。
// `as unknown as WorkspaceRuntime` は必要なプロパティだけを持つオブジェクトを型だけ合わせる
// 二段キャスト（TypeScript では互換性のない型への直接キャストが禁止されるため unknown を経由する）。
function createTestRuntime(overrides?: {
  initWorkspace?: ReturnType<typeof vi.fn>;
  reload?: ReturnType<typeof vi.fn>;
}) {
  const initWorkspace =
    overrides?.initWorkspace ??
    vi.fn().mockResolvedValue({ action: 'created' });
  const reload =
    overrides?.reload ?? vi.fn().mockResolvedValue({ reloaded: true });
  return {
    runtime: {
      workspaceId: 'workspace-id',
      workspaceCwd: '/workspace',
      primary: true,
      trusted: true,
      removable: false,
      bridge: {},
      workspaceService: { initWorkspace, reload },
    } as unknown as WorkspaceRuntime,
    initWorkspace,
    reload,
  };
}

// 【補足】テスト対象のルートだけを登録した express アプリを作る。
// mutate（本番では認可・CSRF 等のゲート）は素通しのミドルウェアに置き換え、
// sendBridgeError はエラー文字列を 500 で返す単純な実装にして、応答本文で失敗理由を検証できるようにする。
// createSingleWorkspaceRegistry() は 1 つのランタイムだけを持つレジストリで、
// URL の :workspace（ここでは 'workspace-id'）からそのランタイムが解決される。
function createTestApp(runtime: WorkspaceRuntime) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedLifecycleRoutes(app, {
    workspaceRegistry: createSingleWorkspaceRegistry(runtime),
    mutate: () => (_req: Request, _res: Response, next: () => void) => next(),
    safeBody: (req) => (req.body ?? {}) as Record<string, unknown>,
    sendBridgeError: (res, error) => {
      res.status(500).json({ error: String(error) });
    },
    invalidateServeFeaturesCache: vi.fn(),
  });
  return app;
}

describe('workspace-qualified lifecycle routes', () => {
  // 【補足】init では信頼の再照合を依頼せず、reload では 1 回だけ依頼することを検証する。
  // reload は設定（信頼ポリシーを含む）を読み直す操作なので、信頼状態も追従させる必要がある。
  it('reconciles trust on reload but not on init', async () => {
    const { runtime } = createTestRuntime();
    const app = createTestApp(runtime);
    const requestTrustReconcile = vi.fn().mockResolvedValue(undefined);
    app.locals['requestTrustReconcile'] = requestTrustReconcile;

    const init = await request(app)
      .post('/workspaces/workspace-id/init')
      .send({});
    expect(init.status).toBe(200);
    expect(requestTrustReconcile).not.toHaveBeenCalled();

    const reloadResponse = await request(app)
      .post('/workspaces/workspace-id/reload')
      .send({});
    expect(reloadResponse.status).toBe(200);
    expect(requestTrustReconcile).toHaveBeenCalledOnce();
  });

  // 【補足】models/reload の処理中にワークスペースの世代（generation）が閉じた
  // （ワークスペースが削除・再生成された等）場合、古い世代に対する成功を報告しないことを検証する。
  // モックの reloadModelProviders の中で generationGuard.close() を呼び、
  // ルート側の処理後 assertOpen() が例外を投げて 500 になることを確認する。
  it('does not report successful model reload after its runtime generation closes', async () => {
    const { runtime } = createTestRuntime();
    const generationGuard = createWorkspaceGenerationGuard();
    const reloadModelProviders = vi.fn(async () => {
      generationGuard.close();
      return { status: 'applied' as const };
    });
    const app = createTestApp({
      ...runtime,
      generationGuard,
      workspaceService: { ...runtime.workspaceService, reloadModelProviders },
    });
    const result = await request(app)
      .post('/workspaces/workspace-id/models/reload')
      .send({});
    expect(reloadModelProviders).toHaveBeenCalledOnce();
    expect(result.status).toBe(500);
    expect(result.body.error).toContain('generation is no longer active');
  });

  // 【補足】信頼の再照合が reject（失敗）しても reload 自体は 200 で成功することを検証する。
  // 再照合は待たずに投げっぱなし（void + catch）で実行されるため、その失敗で reload を巻き込まないことが重要。
  it('reload succeeds even when trust reconciliation rejects', async () => {
    const { runtime, reload } = createTestRuntime();
    const app = createTestApp(runtime);
    const requestTrustReconcile = vi
      .fn()
      .mockRejectedValue(new Error('policy read failure'));
    app.locals['requestTrustReconcile'] = requestTrustReconcile;

    const reloadResponse = await request(app)
      .post('/workspaces/workspace-id/reload')
      .send({});
    expect(reloadResponse.status).toBe(200);
    expect(reloadResponse.body).toEqual({ reloaded: true });
    expect(requestTrustReconcile).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
  });
});
