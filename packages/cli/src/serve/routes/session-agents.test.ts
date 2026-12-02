/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/serve/routes/session-agents.ts が登録する
// セッション内マルチエージェント機能の HTTP ルートを検証するユニットテスト。
// - registerSessionAgentRoutes(): run スナップショット取得・@メンション投稿・取り消し/再試行/全停止・
//   権限応答・SSE（session-events）と、オーケストレーターの定期点検（起動/破棄）タイマー
// - registerSessionAgentSendRoute(): エージェントがチャットへ書き戻す session_send エンドポイント
//   （デーモンのベアラー認証の外側で、バインディングトークン＋ループバック限定で認証する）
// オーケストレーター（../session-agents/orchestrator.ts）はモックに置き換え、ルートが正しい引数で
// 呼び出し、結果や SessionAgentError を正しい HTTP 応答へ変換するかを見る。

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveSseAdmissionCaps,
  type SseAdmissionCaps,
} from '../daemon-status.js';
import { getSseOccupancy } from '../sse-occupancy.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  disposeSessionAgentOrchestrator,
  SessionAgentError,
} from '../session-agents/orchestrator.js';
import {
  registerSessionAgentRoutes,
  registerSessionAgentSendRoute,
  sessionSendPath,
} from './session-agents.js';

// 【補足】オーケストレーターのモック本体と、それを返す get/ensure 関数のモック。
// vi.mock() のファクトリは import より先に実行されるため、参照する値は vi.hoisted() で先に作る。
// - getOrchestrator: 既存のオーケストレーターだけを返す（無ければ undefined）。cancel や session_send が使う
// - ensureOrchestrator: 無ければ生成して返す。登録時・mention・retry などが使う
const { orchestrator, getOrchestrator, ensureOrchestrator } = vi.hoisted(() => {
  const orchestrator = {
    snapshot: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
    mention: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    cancel: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
    retry: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    stopAll: vi.fn<(...args: unknown[]) => Promise<string[]>>(),
    resolvePermission: vi.fn<(...args: unknown[]) => void>(),
    postFromAgent: vi.fn<(...args: unknown[]) => Promise<void>>(),
  };
  return {
    orchestrator,
    getOrchestrator: vi.fn<() => typeof orchestrator | undefined>(),
    ensureOrchestrator: vi.fn<(...args: unknown[]) => typeof orchestrator>(),
  };
});

// 【補足】部分モック: SessionAgentError など本物のエクスポートは残し（ルート側の instanceof 判定を
// 通すため）、オーケストレーターの取得・破棄関数だけを差し替える。dispose 系はスパイとして
// 呼び出し回数と理由（reason）を検証するのに使う。
vi.mock('../session-agents/orchestrator.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../session-agents/orchestrator.js')
  >()),
  getSessionAgentOrchestrator: getOrchestrator,
  ensureSessionAgentOrchestrator: ensureOrchestrator,
  disposeSessionAgentOrchestrator: vi.fn(async () => {}),
  disposeAllSessionAgentOrchestrators: vi.fn(async () => {}),
}));

// 【補足】ワークスペース解決ヘルパーの簡易版。:workspace に一致するランタイムが無ければ 404、
// trusted でなければ 403 という最小限の挙動だけを再現する。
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

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const BASE = `/workspaces/ws/agent/sessions/${SESSION}`;

// 【補足】テスト中に作ったアプリの一覧。registerSessionAgentRoutes() は登録時に setInterval の
// 定期点検タイマーを開始するため、afterEach で app.locals.stopSessionAgentOrchestrators() を呼んで
// タイマーを止め、テスト間でタイマーが漏れないようにする。
let apps: express.Application[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  getOrchestrator.mockReturnValue(orchestrator);
  ensureOrchestrator.mockReturnValue(orchestrator);
});

afterEach(() => {
  for (const app of apps) {
    (
      app.locals['stopSessionAgentOrchestrators'] as (() => void) | undefined
    )?.();
  }
  apps = [];
});

