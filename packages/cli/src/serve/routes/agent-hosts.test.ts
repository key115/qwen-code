/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { getSessionAgentEventHub } from '../session-agents/events.js';
import { createRateLimiter, type RateLimiterInstance } from '../rate-limit.js';
import { AgentHostReplacementProgramError } from '@qwen-code/qwen-code-core/agents/workspace-agents/store.js';
import {
  readAwaitedPermissions,
  readHostAck,
  readHostEvent,
  readHostTurnResult,
  registerAgentHostTransportRoutes,
} from './agent-hosts.js';

// 【補足】このファイルの役割: packages/cli/src/serve/routes/agent-hosts.ts の registerAgentHostTransportRoutes() が登録する
// Agent Host プロトコル v2 のコーディネーター側ルート（/agent-hosts/enroll と /agent-hosts/<workspace>/<hostId>/...）のテスト。
// Host（リモートの qwen serve）は外向き HTTP で次のルートを叩く:
//   enroll（初回登録）/ heartbeat（在席・プログラム検出・リース更新・権限判断の受け取り）/ pickup（作業のロングポーリング）/
//   events（イベントバッチ送信）/ result（ターン結果送信）/ decisions（権限判断のロングポーリング）
// コアのストア（認証・登録・ハートビート）とセッションエージェント・オーケストレーター（作業キュー）はモックし、
// ルートの認証・検証・変換・レート制限・ロングポーリングの起床（wake）だけを検証する。
// 後半では入力検証ヘルパー（readHostEvent / readHostTurnResult / readHostAck / readAwaitedPermissions）も単体で検証する。
// 本番での登録元は packages/cli/src/serve/server.ts の registerAgentHostTransportRoutes() 呼び出し。

// 【補足】vi.mock から参照するモック群を vi.hoisted() で作る。orchestrator はオーケストレーターの偽オブジェクトで、
// pickupForHost（作業割り当て）・renewLease（リース更新）・acceptHostEvents（イベント受理）・completeHostTurn（結果受理）・
// decisionsForHost（権限判断の取得）・releaseHostAssignment（割り当ての返却）を個別に制御できる。
// vi.fn<(...args: unknown[]) => ...>() はジェネリクスでモック関数の型（シグネチャ）を指定する書き方。
const {
  heartbeat,
  authenticate,
  enroll,
  orchestrator,
  getOrchestrator,
  ensure,
} = vi.hoisted(() => {
  const orchestrator = {
    pickupForHost: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    renewLease: vi.fn<(...args: unknown[]) => { ok: boolean }>(),
    acceptHostEvents: vi.fn<(...args: unknown[]) => unknown>(),
    completeHostTurn: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    decisionsForHost: vi.fn<(...args: unknown[]) => unknown[]>(),
    releaseHostAssignment: vi.fn<(...args: unknown[]) => boolean>(),
    ready: vi.fn(async () => {}),
  };
  return {
    heartbeat: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    authenticate: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    enroll: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    orchestrator,
    getOrchestrator: vi.fn<() => typeof orchestrator | undefined>(),
    ensure: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
  };
});

// 【補足】コアのストアは importOriginal() で本物を読み込み、認証・ハートビート・登録の 3 関数だけを差し替える
// （AgentHostReplacementProgramError などのエラークラスは本物を使いたいため）。
vi.mock(
  '@qwen-code/qwen-code-core/agents/workspace-agents/store.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/agents/workspace-agents/store.js')
    >()),
    authenticateAgentHost: authenticate,
    heartbeatAgentHost: heartbeat,
    enrollAgentHost: enroll,
  }),
);
vi.mock('../session-agents/orchestrator.js', () => ({
  getSessionAgentOrchestrator: getOrchestrator,
}));
// The session-agent routes are not registered here, so there is no factory
// to create an orchestrator on demand; lookups fall back to the mock above.
// ここではセッションエージェントのルートを登録しないので、オーケストレーターを必要に応じて作るファクトリーは無い。
// 検索は上のモック（getSessionAgentOrchestrator）にフォールバックする。
vi.mock('./session-agents.js', () => ({
  ensureSessionAgentOrchestratorForRuntime: () => undefined,
}));
vi.mock('../agent-host-program-agents.js', () => ({
  createHostProgramAgentEnsurer: () => ensure,
}));

// 【補足】SECRET は Host 認証ヘッダー（`AgentHost <secret>`）に使う 32 文字の秘密。
// V2_HOST は認証済み Host のレコード例で、qwen・claude が利用可能、codex は未インストール、プロトコル v2。
const SECRET = 'a'.repeat(32);
const V2_HOST = {
  id: 'host',
  name: 'mac',
  workspaceCwd: '/remote',
  providers: ['qwen', 'claude'],
  programs: [
    { program: 'qwen', available: true },
    { program: 'claude', available: true, version: '2.1.0' },
    { program: 'codex', available: false, reason: 'not installed' },
  ],
  protocol: 2,
  createdAt: 1,
};

// 【補足】各テストの前にモックを初期化し、既定では「認証成功（V2_HOST）・オーケストレーターあり・
// 権限判断なし・自動作成エージェントなし」の状態にする。
beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps queued `mockResolvedValueOnce` values; a test that
  // left some would hand them to the next test's first call.
  // clearAllMocks はキューに積まれた `mockResolvedValueOnce` の値を残してしまう。消費されずに残ったテストがあると、
  // 次のテストの最初の呼び出しにその値が渡ってしまうため、オーケストレーターのモックは mockReset で完全に初期化する。
  for (const fn of Object.values(orchestrator)) fn.mockReset();
  authenticate.mockResolvedValue(V2_HOST);
  getOrchestrator.mockReturnValue(orchestrator);
  orchestrator.decisionsForHost.mockReturnValue([]);
  ensure.mockResolvedValue([]);
});

