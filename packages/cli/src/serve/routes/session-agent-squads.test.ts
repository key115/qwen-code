/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/serve/routes/session-agent-squads.ts の
// registerSessionAgentSquadRoutes() が登録するスクワッド（squad）CRUD ルート
// （GET/POST/PATCH/DELETE /workspaces/:workspace/agent/squads）を検証するユニットテスト。
// - 永続化層 packages/core/src/agents/session-agents/squad-store.ts はモックに差し替え、
//   ルートが「入力を正しく store に渡し、結果・エラーを正しい HTTP 応答に変換するか」だけを見る。
// - ワークスペース解決（../workspace-route-runtime.js）も簡易実装に差し替え、信頼/未信頼を切り替える。
// - 書き込み時のイベント発行は本物の getSessionAgentEventHub()（../session-agents/events.ts）を購読して確認する。
// - HTTP 呼び出しには supertest を使い、実ポートを開かずに Express アプリへ直接リクエストする。

import express from 'express';
import type { RequestHandler } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SessionAgentEventFrame } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { getSessionAgentEventHub } from '../session-agents/events.js';
import { registerSessionAgentSquadRoutes } from './session-agent-squads.js';

// 【補足】squad-store のモック関数群。vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて
// import より先に実行されるため、ファクトリから参照する変数は vi.hoisted() で同じく先に作っておく必要がある。
// vi.fn<(...args) => Promise<...>>() はジェネリクスで「非同期関数のモック」と型を指定している。
const store = vi.hoisted(() => ({
  listSquadViews: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  createSquad: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  updateSquad: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  retireSquad: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

// 【補足】importOriginal で本物のモジュールを読み込んで展開し、その上に store のモック関数を被せる
// 部分モック。SquadStoreError や isValidSquadId などモックしないエクスポートは本物が使われる
// （最後のテストで本物の SquadStoreError を投げ、ルート側のエラー変換を検証するため）。
vi.mock(
  '@qwen-code/qwen-code-core/agents/session-agents/squad-store.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/agents/session-agents/squad-store.js')
    >()),
    ...store,
  }),
);

// 【補足】ワークスペース解決ヘルパーの簡易版。本物は登録済みワークスペースの状態など多くを見るが、
// ここでは「URL の :workspace と一致するランタイムが無ければ 404」「trusted でなければ 403」だけを再現する。
vi.mock('../workspace-route-runtime.js', () => ({
  resolveWorkspaceRuntimeFromParam: (
    registry: WorkspaceRegistry,
    req: express.Request,
    res: express.Response,
  ) => {
    const runtime = registry
      .list()
      .find((candidate) => candidate.workspaceId === req.params['workspace']);
    if (!runtime) {
      res.status(404).json({ error: 'workspace_not_found' });
      return null;
    }
    return runtime;
  },
  requireTrustedWorkspaceRuntime: (
    runtime: WorkspaceRuntime,
    res: express.Response,
  ) => {
    if (runtime.trusted) return true;
    res.status(403).json({ code: 'untrusted_workspace' });
    return false;
  },
}));

const SQUAD_ID = 'sq_0f8fad5b-d9cb-469f-a165-70867728950e';
const BASE = '/workspaces/ws/agent/squads';
const CWD = '/work/squads-ws';

beforeEach(() => {
  vi.clearAllMocks();
});

// 【補足】テスト用の Express アプリを組み立てる。
// - enabled: isAgentCollaborationEnabledFor の戻り値（機能フラグ）。既定 true
// - trusted: ワークスペースが信頼済みか。既定 true
// - strictCalls: mutate({ strict: true }) が付いたルートが呼ばれたら "METHOD path" を記録する配列。
//   本物の mutate は認証ゲートだが、ここでは「書き込みルートが厳格ゲートを通っているか」を記録するだけで素通しする。
function setup(
  options: {
    enabled?: boolean;
    trusted?: boolean;
    strictCalls?: string[];
  } = {},
) {
  const runtime = {
    workspaceId: 'ws',
    workspaceCwd: CWD,
    trusted: options.trusted ?? true,
    bridge: {},
  } as unknown as WorkspaceRuntime;
  const registry = { list: () => [runtime] } as unknown as WorkspaceRegistry;
  const mutate =
    (opts?: { strict?: boolean }): RequestHandler =>
    (req, _res, next) => {
      if (opts?.strict) options.strictCalls?.push(`${req.method} ${req.path}`);
      next();
    };
  const app = express();
  app.use(express.json());
  registerSessionAgentSquadRoutes(app, {
    workspaceRegistry: registry,
    mutate,
    isAgentCollaborationEnabledFor: () => options.enabled ?? true,
  });
  return app;
}

// 【補足】このワークスペース（CWD）のイベントハブを購読し、type === 'changed' のフレームだけを
// 配列に溜めて返す。配列は参照で返すので、後続のリクエストで発行されたイベントもテスト内から見える。
function changedFrames(): SessionAgentEventFrame[] {
  const frames: SessionAgentEventFrame[] = [];
  getSessionAgentEventHub(CWD).subscribe((frame) => {
    if (frame.type === 'changed') frames.push(frame);
  });
  return frames;
}