// 【補足】テスト用アプリの組み立て。本番の server.ts と同じ順序で、session_send ルートを
// express.json() より前に登録している（session_send は自前のトークン確認後に JSON 解析するため）。
// - enabled / trusted: 機能フラグとワークスペース信頼状態（既定はどちらも true）
// - caps: SSE 同時接続数の上限設定（SSE 受け入れテストで使用）
// - daemonLoopbackBaseUrl: エージェントが session_send に到達するためのループバック URL
// mutate は認証を検証しない素通しのミドルウェア。
function setup(
  options: {
    enabled?: boolean;
    trusted?: boolean;
    caps?: SseAdmissionCaps;
  } = {},
) {
  const runtime = {
    workspaceId: 'ws',
    workspaceCwd: '/work/ws',
    trusted: options.trusted ?? true,
    bridge: {},
  } as unknown as WorkspaceRuntime;
  const registry = { list: () => [runtime] } as unknown as WorkspaceRegistry;
  const enabled = () => options.enabled ?? true;
  const mutate: () => RequestHandler = () => (_req, _res, next) => next();
  const app = express();
  registerSessionAgentSendRoute(app, {
    workspaceRegistry: registry,
    isAgentCollaborationEnabledFor: enabled,
  });
  app.use(express.json());
  registerSessionAgentRoutes(app, {
    workspaceRegistry: registry,
    mutate,
    isAgentCollaborationEnabledFor: enabled,
    daemonLoopbackBaseUrl: () => 'http://127.0.0.1:4170/',
    sseAdmissionCaps: options.caps,
  });
  apps.push(app);
  return app;
}