// 【補足】トランスポートルートを登録した express アプリと、各ルートへの POST ヘルパーを返すテスト用ファクトリー。
// - initiallyEnabled: ワークスペースの連携（collaboration）機能が有効か。disable() で途中から無効にできる
// - trusted: ワークスペースが信頼済みか
// - limiters: 一般のレートリミッター（認証前の送信元単位）と Host 単位のレートリミッター
// remove() はレジストリからワークスペースを消す（一覧が空になる）。post() は hostId を変えて別 Host を装える。
function setup(
  initiallyEnabled = true,
  trusted = true,
  limiters: {
    rateLimiter?: RateLimiterInstance;
    hostRateLimiter?: RateLimiterInstance;
  } = {},
) {
  const runtime = {
    workspaceId: 'workspace',
    workspaceCwd: '/work/selected',
    primary: false,
    trusted,
  } as WorkspaceRuntime;
  let active = true;
  let enabled = initiallyEnabled;
  const registry = {
    list: () => (active ? [runtime] : []),
  } as unknown as WorkspaceRegistry;
  const app = express();
  registerAgentHostTransportRoutes(
    app,
    registry,
    limiters.rateLimiter,
    () => enabled,
    limiters.hostRateLimiter,
  );
  const post = (route: string, input: unknown, hostId = 'host') =>
    request(app)
      .post(`/agent-hosts/workspace/${hostId}/${route}`)
      .set('Authorization', `AgentHost ${SECRET}`)
      .send(input as object);
  return {
    disable: () => {
      enabled = false;
    },
    remove: () => {
      active = false;
    },
    poll: (waitMs = 1_000) => post('pickup', { waitMs }),
    beat: (input: Record<string, unknown>) => post('heartbeat', input),
    events: (input: Record<string, unknown>) => post('events', input),
    result: (input: Record<string, unknown>) => post('result', input),
    decisions: (input: Record<string, unknown>) => post('decisions', input),
    post,
    app,
  };
}

// 【補足】全ティア（prompt / mutation / read）を「60 秒あたり max 回」にした本物のレートリミッターを作る。
// テスト後は dispose() でタイマーを止める必要がある。
function limiter(max: number): RateLimiterInstance {
  const tier = { windowMs: 60_000, max };
  return createRateLimiter({
    tiers: { prompt: tier, mutation: tier, read: tier },
    hostname: '127.0.0.1',
  });
}

// 【補足】作業割り当てのリース（lease: 一定期間の作業所有権）を識別する 4 つ組。attempt は同じ run の再試行回数。
const LEASE = {
  sessionId: 'session-1',
  runId: 'run-1',
  attempt: 1,
  leaseId: 'lease-1',
};

// 【補足】POST /agent-hosts/enroll（Host の初回登録）のテスト群。
describe('enrollment', () => {
  const ENROLLMENT = {
    workspaceId: 'workspace',
    token: 'join-token',
    name: 'mac',
    workspaceCwd: '/remote',
    providers: ['qwen'],
  };

  // 【補足】Host が自分で生成・保存した秘密（secret）を送る新しい Host と、秘密を送らない古い Host の両方で、
  // 入力がそのままストアの enrollAgentHost() に渡され 201 になることを検証する（後方互換性）。
  it.each([
    ['the secret the Host saved', { secret: 'p'.repeat(43) }],
    ['no secret, from an older Host', {}],
  ])('passes on %s', async (_label, extra) => {
    enroll.mockResolvedValue({ host: { id: 'host' }, secret: 'p'.repeat(43) });

    const response = await request(setup().app)
      .post('/agent-hosts/enroll')
      .send({ ...ENROLLMENT, ...extra });

    expect(response.status).toBe(201);
    expect(enroll).toHaveBeenCalledWith('/work/selected', {
      token: 'join-token',
      name: 'mac',
      workspaceCwd: '/remote',
      providers: ['qwen'],
      ...extra,
    });
  });

  // 【補足】登録失敗の種類ごとに、HTTP ステータスと応答文を対応付ける表駆動テスト:
  // - 秘密が既に登録済み → 409（Host は新しい秘密を作り直せる）
  // - ストアが登録を拒否（無効/期限切れトークン）→ 401 で汎用文
  // - ストアがロック中（ELOCKED）→ 503「再試行して」（Host は秘密を保持したまま再試行）
  // - その他のストア障害 → 503 で同じ汎用文（内部パス /secret/path を漏らさない）
  it.each([
    [
      'a Replace whose secret is enrolled, so the Host can make a new one',
      new Error('This Agent Host secret is already enrolled.'),
      409,
      'This Agent Host secret is already enrolled.',
    ],
    [
      'an enrollment the store refused',
      Object.assign(
        new Error('Invalid or expired Agent Host enrollment token.'),
        { enrollmentRefused: true },
      ),
      401,
      'Agent Host enrollment refused.',
    ],
    [
      'a busy store, so the Host keeps its secret',
      Object.assign(new Error('Lock file is already being held'), {
        code: 'ELOCKED',
      }),
      503,
      'Agent Host enrollment did not complete; retry.',
    ],
    [
      'a failing store, without naming it',
      new Error('ENOENT: /secret/path'),
      503,
      'Agent Host enrollment did not complete; retry.',
    ],
  ])('says so for %s', async (_label, failure, status, error) => {
    enroll.mockRejectedValue(failure);

    const response = await request(setup().app)
      .post('/agent-hosts/enroll')
      .send({ ...ENROLLMENT, secret: 'p'.repeat(43) });

    expect(response.status).toBe(status);
    expect(response.body).toEqual({ error });
  });

  // 【補足】secret が文字列でない入力は、ストアに届く前に 400 で弾く（入力検証）。
  it('refuses a secret that is not a string before reaching the store', async () => {
    const response = await request(setup().app)
      .post('/agent-hosts/enroll')
      .send({ ...ENROLLMENT, secret: 42 });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'Invalid Agent Host enrollment.' });
    expect(enroll).not.toHaveBeenCalled();
  });

  // 【補足】置き換え（replacement）登録で、固定（pinned）エージェントが必要とするプログラムを新 Host が持たない場合の応答。
  // 秘密が未登録（unenrolled=true）なら 401 + detail、登録済みなら 409。どちらもメッセージにエージェント ID が含まれる。
  it.each([true, false])(
    'reports incompatible replacement safely (unenrolled secret=%s)',
    async (unenrolled) => {
      const failure = new AgentHostReplacementProgramError(
        ['ag_pinned'],
        unenrolled,
      );
      enroll.mockRejectedValue(failure);

      const response = await request(setup().app)
        .post('/agent-hosts/enroll')
        .send({ ...ENROLLMENT, secret: 'p'.repeat(43) });

      expect(enroll).toHaveBeenCalledWith('/work/selected', expect.any(Object));
      expect(response.status).toBe(unenrolled ? 401 : 409);
      expect(response.body).toEqual(
        unenrolled
          ? { error: 'Agent Host enrollment refused.', detail: failure.message }
          : { error: failure.message },
      );
      expect(failure.message).toContain('ag_pinned');
    },
  );
});

