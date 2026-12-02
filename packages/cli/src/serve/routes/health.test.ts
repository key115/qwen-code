/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./health.ts の createHealthRoutes() が登録する GET /health
// （デーモンの死活監視エンドポイント）の単体テスト。
// - 浅いプローブ（クエリなし）は実行時状態を一切見ずに常に 200 { status: 'ok' } を返すこと
// - 深いプローブ（?deep=1）はワークスペースレジストリを調べ、blocked なエントリがあれば
//   503 degraded を返すこと
// を検証する。本番では packages/cli/src/serve/server.ts から createHealthRoutes() が呼ばれる。
// supertest の request(app) は Express アプリを実際のポートで待ち受けずに HTTP リクエストを
// 送れるテスト用ライブラリ（Java の MockMvc に近い位置づけ）。
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  createSingleWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createHealthRoutes } from './health.js';

// 【補足】テスト用の最小 WorkspaceRuntime を作る。bridge などは空オブジェクトで済ませ、
// `as unknown as WorkspaceRuntime` で型チェックを迂回している（TypeScript の二段キャスト。
// 互換性のない型へ直接 as できないため一度 unknown を経由する。Java の強制キャストに近いが
// 実行時チェックは一切ない）。本テストでは blocked 判定で早期 return するため bridge の中身は読まれない。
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

// 【補足】health ルートだけを登録した Express アプリを作る。
// requireAuth: false かつ loopback（127.0.0.1）なので、bearer 認証なしで /health に届く構成。
// getStreamOccupancy は SSE 等の長寿命ストリーム接続数のスナップショットで、すべて 0 を返すスタブ。
// getRateLimiter は undefined（レート制限なし）を返す。
function makeApp(workspaceRegistry: WorkspaceRegistry) {
  const app = express();
  const { register } = createHealthRoutes({
    opts: { hostname: '127.0.0.1', requireAuth: false },
    workspaceRegistry,
    getStreamOccupancy: () => ({
      total: 0,
      bySurface: {
        restEvents: 0,
        agentEvents: 0,
        generation: 0,
        artifactLibrary: 0,
        hostedEvents: 0,
        acpSse: 0,
        acpWs: 0,
      },
      byListener: { primary: 0, 'local-control': 0, 'remote-access': 0 },
    }),
    getRateLimiter: () => undefined,
  });
  register(app);
  return app;
}

describe('createHealthRoutes /health', () => {
  // 【補足】ワークスペースのランタイム差し替え（beginReplacement）が失敗して blocked 状態になったとき、
  // 深いプローブは部分的な集計値を返さず 503 degraded（reason: workspace_runtime_blocked）を
  // 返すことを検証する。監視側（k8s 等）がデーモンの異常を検知できるようにするための挙動。
  it('returns 503 degraded when a workspace entry is blocked', async () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    registry.beginReplacement(registry.primaryEntry, 'policy-2');
    registry.blockReplacement(registry.primaryEntry, 'apply failed');
    const app = makeApp(registry);

    const res = await request(app).get('/health?deep=1');

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: 'degraded',
      reason: 'workspace_runtime_blocked',
    });
  });

  // 【補足】同じ blocked 状態でも、クエリなしの浅いプローブは実行時状態を参照しないため 200 ok を返す
  // ことを検証する。高頻度の liveness probe を軽量に保つという設計意図（health.ts のコメント参照）の確認。
  it('returns 200 ok for a shallow probe regardless of entry state', async () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    registry.beginReplacement(registry.primaryEntry, 'policy-2');
    registry.blockReplacement(registry.primaryEntry, 'apply failed');
    const app = makeApp(registry);

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});