describe('session agent routes', () => {
  // 【補足】GET .../runs がオーケストレーターの snapshot(sessionId) の結果を { frames } で返すこと。
  it('returns the run snapshot', async () => {
    orchestrator.snapshot.mockResolvedValue([{ type: 'run', runId: 'r1' }]);
    const res = await request(setup()).get(`${BASE}/runs`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ frames: [{ type: 'run', runId: 'r1' }] });
    expect(orchestrator.snapshot).toHaveBeenCalledWith(SESSION);
  });

  // 【補足】共通ゲートの確認: 機能無効は 404 agent_collaboration_disabled、未信頼は 403、
  // セッション ID が UUID 形式でなければ 400 invalid_session_id（ID はファイルパスにも使われるため厳格に検証）。
  it('refuses when collaboration is off, the workspace untrusted, or the id bad', async () => {
    expect(
      (await request(setup({ enabled: false })).get(`${BASE}/runs`)).body,
    ).toEqual({ error: 'agent_collaboration_disabled' });
    expect(
      (await request(setup({ trusted: false })).get(`${BASE}/runs`)).status,
    ).toBe(403);
    const bad = await request(setup()).get(
      '/workspaces/ws/agent/sessions/not-a-session/runs',
    );
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'invalid_session_id' });
  });

  // 【補足】@メンション投稿（POST .../mentions）の検証:
  // 1. 成功時は 202 Accepted（run は非同期で進むため）で、text と clientMessageId をそのまま渡す
  // 2. ensureOrchestrator に渡したオプションの sessionSendUrl() が、ループバック URL（末尾 `/` を除去）
  //    ＋ sessionSendPath() になること
  // 3. SessionAgentError は status / code / message に加え、details（ここでは unknown）を本文に展開すること
  it('posts a mention and maps orchestrator refusals', async () => {
    const app = setup();
    orchestrator.mention.mockResolvedValue({ recordId: 'rec-1', runs: [] });
    const ok = await request(app)
      .post(`${BASE}/mentions`)
      .send({ text: '@a hi', clientMessageId: 'm1' });
    expect(ok.status).toBe(202);
    expect(ok.body).toEqual({ recordId: 'rec-1', runs: [] });
    expect(orchestrator.mention).toHaveBeenCalledWith(SESSION, {
      text: '@a hi',
      clientMessageId: 'm1',
    });
    // The orchestrator handed to the route is told how to reach the
    // binding's `session_send` endpoint on loopback.
    // ルートに渡されたオーケストレーターには、バインディングの `session_send`
    // エンドポイントへループバック経由で到達する方法（URL）が伝えられている。
    // 【補足】mock.calls.at(-1)![0] は「最後の呼び出しの第 1 引数」。`!` は非 null アサーション。
    const options = ensureOrchestrator.mock.calls.at(-1)![0] as {
      sessionSendUrl(sessionId: string, agentId: string): string;
    };
    expect(options.sessionSendUrl(SESSION, 'ag_1')).toBe(
      `http://127.0.0.1:4170${sessionSendPath('ws', SESSION, 'ag_1')}`,
    );

    orchestrator.mention.mockRejectedValue(
      new SessionAgentError(400, 'no_agents_mentioned', 'No agents.', {
        unknown: ['x'],
      }),
    );
    const refused = await request(app)
      .post(`${BASE}/mentions`)
      .send({ text: 'hi', clientMessageId: 'm2' });
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({
      error: 'no_agents_mentioned',
      message: 'No agents.',
      unknown: ['x'],
    });
  });

  // 【補足】run 操作系ルートをまとめて検証する:
  // - cancel: 取り消せたら { cancelled: true }、対象 run が無ければ（false）404
  // - retry: 新しい run を 202 で返す。二重再試行などの SessionAgentError は 409 に変換
  // - stop: 停止した runId 一覧を { stopped } で返す
  // - permission: ユーザーの選択肢 optionId を resolvePermission に渡す。supertest はループバック
  //   （127.0.0.1）から接続するので fromLoopback: true になる
  // mockResolvedValueOnce は「次の 1 回だけ」この値を返す設定。
  it('cancels, retries, stops and answers permissions', async () => {
    const app = setup();
    orchestrator.cancel.mockResolvedValueOnce(true);
    expect((await request(app).post(`${BASE}/runs/r1/cancel`)).body).toEqual({
      cancelled: true,
    });
    orchestrator.cancel.mockResolvedValueOnce(false);
    expect((await request(app).post(`${BASE}/runs/r2/cancel`)).status).toBe(
      404,
    );

    orchestrator.retry.mockResolvedValueOnce({
      runId: 'r9',
      agentId: 'ag_1',
      status: 'queued',
    });
    const retried = await request(app).post(`${BASE}/runs/r1/retry`);
    expect(retried.status).toBe(202);
    expect(retried.body).toEqual({
      runId: 'r9',
      agentId: 'ag_1',
      status: 'queued',
    });
    expect(orchestrator.retry).toHaveBeenCalledWith(SESSION, 'r1');
    orchestrator.retry.mockRejectedValueOnce(
      new SessionAgentError(409, 'run_already_retried', 'Already.'),
    );
    const again = await request(app).post(`${BASE}/runs/r1/retry`);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: 'run_already_retried' });

    orchestrator.stopAll.mockResolvedValueOnce(['r1', 'r2']);
    expect((await request(app).post(`${BASE}/stop`)).body).toEqual({
      stopped: ['r1', 'r2'],
    });

    const vote = await request(app)
      .post(`${BASE}/runs/r1/permission/p1`)
      .send({ optionId: 'yes' });
    expect(vote.status).toBe(200);
    expect(orchestrator.resolvePermission).toHaveBeenCalledWith(
      SESSION,
      'r1',
      'p1',
      'yes',
      { fromLoopback: true },
    );
  });

  // 【補足】session_send（エージェント→チャットへの投稿）の認証を検証する:
  // 1. Authorization ヘッダーが無ければ 401 で、postFromAgent まで到達しない
  // 2. `Bearer <64 桁 16 進>` なら postFromAgent(session, agentId, token, text) が呼ばれ { sent: true }
  //    （トークン値の照合自体はオーケストレーター側が行う）
  // 3. run が動いていないなどの SessionAgentError は 409 に変換
  // 4. オーケストレーターが存在しない場合は、トークンを照合できないので 401 として扱う
  it('authenticates session_send by the binding token on loopback', async () => {
    const app = setup();
    const path = sessionSendPath('ws', SESSION, 'ag_1');
    const token = 'a'.repeat(64);

    const missing = await request(app).post(path).send({ text: 'hi' });
    expect(missing.status).toBe(401);
    expect(orchestrator.postFromAgent).not.toHaveBeenCalled();

    const sent = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'hi' });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ sent: true });
    expect(orchestrator.postFromAgent).toHaveBeenCalledWith(
      SESSION,
      'ag_1',
      token,
      'hi',
    );

    orchestrator.postFromAgent.mockRejectedValueOnce(
      new SessionAgentError(409, 'run_not_running', 'Not running.'),
    );
    const idle = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'hi' });
    expect(idle.status).toBe(409);
    expect(idle.body).toMatchObject({ error: 'run_not_running' });

    getOrchestrator.mockReturnValueOnce(undefined);
    const none = await request(app)
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'hi' });
    expect(none.status).toBe(401);
  });

  // 【補足】定期点検（5 秒間隔の teardownCheck）がオーケストレーターを破棄するとき、正しい理由を渡すこと:
  // 機能を無効化 → 'collaboration_disabled'、再有効化で再生成、未信頼化 → 'workspace_untrusted'。
  // 理由は中断された run に表示されるエラーになるため、区別が重要。
  // vi.useFakeTimers で setInterval だけを偽物にし、advanceTimersByTime で時間を進めて点検を即座に走らせる。
  it('tells the orchestrator why it is torn down', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let enabled = true;
      const runtime = {
        workspaceId: 'ws',
        workspaceCwd: '/work/ws',
        trusted: true,
        bridge: {},
      };
      const app = express();
      registerSessionAgentRoutes(app, {
        workspaceRegistry: {
          list: () => [runtime as unknown as WorkspaceRuntime],
        } as unknown as WorkspaceRegistry,
        mutate: () => (_req, _res, next) => next(),
        isAgentCollaborationEnabledFor: () => enabled,
      });
      apps.push(app);
      // Brought up at registration.
      // 登録時に（初回の点検で）起動されている。
      expect(ensureOrchestrator).toHaveBeenCalledTimes(1);

      enabled = false;
      vi.advanceTimersByTime(5_000);
      expect(disposeSessionAgentOrchestrator).toHaveBeenCalledTimes(1);
      expect(disposeSessionAgentOrchestrator).toHaveBeenCalledWith(
        '/work/ws',
        'collaboration_disabled',
      );

      enabled = true;
      vi.advanceTimersByTime(5_000);
      expect(ensureOrchestrator).toHaveBeenCalledTimes(2);
      runtime.trusted = false;
      vi.advanceTimersByTime(5_000);
      expect(disposeSessionAgentOrchestrator).toHaveBeenCalledTimes(2);
      expect(disposeSessionAgentOrchestrator).toHaveBeenLastCalledWith(
        '/work/ws',
        'workspace_untrusted',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】機能をオプトアウト（collaboration_disabled）したときは、エージェント用の隠しセッション
  // （sourceType: 'agent'）を cancel → close し、人間が使う通常のチャットセッション（'default'）は閉じないこと。
  // 破棄は非同期（void で投げっぱなし）なので、setImmediate を 1 回待ってマイクロタスクを流してから検証する。
  it("closes the agents' hidden sessions when collaboration is turned off", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let enabled = true;
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [
          { sessionId: 'agent-session', sourceType: 'agent' },
          { sessionId: 'chat-session', sourceType: 'default' },
        ]),
        cancelSession: vi.fn(async () => {}),
        closeSession: vi.fn(async () => {}),
      };
      const runtime = {
        workspaceId: 'ws',
        workspaceCwd: '/work/ws',
        trusted: true,
        bridge,
      };
      const app = express();
      registerSessionAgentRoutes(app, {
        workspaceRegistry: {
          list: () => [runtime as unknown as WorkspaceRuntime],
        } as unknown as WorkspaceRegistry,
        mutate: () => (_req, _res, next) => next(),
        isAgentCollaborationEnabledFor: () => enabled,
      });
      apps.push(app);

      enabled = false;
      vi.advanceTimersByTime(5_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(bridge.cancelSession).toHaveBeenCalledWith('agent-session');
      expect(bridge.closeSession).toHaveBeenCalledWith('agent-session');
      expect(bridge.closeSession).not.toHaveBeenCalledWith('chat-session');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】オプトアウト以外の理由（ここでは未信頼化）で停止した場合は、オーケストレーターは破棄するが
  // エージェントセッションは閉じないこと（前のテストとの対比）。
  it('leaves the agent sessions alone when agents stop for any other reason', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [
          { sessionId: 'agent-session', sourceType: 'agent' },
        ]),
        cancelSession: vi.fn(async () => {}),
        closeSession: vi.fn(async () => {}),
      };
      const runtime = {
        workspaceId: 'ws',
        workspaceCwd: '/work/ws-untrusted',
        trusted: true,
        bridge,
      };
      const app = express();
      registerSessionAgentRoutes(app, {
        workspaceRegistry: {
          list: () => [runtime as unknown as WorkspaceRuntime],
        } as unknown as WorkspaceRegistry,
        mutate: () => (_req, _res, next) => next(),
        isAgentCollaborationEnabledFor: () => true,
      });
      apps.push(app);

      // Torn down for a reason other than opting out: sessions a person may
      // still reach are not the agents' to close.
      // オプトアウト以外の理由で停止した場合: 人がまだ到達しうるセッションは、
      // エージェント側が閉じてよいものではない。
      runtime.trusted = false;
      vi.advanceTimersByTime(5_000);
      await new Promise((resolve) => setImmediate(resolve));

      expect(disposeSessionAgentOrchestrator).toHaveBeenCalledWith(
        '/work/ws-untrusted',
        'workspace_untrusted',
      );
      expect(bridge.cancelSession).not.toHaveBeenCalled();
      expect(bridge.closeSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】SSE（Server-Sent Events）の同時接続数制限の検証。エージェントイベントのストリームも
// デーモン全体で共有する SSE 上限（../daemon-status.ts の resolveSseAdmissionCaps）に数えられること。
// SSE は応答が終わらない長時間接続なので supertest ではなく実際に HTTP サーバーをランダムポート（0）で
// 起動し、fetch で接続する。
describe('session-events SSE admission (issue #17554)', () => {
  // 【補足】手順:
  // 1. 上限 1 で 1 本目を接続 → 200 text/event-stream、占有数（getSseOccupancy の agentEvents）が +1
  // 2. 2 本目 → 503 + Retry-After: 5 と、上限超過を説明する JSON
  // 3. finally で AbortController により接続を切り、サーバーを閉じる
  // 4. 切断後に占有数が元に戻る（カウントが漏れない）ことを vi.waitFor でポーリング確認
  it('counts the agent event stream and refuses at the shared cap', async () => {
    const app = setup({
      caps: resolveSseAdmissionCaps({
        maxConnections: 10,
        maxSseConnections: 1,
      }),
    });
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/workspaces/ws/agent/session-events?sessionId=${SESSION}`;
    const before = getSseOccupancy();
    const controller = new AbortController();
    try {
      const first = await fetch(url, { signal: controller.signal });
      expect(first.status).toBe(200);
      expect(first.headers.get('content-type')).toContain('text/event-stream');
      await vi.waitFor(
        () => {
          expect(getSseOccupancy().bySurface.agentEvents).toBe(
            before.bySurface.agentEvents + 1,
          );
        },
        { timeout: 5_000 },
      );

      const second = await fetch(url, { signal: controller.signal });
      expect(second.status).toBe(503);
      expect(second.headers.get('retry-after')).toBe('5');
      expect(await second.json()).toEqual({
        error:
          'Daemon SSE connection limit reached (1/1). ' +
          'Retry after the Retry-After interval.',
        code: 'sse_connection_limit_exceeded',
        limit: 1,
        active: 1,
        scope: 'daemon',
      });
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total);
      },
      { timeout: 5_000 },
    );
  });
});