// 【補足】ハートビートの正常系: プログラム検出結果などをストアに渡し、Host が申告した実行中 run ごとにリースを更新し
// （1 本目は成功、2 本目は失敗）、その結果と保留中の権限判断（decisions）を返す。
// さらに、Host のプログラムに応じたエージェントの自動作成（ensure）が呼ばれることも確認する。
it('stores the probe, renews the listed leases and returns decisions on heartbeat', async () => {
  heartbeat.mockResolvedValue(V2_HOST);
  orchestrator.renewLease
    .mockReturnValueOnce({ ok: true })
    .mockReturnValueOnce({ ok: false });
  const decision = {
    runId: 'run-1',
    attempt: 1,
    requestId: 'p1',
    optionId: 'allow',
  };
  orchestrator.decisionsForHost.mockReturnValue([decision]);

  const response = await setup().beat({
    workspaceCwd: '/remote',
    protocol: 2,
    providers: ['qwen', 'claude'],
    programs: V2_HOST.programs,
    enrollmentToken: 'fresh-token',
    runs: [
      { runId: 'run-1', attempt: 1, leaseId: 'lease-1' },
      { runId: 'run-2', attempt: 3, leaseId: 'lease-2' },
    ],
  });

  expect(response.status).toBe(200);
  expect(heartbeat).toHaveBeenCalledWith('/work/selected', 'host', SECRET, {
    workspaceCwd: '/remote',
    providers: ['qwen', 'claude'],
    enrollmentToken: 'fresh-token',
    programs: V2_HOST.programs,
    protocol: 2,
  });
  expect(orchestrator.renewLease).toHaveBeenNthCalledWith(
    1,
    'host',
    'run-1',
    1,
    'lease-1',
  );
  expect(response.body.leases).toEqual([
    { runId: 'run-1', ok: true },
    { runId: 'run-2', ok: false },
  ]);
  expect(response.body.decisions).toEqual([decision]);
  expect(ensure).toHaveBeenCalledWith('/work/selected', V2_HOST);
});

// 【補足】ワークスペースにオーケストレーターが無い（作業キューが存在しない）場合、申告されたリースはすべて失効扱いにする。
it('reports every lease lost when the workspace has no orchestrator', async () => {
  heartbeat.mockResolvedValue(V2_HOST);
  getOrchestrator.mockReturnValue(undefined);

  const response = await setup().beat({
    workspaceCwd: '/remote',
    protocol: 2,
    providers: ['qwen'],
    runs: [{ runId: 'run-1', attempt: 1, leaseId: 'lease-1' }],
  });

  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    leases: [{ runId: 'run-1', ok: false }],
    decisions: [],
  });
});

// 【補足】ハートビートでエージェントが自動作成されたら、ワークスペースのイベントハブに
// { type: 'changed', scope: 'agents' } を流し、WebShell などの購読側に一覧の再取得を促すことを検証する。
it('announces auto-created agents on the workspace event stream', async () => {
  heartbeat.mockResolvedValue(V2_HOST);
  ensure.mockResolvedValue([{ id: 'ag_1', name: 'claude-mac' }]);
  const frames: unknown[] = [];
  const unsubscribe = getSessionAgentEventHub('/work/selected').subscribe(
    (frame) => frames.push(frame),
  );
  try {
    await setup().beat({
      workspaceCwd: '/remote',
      protocol: 2,
      providers: ['qwen'],
    });
    expect(frames).toContainEqual({ type: 'changed', scope: 'agents' });
  } finally {
    unsubscribe();
  }
});