describe('squad routes', () => {
  // 【補足】GET は store の listSquadViews(ワークスペースの cwd) の結果をそのまま { squads } で返すこと。
  it('lists squads as the store resolves them', async () => {
    store.listSquadViews.mockResolvedValue([{ id: SQUAD_ID, name: 'crew' }]);
    const response = await request(setup()).get(BASE);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ squads: [{ id: SQUAD_ID, name: 'crew' }] });
    expect(store.listSquadViews).toHaveBeenCalledWith(CWD);
  });

  // 【補足】セッションエージェント系ルートと同じゲートが掛かっていること:
  // 機能無効なら 404 agent_collaboration_disabled、未信頼ワークスペースなら 403。
  // どちらの場合も store には到達しない（データを読まない）ことまで確認する。
  it('is gated like the session-agent routes', async () => {
    expect((await request(setup({ enabled: false })).get(BASE)).body).toEqual({
      error: 'agent_collaboration_disabled',
    });
    expect((await request(setup({ trusted: false })).get(BASE)).status).toBe(
      403,
    );
    expect(store.listSquadViews).not.toHaveBeenCalled();
  });

  // 【補足】作成→更新→引退の一連の書き込みを検証する:
  // 1. POST は既知フィールドだけを store に渡し（extra は捨てる、未指定は undefined）201 を返す
  // 2. PATCH は送られたキーだけを渡す（null も「クリア」として渡す）
  // 3. DELETE は retireSquad を呼ぶ（物理削除ではなく引退）
  // さらに 3 つとも strict な mutate ゲートを通り、それぞれ changed/squads イベントを 1 回ずつ発行すること。
  it('creates, updates and retires under strict mutate, announcing each change', async () => {
    const strictCalls: string[] = [];
    const app = setup({ strictCalls });
    const frames = changedFrames();
    store.createSquad.mockResolvedValue({ id: SQUAD_ID, name: 'crew' });
    store.updateSquad.mockResolvedValue({ id: SQUAD_ID, name: 'crew2' });
    store.retireSquad.mockResolvedValue({ id: SQUAD_ID, retiredAt: 1 });

    const created = await request(app)
      .post(BASE)
      .send({
        name: 'crew',
        leaderAgentId: 'ag_lead',
        members: [{ agentId: 'ag_a', role: 'tests' }],
        extra: 'ignored',
      });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ squad: { id: SQUAD_ID, name: 'crew' } });
    expect(store.createSquad).toHaveBeenCalledWith(CWD, {
      name: 'crew',
      description: undefined,
      instructions: undefined,
      leaderAgentId: 'ag_lead',
      members: [{ agentId: 'ag_a', role: 'tests' }],
    });

    const patched = await request(app)
      .patch(`${BASE}/${SQUAD_ID}`)
      .send({ name: 'crew2', description: null });
    expect(patched.status).toBe(200);
    // Only the fields sent are passed on; null clears.
    // 送られたフィールドだけが store に渡される。null は値のクリアを意味する。
    expect(store.updateSquad).toHaveBeenCalledWith(CWD, SQUAD_ID, {
      name: 'crew2',
      description: null,
    });

    const retired = await request(app).delete(`${BASE}/${SQUAD_ID}`);
    expect(retired.status).toBe(200);
    expect(store.retireSquad).toHaveBeenCalledWith(CWD, SQUAD_ID);

    expect(strictCalls).toEqual([
      `POST ${BASE}`,
      `PATCH ${BASE}/${SQUAD_ID}`,
      `DELETE ${BASE}/${SQUAD_ID}`,
    ]);
    expect(frames).toEqual([
      { type: 'changed', scope: 'squads' },
      { type: 'changed', scope: 'squads' },
      { type: 'changed', scope: 'squads' },
    ]);
  });

  // 【補足】store が投げた SquadStoreError(status, code, message) が、そのまま HTTP ステータスと
  // { error: code, message } に変換されること。また形式不正なスクワッド ID（sq_ + UUID でない）は
  // store を呼ぶ前に 404 で弾かれること。動的 import で本物の SquadStoreError を取り出しているのは、
  // ルート側の instanceof 判定を通すために同じクラスのインスタンスが必要だから。
  it('maps store refusals to their status and code, and rejects bad ids', async () => {
    const { SquadStoreError } = await import(
      '@qwen-code/qwen-code-core/agents/session-agents/squad-store.js'
    );
    store.createSquad.mockRejectedValue(
      new SquadStoreError(409, 'name_taken', '"bob" is already taken.'),
    );
    const app = setup();
    const refused = await request(app)
      .post(BASE)
      .send({ name: 'bob', leaderAgentId: 'ag_lead' });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({
      error: 'name_taken',
      message: '"bob" is already taken.',
    });

    const badId = await request(app).patch(`${BASE}/not-a-squad`).send({});
    expect(badId.status).toBe(404);
    expect(store.updateSquad).not.toHaveBeenCalled();
  });
});