// 【補足】プロトコル番号を送らない v1 Host のハートビートは 426（Upgrade Required）でアップグレードを促し、
// 在席記録もエージェント自動作成も行わないことを検証する。
it('refuses a v1 Host heartbeat with an upgrade notice and never records it', async () => {
  heartbeat.mockResolvedValue({ ...V2_HOST, protocol: undefined });

  const response = await setup().beat({
    workspaceCwd: '/remote',
    providers: ['Qwen Code ACP'],
  });

  // Not 401: a v1 Host deletes its credential on that.
  // 401 にはしない: v1 Host は 401 を受けると自分の資格情報を削除してしまうため。
  expect(response.status).toBe(426);
  expect(response.body.error).toMatch(/protocol 2.*speaks 1.*Upgrade/);
  // Its presence is not refreshed, so the roster shows it offline.
  // 在席情報は更新しないので、一覧（roster）ではオフラインと表示される。
  expect(heartbeat).not.toHaveBeenCalled();
  expect(ensure).not.toHaveBeenCalled();
});

// 【補足】未知のプログラム（vim）を含むプログラム検出結果は不正として 400 で拒否し、ストアには渡さない。
it('rejects a malformed program probe', async () => {
  const response = await setup().beat({
    workspaceCwd: '/remote',
    protocol: 2,
    providers: ['qwen'],
    programs: [{ program: 'vim', available: true }],
  });

  expect(response.status).toBe(400);
  expect(heartbeat).not.toHaveBeenCalled();
});

// 【補足】連携機能が無効なワークスペースでは pickup を 404 で拒否し、作業キューに触れないことを検証する。
it('does not expose host work for a collaboration-disabled workspace', async () => {
  const response = await setup(false).poll();

  expect(response.status).toBe(404);
  // Byte-identical to the unknown-workspace answer, so a caller cannot tell
  // which workspaces exist.
  // 存在しないワークスペースへの応答とバイト単位で同一にして、呼び出し元がどのワークスペースが存在するかを
  // 見分けられないようにしている（情報漏えい対策）。
  expect(response.body).toEqual({ error: 'Workspace not found.' });
  expect(orchestrator.pickupForHost).not.toHaveBeenCalled();
});

// 【補足】pickup の正常系: Host が提供できるプログラム（qwen, claude）を条件に作業を受け取り、そのまま返す。
it('hands a v2 assignment only to a v2 Host, for the programs it offers', async () => {
  const assignment = { protocol: 2, ...LEASE, program: 'claude' };
  orchestrator.pickupForHost.mockResolvedValue(assignment);

  const response = await setup().poll();

  expect(response.status).toBe(200);
  expect(response.body).toEqual({ assignment });
  expect(orchestrator.pickupForHost).toHaveBeenCalledWith('host', [
    'qwen',
    'claude',
  ]);
});

// 【補足】旧プロトコル v1 の Host には作業を渡さず、204（中身なし）を返す。オーケストレーターにも問い合わせない。
it('never hands work to a v1 Host', async () => {
  authenticate.mockResolvedValue({
    ...V2_HOST,
    protocol: undefined,
    programs: undefined,
    providers: ['Qwen Code ACP'],
  });

  const response = await setup().poll(0);

  expect(response.status).toBe(204);
  expect(orchestrator.pickupForHost).not.toHaveBeenCalled();
});

// 【補足】ロングポーリングの起床（wake）を検証する。pickup は作業が無いと 500ms のバックオフ待ちを挟んで再検索するが、
// イベントハブに 'queued' の run イベントが流れたら待ちを打ち切って即座に再検索する。
// 手順: 2 回空振りさせる → バックオフ待ちに入るまで 50ms 待つ → イベント発行 → 300ms 未満で 3 回目の検索と応答があること。
it('wakes an idle pickup poll when a run is queued', async () => {
  orchestrator.pickupForHost
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValue({ protocol: 2, ...LEASE, program: 'qwen' });
  // supertest only sends once awaited; start it now.
  // supertest は await（または then）されて初めて送信するので、ここで .then() を付けて今すぐ送信を開始させる。
  const response = setup()
    .poll(20_000)
    .then((answer) => answer);
  await vi.waitFor(() =>
    expect(orchestrator.pickupForHost).toHaveBeenCalledTimes(2),
  );
  // Let the poll arm its 500 ms backoff wait.
  // ポーリングが 500ms のバックオフ待ちに入るのを待つ。
  await new Promise((resolve) => setTimeout(resolve, 50));
  const published = Date.now();
  getSessionAgentEventHub('/work/selected').publish({
    type: 'run',
    sessionId: 'session-1',
    runId: 'run-9',
    author: { agentId: 'ag', name: 'claude-mac' },
    status: 'queued',
    activityAt: Date.now(),
  });

  expect((await response).status).toBe(200);
  expect(orchestrator.pickupForHost).toHaveBeenCalledTimes(3);
  // Well inside the ~450 ms left on the backoff timer.
  // バックオフタイマーの残り約 450ms より十分短い（＝タイマー満了ではなくイベントで起床した）。
  expect(Date.now() - published).toBeLessThan(300);
});

// 【補足】ロングポーリング中に連携機能が無効化されたら、待機を打ち切って 404 を返すことを検証する。
it('stops polling when collaboration is disabled', async () => {
  const { poll, disable } = setup();
  orchestrator.pickupForHost.mockResolvedValue(undefined);
  const response = poll().then((answer) => answer);
  await vi.waitFor(() =>
    expect(orchestrator.pickupForHost).toHaveBeenCalledOnce(),
  );
  disable();

  expect((await response).status).toBe(404);
});

// 【補足】ロングポーリング中に Host の資格情報が失効（再認証で undefined）したら、401 で打ち切る。
// ロングポーリングの間も定期的に再認証していることの検証。
it('stops an open pickup poll when the Host credential is revoked', async () => {
  const { poll } = setup();
  orchestrator.pickupForHost.mockResolvedValue(undefined);
  const response = poll().then((answer) => answer);
  await vi.waitFor(() =>
    expect(orchestrator.pickupForHost).toHaveBeenCalledOnce(),
  );
  authenticate.mockResolvedValue(undefined);

  const answer = await response;
  expect(answer.status).toBe(401);
  expect(answer.body).toEqual({ error: 'Invalid Agent Host credential.' });
});

// 【補足】作業の検索で例外が起きたら、再試行可能な 503 を返し、内部パス（/private...）は応答に含めない。
it('answers a failing pickup scan as retryable 503 without detail', async () => {
  orchestrator.pickupForHost.mockRejectedValue(
    new Error('/private/coordinator/path is broken'),
  );

  const response = await setup().poll(0);

  expect(response.status).toBe(503);
  expect(JSON.stringify(response.body)).not.toContain('/private');
});

// 【補足】イベントバッチ（テキスト差分 text_delta や権限要求 permission_request）をオーケストレーターに渡し、
// その結果（リース期限 leaseExpiresAt）と保留中の権限判断をまとめて返すことを検証する。
it('folds a valid event batch and returns pending decisions', async () => {
  orchestrator.acceptHostEvents.mockReturnValue({
    ok: true,
    leaseExpiresAt: 99,
  });
  const decision = {
    runId: 'run-1',
    attempt: 1,
    requestId: 'p1',
    optionId: 'allow',
  };
  orchestrator.decisionsForHost.mockReturnValue([decision]);
  const batch = {
    ...LEASE,
    sequence: 1,
    events: [
      { type: 'text_delta', text: 'hello' },
      {
        type: 'permission_request',
        prompt: {
          requestId: 'p1',
          title: 'Run ls',
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      },
    ],
  };

  const response = await setup().events(batch);

  expect(response.status).toBe(200);
  expect(response.body).toEqual({
    ok: true,
    leaseExpiresAt: 99,
    decisions: [decision],
  });
  expect(orchestrator.acceptHostEvents).toHaveBeenCalledWith('host', batch);
});

// 【補足】リースが一致しない（古い Host・別 attempt からの送信）イベントは 409 で拒否する。
it('answers a stale lease on events with 409', async () => {
  orchestrator.acceptHostEvents.mockReturnValue({
    ok: false,
    reason: 'lease_mismatch',
  });

  const response = await setup().events({ ...LEASE, sequence: 2, events: [] });

  expect(response.status).toBe(409);
  expect(response.body).toEqual({ error: 'lease_mismatch' });
});

// 【補足】未知のイベント種別（shell など）を含むバッチは丸ごと 400 で拒否する。リモートから任意の操作を注入させないため。
it('refuses a batch carrying an unknown event', async () => {
  const response = await setup().events({
    ...LEASE,
    sequence: 1,
    events: [{ type: 'shell', command: 'rm -rf /' }],
  });

  expect(response.status).toBe(400);
  expect(orchestrator.acceptHostEvents).not.toHaveBeenCalled();
});

// 【補足】ターン結果（Claude などネイティブ CLI のセッション ID やトークン数を含む）をそのままオーケストレーターに渡す。
it('completes a turn with the native session id', async () => {
  orchestrator.completeHostTurn.mockResolvedValue({ ok: true });
  const input = {
    ...LEASE,
    result: {
      status: 'completed',
      outputText: 'done',
      nativeSessionId: 'claude-session-1',
      totalTokens: 12,
    },
  };

  const response = await setup().result(input);

  expect(response.status).toBe(200);
  expect(orchestrator.completeHostTurn).toHaveBeenCalledWith('host', input);
});

// 【補足】結果の受理が拒否された（未知の run）場合は 409、内部エラーなら 503（内部パスは隠す）。
it('answers a stale result with 409 and a failing one with 503', async () => {
  const { result } = setup();
  const input = {
    ...LEASE,
    result: { status: 'failed', outputText: '', error: 'boom' },
  };
  orchestrator.completeHostTurn.mockResolvedValueOnce({
    ok: false,
    reason: 'unknown_run',
  });
  expect((await result(input)).status).toBe(409);

  orchestrator.completeHostTurn.mockRejectedValueOnce(
    new Error('/private/path'),
  );
  const failed = await result(input);
  expect(failed.status).toBe(503);
  expect(JSON.stringify(failed.body)).not.toContain('/private');
});

// 【補足】未信頼ワークスペースでは 5 つのトランスポートルートすべてが成功せず、ストアにもオーケストレーターにも到達しない。
it('refuses untrusted workspaces on every transport route', async () => {
  const app = setup(true, false);
  const responses = await Promise.all([
    app.poll(0),
    app.beat({ workspaceCwd: '/remote', protocol: 2, providers: ['qwen'] }),
    app.events({ ...LEASE, sequence: 1, events: [] }),
    app.result({ ...LEASE, result: { status: 'completed', outputText: '' } }),
    app.decisions({ waitMs: 0, awaiting: [] }),
  ]);

  for (const response of responses) expect(response.status).not.toBe(200);
  expect(heartbeat).not.toHaveBeenCalled();
  expect(orchestrator.pickupForHost).not.toHaveBeenCalled();
  expect(orchestrator.acceptHostEvents).not.toHaveBeenCalled();
  expect(orchestrator.completeHostTurn).not.toHaveBeenCalled();
  expect(orchestrator.decisionsForHost).not.toHaveBeenCalled();
});

// 【補足】ハートビートに置き換え用トークンが付いていた場合、ハートビートで消費せず 409 で「enroll で登録し直す必要がある」と伝える。
it('directs a valid replacement token to enrollment instead of consuming it as a heartbeat', async () => {
  heartbeat.mockRejectedValue(
    new Error('Agent Host replacement requires enrollment.'),
  );

  const response = await setup().beat({
    workspaceCwd: '/remote',
    protocol: 2,
    providers: ['qwen'],
    enrollmentToken: 'replacement-token',
  });

  expect(response.status).toBe(409);
  expect(response.body).toEqual({
    error: 'Agent Host replacement requires enrollment.',
  });
});

// 【補足】readHostEvent / readHostTurnResult のフィールド単位の検証:
// 負のトークン数・空白のみの送信テキスト・不正なステップ状態（'done'）は undefined（不正）、
// エラー文は 4,096 文字に切り詰め、未完了の状態（'running'）の結果は不正として扱う。
it('validates Host events and results field by field', () => {
  expect(readHostEvent({ type: 'usage', totalTokens: 5 })).toEqual({
    type: 'usage',
    totalTokens: 5,
  });
  expect(readHostEvent({ type: 'usage', totalTokens: -1 })).toBeUndefined();
  expect(readHostEvent({ type: 'session_send', text: '   ' })).toBeUndefined();
  expect(
    readHostEvent({
      type: 'step',
      step: { id: 's', title: 'Read', status: 'done' },
    }),
  ).toBeUndefined();
  expect(
    readHostTurnResult({
      ...LEASE,
      result: {
        status: 'completed',
        outputText: 'x',
        error: 'e'.repeat(9_000),
      },
    })?.result.error,
  ).toHaveLength(4_096);
  expect(
    readHostTurnResult({
      ...LEASE,
      result: { status: 'running', outputText: '' },
    }),
  ).toBeUndefined();
});

// 【補足】表示用テキストが長すぎる場合はイベントを拒否せずに切り詰める（タイトル 1,200 / 入力プレビュー 16,384 /
// 選択肢名 256 文字）。一方、型が違うなど構造が不正なイベントは引き続き拒否する。
it('clips over-long display text instead of refusing the event', () => {
  // A qwen shell permission's title is the raw command; refusing it would
  // drop the whole batch and leave the turn waiting on an unasked question.
  // qwen のシェル実行の権限要求では、タイトルが生のコマンド文字列そのものになる。これを拒否するとバッチ全体が
  // 捨てられ、ターンは誰にも尋ねられていない質問を待ち続けることになる。
  const event = readHostEvent({
    type: 'permission_request',
    prompt: {
      requestId: 'p',
      title: 'x'.repeat(5_000),
      inputPreview: 'i'.repeat(20_000),
      options: [{ optionId: 'a', name: 'n'.repeat(500), kind: 'allow_once' }],
    },
  });
  if (event?.type !== 'permission_request') {
    throw new Error('Expected a permission request event');
  }
  expect(event.prompt.title).toHaveLength(1_200);
  expect(event.prompt.inputPreview).toHaveLength(16_384);
  expect(event.prompt.options[0]!.name).toHaveLength(256);
  expect(
    readHostEvent({
      type: 'step',
      step: { id: 's', title: 't'.repeat(5_000), status: 'running' },
    }),
  ).toEqual({
    type: 'step',
    step: { id: 's', title: 't'.repeat(1_200), status: 'running' },
  });
  // Structure is still refused.
  // 構造が不正なものは引き続き拒否される。
  expect(
    readHostEvent({
      type: 'permission_request',
      prompt: { requestId: 'p', title: 7, options: [] },
    }),
  ).toBeUndefined();
});

// 【補足】readHostAck は 2 通りのキャンセル表現（{ ok: false, reason: 'cancelled' } と { ok: true, cancelled: true }）を
// どちらも「キャンセル済み」（ok: false, cancelled: true）に正規化する。新旧の応答形式の両対応【推測】。
it('reads a cancellation from either ack shape', () => {
  expect(readHostAck({ ok: false, reason: 'cancelled' })).toEqual({
    ok: false,
    reason: 'cancelled',
    cancelled: true,
  });
  expect(readHostAck({ ok: true, cancelled: true })).toEqual({
    ok: false,
    cancelled: true,
  });
  expect(readHostAck({ ok: false, reason: 'lease_mismatch' })).toEqual({
    ok: false,
    reason: 'lease_mismatch',
    cancelled: false,
  });
  expect(readHostAck(undefined)).toEqual({ ok: false, cancelled: false });
});

// 【補足】ハートビートのリース更新結果でキャンセル済みの run を cancelled: true として Host に伝え、Host が作業を止められるようにする。
// `as never` はモックの型定義に無い形の戻り値を渡すための型アサーション（型チェックを黙らせる）。
it('reports a cancelled run in the heartbeat leases', async () => {
  heartbeat.mockResolvedValue(V2_HOST);
  orchestrator.renewLease
    .mockReturnValueOnce({ ok: false, reason: 'cancelled' } as never)
    .mockReturnValueOnce({ ok: true, cancelled: true } as never)
    .mockReturnValueOnce({ ok: true });

  const response = await setup().beat({
    workspaceCwd: '/remote',
    protocol: 2,
    providers: ['qwen'],
    runs: [
      { runId: 'run-1', attempt: 1, leaseId: 'lease-1' },
      { runId: 'run-2', attempt: 1, leaseId: 'lease-2' },
      { runId: 'run-3', attempt: 1, leaseId: 'lease-3' },
    ],
  });

  expect(response.body.leases).toEqual([
    { runId: 'run-1', ok: false, cancelled: true },
    { runId: 'run-2', ok: false, cancelled: true },
    { runId: 'run-3', ok: true },
  ]);
});

// 【補足】キャンセル済み run へのイベント・結果送信は 409 で、本文に cancelled: true を付けて返す。
it('answers events and results of a cancelled run with 409 cancelled', async () => {
  const app = setup();
  orchestrator.acceptHostEvents.mockReturnValue({
    ok: false,
    reason: 'cancelled',
  });
  const events = await app.events({ ...LEASE, sequence: 1, events: [] });
  expect(events.status).toBe(409);
  expect(events.body).toEqual({ error: 'cancelled', cancelled: true });

  orchestrator.completeHostTurn.mockResolvedValue({
    ok: false,
    reason: 'unknown_run',
    cancelled: true,
  });
  const result = await app.result({
    ...LEASE,
    result: { status: 'completed', outputText: 'late' },
  });
  expect(result.status).toBe(409);
  expect(result.body).toEqual({ error: 'unknown_run', cancelled: true });
});

// 【補足】作業の割り当て（300ms かかる）を応答として書き出す前に Host が切断した（クライアント側 100ms でタイムアウト）場合、
// 割り当て済みのターンを releaseHostAssignment() で返却し、誰も実行しないまま宙に浮かないようにする。
it('gives a claimed turn back when the Host hung up before it was written', async () => {
  const assignment = { protocol: 2, ...LEASE, program: 'claude' };
  orchestrator.pickupForHost.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return assignment;
  });

  await expect(setup().poll(1_000).timeout(100)).rejects.toThrow();

  await vi.waitFor(() =>
    expect(orchestrator.releaseHostAssignment).toHaveBeenCalledWith('host', {
      sessionId: 'session-1',
      runId: 'run-1',
      attempt: 1,
      leaseId: 'lease-1',
    }),
  );
});

// 【補足】正常に応答を受け取った場合は返却しない（前のテストの対になる確認）。
it('does not release a turn the Host received', async () => {
  orchestrator.pickupForHost.mockResolvedValue({
    protocol: 2,
    ...LEASE,
    program: 'claude',
  });

  expect((await setup().poll()).status).toBe(200);
  expect(orchestrator.releaseHostAssignment).not.toHaveBeenCalled();
});

// 【補足】権限要求（permission request）を識別する組。P1 と P2 は同じ run 内の別々の要求。
const P1 = { runId: 'run-1', attempt: 1, requestId: 'p1' };
const P2 = { runId: 'run-1', attempt: 1, requestId: 'p2' };

// 【補足】decisions ポーリングは、Host が待っている要求（awaiting）に対する判断のうち、まだ見ていない（seen に
// 'id:<decisionId>' が無い）ものだけを返す。既に見た判断（d1）や、待っていない run の判断は除外される。
it('answers a decisions poll with unused decisions for awaited requests only', async () => {
  const used = { ...P1, optionId: 'allow', decisionId: 'd1' };
  const fresh = { ...P2, optionId: 'deny' };
  const other = { ...P1, runId: 'run-9', optionId: 'allow' };
  orchestrator.decisionsForHost.mockReturnValue([used, fresh, other]);

  const response = await setup().decisions({
    waitMs: 1_000,
    awaiting: [
      { ...P1, seen: ['id:d1'] },
      { ...P2, seen: [] },
    ],
  });

  expect(response.status).toBe(200);
  expect(response.body).toEqual({ decisions: [fresh] });
  expect(orchestrator.decisionsForHost).toHaveBeenCalledWith('host');
});

// 【補足】同じ要求が再度待ち状態になった（re-armed）場合、別の decisionId（d2）の新しい判断は受け取れる。
it('takes a second answer for a re-armed request', async () => {
  orchestrator.decisionsForHost.mockReturnValue([
    { ...P1, optionId: 'allow', decisionId: 'd2' },
  ]);

  const response = await setup().decisions({
    waitMs: 0,
    awaiting: [{ ...P1, seen: ['id:d1'] }],
  });

  expect(response.body.decisions).toHaveLength(1);
});

// 【補足】decisions のロングポーリングも、イベントハブに awaiting_approval の run イベントが流れたら即座に起床して
// 判断を返す（1 秒間隔の保険スキャンを待たない）ことを検証する。
it('wakes a decisions poll when this Host gets a decision', async () => {
  orchestrator.decisionsForHost.mockReturnValue([]);
  const response = setup()
    .decisions({
      waitMs: 20_000,
      awaiting: [{ ...P1, seen: [] }],
    })
    .then((answer) => answer);
  await vi.waitFor(() =>
    expect(orchestrator.decisionsForHost).toHaveBeenCalled(),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const decision = { ...P1, optionId: 'allow' };
  orchestrator.decisionsForHost.mockReturnValue([decision]);
  const published = Date.now();
  getSessionAgentEventHub('/work/selected').publish({
    type: 'run',
    sessionId: 'session-1',
    runId: 'run-1',
    author: { agentId: 'ag', name: 'claude-mac', runtimeId: 'host' },
    status: 'awaiting_approval',
    activityAt: Date.now(),
  });

  const answer = await response;
  expect(answer.body).toEqual({ decisions: [decision] });
  // Well inside the 1 s backstop scan.
  // 1 秒間隔の保険スキャン（backstop scan）より十分短い。
  expect(Date.now() - published).toBeLessThan(500);
});

// 【補足】待ち時間 0 で判断が無ければ空配列を返す。seen が配列でない入力は 400。
// readAwaitedPermissions は attempt 0 を不正とし、seen 省略時は [] で補う。
it('answers an empty decisions poll at its deadline and refuses a malformed one', async () => {
  const app = setup();
  const empty = await app.decisions({
    waitMs: 0,
    awaiting: [{ ...P1, seen: [] }],
  });
  expect(empty.body).toEqual({ decisions: [] });

  const malformed = await app.decisions({
    waitMs: 0,
    awaiting: [{ ...P1, seen: 'id:d1' }],
  });
  expect(malformed.status).toBe(400);
  expect(readAwaitedPermissions([{ ...P1, attempt: 0 }])).toBeUndefined();
  expect(readAwaitedPermissions([P1])).toEqual([{ ...P1, seen: [] }]);
});

// 【補足】認証済み Host の通信は、一般のレート制限（ここでは 1 回）ではなく Host 単位の制限（3 回）で数えられる。
// 4 回目は 429（tier: 'agent-host'）になるが、別の Host（host-2）は独自の枠を持つので通る。
it('throttles Host traffic per authenticated Host, not by the general read tier', async () => {
  orchestrator.acceptHostEvents.mockReturnValue({ ok: true });
  const general = limiter(1);
  const perHost = limiter(3);
  const app = setup(true, true, {
    rateLimiter: general,
    hostRateLimiter: perHost,
  });
  const batch = (sequence: number) => ({ ...LEASE, sequence, events: [] });
  try {
    for (let sequence = 1; sequence <= 3; sequence++) {
      expect((await app.events(batch(sequence))).status).toBe(200);
    }
    const throttled = await app.events(batch(4));
    expect(throttled.status).toBe(429);
    expect(throttled.body).toMatchObject({ tier: 'agent-host' });
    // Another Host has its own budget.
    // 別の Host は独自の枠（budget）を持つ。
    expect((await app.post('events', batch(1), 'host-2')).status).toBe(200);
  } finally {
    general.dispose();
    perHost.dispose();
  }
});

// 【補足】認証に失敗したリクエストは送信元単位の一般レート制限で数えられ、2 回目は 429 になる（総当たり攻撃対策）。
it('throttles failed Host authentication per source', async () => {
  authenticate.mockResolvedValue(undefined);
  const general = limiter(1);
  const app = setup(true, true, { rateLimiter: general });
  try {
    const first = await app.events({ ...LEASE, sequence: 1, events: [] });
    expect(first.status).toBe(401);
    const second = await app.events({ ...LEASE, sequence: 1, events: [] });
    expect(second.status).toBe(429);
    expect(orchestrator.acceptHostEvents).not.toHaveBeenCalled();
  } finally {
    general.dispose();
  }
});

// 【補足】認証前に拒否されるリクエスト（資格情報なしや存在しないワークスペースの探索）も送信元単位で数えられ、
// 枠を使い切った後は別のワークスペースを探っても 429（tier: 'read'）になる。ワークスペースの総当たり探索対策。
it('throttles refusals before authentication per source', async () => {
  const general = limiter(1);
  const app = setup(true, true, { rateLimiter: general });
  try {
    // Malformed: no credential, no workspaceCwd.
    // 不正なリクエスト: 資格情報も workspaceCwd も無い。
    const first = await request(app.app)
      .post('/agent-hosts/workspace/host/heartbeat')
      .send({});
    expect(first.status).toBe(401);
    // Same source probing for workspaces: the budget is already spent.
    // 同じ送信元がワークスペースを探っている: 枠はもう使い切っている。
    const second = await request(app.app)
      .post('/agent-hosts/elsewhere/host/pickup')
      .set('Authorization', `AgentHost ${SECRET}`)
      .send({ waitMs: 0 });
    expect(second.status).toBe(429);
    expect(second.body).toMatchObject({ tier: 'read' });
    expect(heartbeat).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  } finally {
    general.dispose();
  }
});

// 【補足】レート制限の枠が残っている間は、存在しないワークスペースへのリクエストに 404 を返し、認証処理も行わない。
it('answers an unknown workspace with 404 while the source has budget', async () => {
  const general = limiter(5);
  const app = setup(true, true, { rateLimiter: general });
  try {
    const response = await request(app.app)
      .post('/agent-hosts/elsewhere/host/events')
      .set('Authorization', `AgentHost ${SECRET}`)
      .send({ ...LEASE, sequence: 1, events: [] });
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Workspace not found.' });
    expect(authenticate).not.toHaveBeenCalled();
  } finally {
    general.dispose();
  }
});
