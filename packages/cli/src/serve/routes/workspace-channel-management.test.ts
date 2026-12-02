/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-channel-management.ts の registerWorkspaceChannelManagementRoutes() が登録する
// チャネル（DingTalk・WeCom・Feishu・GitHub 等の外部メッセージング連携）管理 API のテスト。
// - 前半 describe: チャネル種別カタログ・インスタンス一覧・CRUD とライフサイクル操作（start/stop/restart/startup）・
//   ペアリング要求/承認の各ルートが、正しいワークスペース（primary は /workspace、他は /workspaces/:id）の
//   ChannelManagementService に委譲され、認可・信頼・入力検証で正しく拒否されることを検証する（サービスはモック）。
// - 後半 describe: チャネルイベントジャーナル（GET .../channels/events）を、一時ディレクトリの QWEN_HOME に実ファイルで
//   書き込んで検証する。リンク用メタデータ（channelLinkMeta）の解決とその安全性（秘密を出さない・.env を読み込まない）も含む。
// 本番の登録元は packages/cli/src/serve/server.ts。
import express, { type RequestHandler } from 'express';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendChannelEvent,
  channelEventFilePath,
  channelEventScopeDir,
} from '@qwen-code/channel-base';
import type {
  ChannelManagementService,
  ChannelMutationResult,
} from '../channel-management-service.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { ChannelControlWorkspaceLimitError } from '../channel-control-capacity.js';
import { channelLinkMetaForEvents } from '../channel-link-meta.js';
import { registerWorkspaceChannelManagementRoutes } from './workspace-channel-management.js';

// Wrap the real helper so one test can force a settings-loading failure and
// witness the journal route's degrade-to-plain-text path; every other test
// keeps the real implementation.
// 日本語
// 本物のヘルパーをラップしておき、1 つのテストだけが設定読み込みの失敗を強制して、ジャーナルルートの
// 「プレーンテキストへの縮退」経路を確認できるようにする。それ以外のテストは本物の実装のまま。
// 【補足】vi.fn(actual.channelLinkMetaForEvents) は本物を呼びつつ呼び出しを記録するモック関数。
vi.mock('../channel-link-meta.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../channel-link-meta.js')>();
  return {
    ...actual,
    channelLinkMetaForEvents: vi.fn(actual.channelLinkMetaForEvents),
  };
});

// 【補足】偽のワークスペースランタイムを作る。workspaceId が 'primary' のものをプライマリとし、
// provenance（由来。例: 'live-conversation' は Conversations 用ランタイム）や env（環境変数の扱い）を指定できる。
function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted = true,
  provenance?: WorkspaceRuntime['provenance'],
  env?: WorkspaceRuntime['env'],
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    provenance,
    env: env ?? { mode: 'parent-process', overlayKeys: [] },
    bridge: {},
  } as WorkspaceRuntime;
}

// 【補足】ChannelManagementService のモックを作る。変更系メソッドは revision 'r2' のスナップショットと停止状態のインスタンスを返し、
// list は revision 'r1' の空一覧、ペアリング関連は固定の承認結果などを返す。
function service(): ChannelManagementService {
  const result = (name: string): ChannelMutationResult => ({
    snapshot: { revision: 'r2', instances: {} },
    instance: {
      name,
      config: {},
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'stopped' },
    },
  });
  return {
    list: vi.fn(async () => ({ revision: 'r1', instances: {} })),
    upsert: vi.fn(async (name) => result(name)),
    remove: vi.fn(async (name) => result(name)),
    setStartup: vi.fn(async (name) => result(name)),
    start: vi.fn(async (name) => result(name)),
    stop: vi.fn(async (name) => result(name)),
    restart: vi.fn(async (name) => result(name)),
    startQrLogin: vi.fn(async (name: string) => ({
      view: {
        loginId: 'login-1',
        channelType: 'qq',
        channelName: name,
        status: 'pending' as const,
        expiresAt: 2_000,
      },
      attached: false,
    })),
    qrLoginState: vi.fn(() => undefined),
    cancelQrLogin: vi.fn(() => false),
    pairingRequests: vi.fn(async () => ({ requests: [] })),
    approvePairing: vi.fn(async (_name, code) => ({
      approved: {
        senderId: 'sender-1',
        senderName: 'Alice',
        subject: {
          type: 'user' as const,
          id: 'sender-1',
          name: 'Alice',
        },
        code,
        createdAt: 1,
      },
      requests: [],
    })),
    pairingApprovals: vi.fn(async () => ({
      senderIds: ['sender-1'],
      groupIds: ['group-1'],
    })),
    revokePairingApproval: vi.fn(async (_name, subject) => ({
      revoked: subject.id,
      senderIds: [],
      groupIds: [],
    })),
  };
}

// 【補足】primary（/work/primary）と secondary（/work/secondary）の 2 ワークスペース構成でルートを登録したアプリを作る。
// - secondaryTrusted: secondary を信頼済みにするか（false で未信頼のケースを検証）。
// - primaryOverrides: primary の cwd・環境変数の扱い・デーモン起動時の環境（daemonEnv）を上書きする。
// mutate は Bearer secret 以外を 401 にし、クライアント ID 'invalid' は 400 invalid_client_id で拒否する。
// resolveService は対象ランタイムの cwd に応じて primary/secondary のサービスモックを返す。
function mount(
  secondaryTrusted = true,
  primaryOverrides?: {
    cwd?: string;
    env?: WorkspaceRuntime['env'];
    daemonEnv?: NodeJS.ProcessEnv;
  },
) {
  const primary = runtime(
    'primary',
    primaryOverrides?.cwd ?? '/work/primary',
    true,
    undefined,
    primaryOverrides?.env,
  );
  const secondary = runtime('secondary', '/work/secondary', secondaryTrusted);
  const primaryService = service();
  const secondaryService = service();
  const services = new Map([
    [primary.workspaceCwd, primaryService],
    [secondary.workspaceCwd, secondaryService],
  ]);
  const mutate =
    (_opts?: { strict?: boolean }): RequestHandler =>
    (req, res, next) => {
      if (req.header('authorization') !== 'Bearer secret') {
        res.status(401).json({ code: 'token_required' });
        return;
      }
      next();
    };
  const app = express();
  app.use(express.json());
  registerWorkspaceChannelManagementRoutes(app, {
    primaryRuntime: primary,
    workspaceRegistry: createWorkspaceRegistry([primary, secondary]),
    resolveService: (target) => services.get(target.workspaceCwd),
    mutate,
    safeBody: (req) => (req.body ?? {}) as Record<string, unknown>,
    parseAndValidateClientId: (req, res) => {
      const id = req.header('x-qwen-client-id') ?? undefined;
      if (id === 'invalid') {
        res.status(400).json({ code: 'invalid_client_id' });
        return null;
      }
      return id;
    },
    daemonEnv: primaryOverrides?.daemonEnv ?? process.env,
  });
  return { app, primaryService, secondaryService };
}

// 【補足】認証ヘッダーと有効なクライアント ID を付けるヘルパー。
const auth = (test: request.Test) =>
  test
    .set('Authorization', 'Bearer secret')
    .set('X-Qwen-Client-Id', 'client-1');

describe('workspace Channel management routes', () => {
  // 【補足】ワークスペースあたりのチャネル制御数の上限に達した（ChannelControlWorkspaceLimitError）場合、
  // primary・secondary どちらのルートでも 409 channel_control_workspace_limit_reached を返すことを検証。
  it.each([
    '/workspace/channels/bot/start',
    '/workspaces/secondary/channels/bot/start',
  ])('returns 409 for capacity on %s', async (url) => {
    const test = mount();
    vi.mocked(test.primaryService.start).mockRejectedValue(
      new ChannelControlWorkspaceLimitError(),
    );
    vi.mocked(test.secondaryService.start).mockRejectedValue(
      new ChannelControlWorkspaceLimitError(),
    );
    const response = await request(test.app)
      .post(url)
      .set('authorization', 'Bearer secret')
      .send({});
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('channel_control_workspace_limit_reached');
  });

  // 【補足】チャネル種別カタログとインスタンス一覧は読み取り専用なので変更系の認証なしで取得でき、キャッシュ禁止であることを検証。
  // カタログは静的情報なので、secondary 指定でもサービス（list）を呼ばずに返す。
  it('lists catalog and sanitized instances without mutation auth', async () => {
    const { app, primaryService, secondaryService } = mount();

    const catalog = await request(app).get('/workspace/channel-types');
    const channels = await request(app).get('/workspace/channels');

    expect(catalog.status).toBe(200);
    expect(catalog.headers['cache-control']).toBe('no-store');
    expect(catalog.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'dingtalk', manageable: true }),
        expect.objectContaining({ type: 'wecom', manageable: true }),
        expect.objectContaining({ type: 'feishu', manageable: true }),
      ]),
    );
    expect(channels.body).toEqual({ revision: 'r1', instances: {} });
    expect(channels.headers['cache-control']).toBe('no-store');
    expect(primaryService.list).toHaveBeenCalledOnce();

    const qualifiedCatalog = await request(app).get(
      '/workspaces/secondary/channel-types',
    );
    expect(qualifiedCatalog.status).toBe(200);
    expect(qualifiedCatalog.headers['cache-control']).toBe('no-store');
    expect(qualifiedCatalog.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'dingtalk', manageable: true }),
      ]),
    );
    expect(secondaryService.list).not.toHaveBeenCalled();
  });

  // 【補足】管理サービスが無い（resolveService が undefined を返す）場合でも、静的なカタログは提供できることを検証。
  it('serves the channel-type catalog without the management service', async () => {
    const primary = runtime('primary', '/work/primary');
    const app = express();
    app.use(express.json());
    registerWorkspaceChannelManagementRoutes(app, {
      primaryRuntime: primary,
      workspaceRegistry: createWorkspaceRegistry([primary]),
      resolveService: () => undefined,
      mutate: () => (req, res, next) => next(),
      safeBody: (req) => (req.body ?? {}) as Record<string, unknown>,
      parseAndValidateClientId: () => undefined,
      daemonEnv: process.env,
    });

    const response = await request(app).get('/workspace/channel-types');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'dingtalk', manageable: true }),
      ]),
    );
  });

  // 【補足】カタログで、DingTalk のネストしたオブジェクト型設定項目（interactiveCards）の記述子が、
  // 期待どおりの形でそのまま通信に乗ることを検証（クライアントのフォーム生成がこの形に依存するため）。
  it('advertises the exact nested object descriptor shape on the wire', async () => {
    const { app } = mount();

    const response = await request(app).get('/workspace/channel-types');

    expect(response.status).toBe(200);
    const dingtalk = (
      response.body as Array<{ type: string; fields: unknown[] }>
    ).find((entry) => entry.type === 'dingtalk');
    expect(dingtalk?.fields).toContainEqual({
      key: 'interactiveCards',
      label: 'Interactive Cards',
      kind: 'object',
      properties: [
        { key: 'enabled', label: 'Enabled', kind: 'boolean' },
        {
          key: 'statusCard',
          label: 'Status Card',
          kind: 'object',
          properties: [{ key: 'enabled', label: 'Enabled', kind: 'boolean' }],
        },
        {
          key: 'questionCard',
          label: 'Question Card',
          kind: 'object',
          properties: [
            { key: 'enabled', label: 'Enabled', kind: 'boolean' },
            {
              key: 'timeoutMs',
              label: 'Timeout (ms)',
              kind: 'number',
              exclusiveMinimum: 0,
            },
          ],
        },
        {
          key: 'permissionCard',
          label: 'Permission Card',
          kind: 'object',
          properties: [
            { key: 'enabled', label: 'Enabled', kind: 'boolean' },
            {
              key: 'timeoutMs',
              label: 'Timeout (ms)',
              kind: 'number',
              exclusiveMinimum: 0,
            },
          ],
        },
      ],
    });
  });

  // 【補足】作成/更新（PUT）・削除・起動時設定・start/stop/restart がすべて認証（strict）を要求し、primary のサービスに
  // 正しい引数で委譲されることを検証。最初の未認証 start は 401。
  it('routes strict CRUD and lifecycle mutations to the primary service', async () => {
    const { app, primaryService } = mount();

    await request(app).post('/workspace/channels/bot/start').expect(401);
    await auth(
      request(app)
        .put('/workspace/channels/bot')
        .send({
          expectedRevision: 'r1',
          config: { type: 'dingtalk' },
          secrets: { clientSecret: { operation: 'preserve' } },
        }),
    ).expect(200);
    await auth(
      request(app)
        .delete('/workspace/channels/bot')
        .send({ expectedRevision: 'r2' }),
    ).expect(200);
    await auth(
      request(app)
        .put('/workspace/channels/bot/startup')
        .send({ expectedRevision: 'r2', enabled: true }),
    ).expect(200);
    await auth(request(app).post('/workspace/channels/bot/start')).expect(200);
    await auth(request(app).post('/workspace/channels/bot/stop')).expect(200);
    await auth(request(app).post('/workspace/channels/bot/restart')).expect(
      200,
    );

    expect(primaryService.upsert).toHaveBeenCalledWith('bot', {
      expectedRevision: 'r1',
      config: { type: 'dingtalk' },
      secrets: { clientSecret: { operation: 'preserve' } },
    });
    expect(primaryService.remove).toHaveBeenCalledOnce();
    expect(primaryService.setStartup).toHaveBeenCalledOnce();
    expect(primaryService.start).toHaveBeenCalledOnce();
    expect(primaryService.stop).toHaveBeenCalledOnce();
    expect(primaryService.restart).toHaveBeenCalledOnce();
  });

  // 【補足】/workspaces/secondary/... は secondary のサービスだけを使い、primary のサービスには触れないことを検証。
  it('uses only the exact trusted secondary service', async () => {
    const { app, primaryService, secondaryService } = mount();

    await auth(
      request(app)
        .put('/workspaces/secondary/channels/bot/startup')
        .send({ expectedRevision: 'r1', enabled: false }),
    ).expect(200);

    expect(secondaryService.setStartup).toHaveBeenCalledOnce();
    expect(primaryService.setStartup).not.toHaveBeenCalled();
  });

  // 【補足】Conversations 用ランタイム（provenance: 'live-conversation'）に対する、ワークスペース指定のチャネル変更は
  // 400 live_channel_management_reserved で拒否し、サービスを解決すらしないことを検証（予約済みの領域）。
  it('rejects qualified channel mutations for the Conversations runtime', async () => {
    const primary = runtime('primary', '/work/primary');
    const live = runtime(
      'conversations',
      '/work/Conversations',
      true,
      'live-conversation',
    );
    const liveService = service();
    const resolveService = vi.fn((target: WorkspaceRuntime) =>
      target === live ? liveService : service(),
    );
    const app = express();
    app.use(express.json());
    registerWorkspaceChannelManagementRoutes(app, {
      primaryRuntime: primary,
      workspaceRegistry: createWorkspaceRegistry([primary, live]),
      resolveService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => (req.body ?? {}) as Record<string, unknown>,
      parseAndValidateClientId: () => undefined,
      daemonEnv: process.env,
    });

    const response = await request(app)
      .put('/workspaces/conversations/channels/bot')
      .send({ expectedRevision: 'r1', config: { type: 'dingtalk' } });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('live_channel_management_reserved');
    expect(resolveService).not.toHaveBeenCalled();
    expect(liveService.upsert).not.toHaveBeenCalled();
  });

  // 【補足】Conversations ランタイムのチャネル読み取りで、稼働状態を確認するゲート（activity gate）が渡されていない場合は、
  // 安全側に倒して（fail closed）503 conversation_runtime_unavailable を返し、内部のチャネル情報を読まないことを検証。
  it('fails closed before internal channel reads when the activity gate is absent', async () => {
    const primary = runtime('primary', '/work/primary');
    const live = runtime(
      'conversations',
      '/work/Conversations',
      true,
      'live-conversation',
    );
    const liveService = service();
    const resolveService = vi.fn(() => liveService);
    const app = express();
    app.use(express.json());
    registerWorkspaceChannelManagementRoutes(app, {
      primaryRuntime: primary,
      workspaceRegistry: createWorkspaceRegistry([primary, live]),
      resolveService,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => (req.body ?? {}) as Record<string, unknown>,
      parseAndValidateClientId: () => undefined,
      daemonEnv: process.env,
    });

    const response = await request(app).get(
      '/workspaces/conversations/channels',
    );

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('conversation_runtime_unavailable');
    expect(resolveService).not.toHaveBeenCalled();
    expect(liveService.list).not.toHaveBeenCalled();
  });

  // 【補足】信頼されていない secondary ワークスペースへのアクセスは、一覧もペアリング承認も 403 untrusted_workspace で拒否し、
  // どのサービスも呼ばないことを検証（primary にフォールバックしない）。
  it('fails closed for an untrusted secondary workspace', async () => {
    const { app, primaryService, secondaryService } = mount(false);

    const response = await request(app).get('/workspaces/secondary/channels');
    const approvals = await auth(
      request(app).get('/workspaces/secondary/channels/bot/pairing-approvals'),
    );

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(approvals.status).toBe(403);
    expect(approvals.body.code).toBe('untrusted_workspace');
    expect(primaryService.list).not.toHaveBeenCalled();
    expect(secondaryService.list).not.toHaveBeenCalled();
    expect(secondaryService.pairingApprovals).not.toHaveBeenCalled();
  });

  // 【補足】チャネル管理サービスが利用できない場合、一覧は 503 channel_management_unavailable を返すことを検証。
  it('returns 503 when the channel management service is unavailable', async () => {
    const primary = runtime('primary', '/work/primary');
    const app = express();
    app.use(express.json());
    registerWorkspaceChannelManagementRoutes(app, {
      primaryRuntime: primary,
      workspaceRegistry: createWorkspaceRegistry([primary]),
      resolveService: () => undefined,
      mutate: () => (req, res, next) => next(),
      safeBody: (req) => (req.body ?? {}) as Record<string, unknown>,
      parseAndValidateClientId: () => undefined,
      daemonEnv: process.env,
    });

    const response = await request(app).get('/workspace/channels');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('channel_management_unavailable');
  });

  // 【補足】ペアリング要求の一覧・承認・承認済み一覧・承認取り消しが、いずれも認証必須（未認証は 401）でキャッシュ禁止、
  // 選択したワークスペース（secondary）のサービスに委譲されることを検証。承認コードは大文字に正規化される（abcdefgh → ABCDEFGH）。
  // senderId 指定の取り消しは subject { type: 'user' } に変換される。最後に primary 側のルートも動くことを確認する。
  it('manages pairing requests and approvals in the selected workspace', async () => {
    const { app, primaryService, secondaryService } = mount();

    await request(app)
      .get('/workspaces/secondary/channels/bot/pairing-requests')
      .expect(401);
    const pairingRequests = await auth(
      request(app).get('/workspaces/secondary/channels/bot/pairing-requests'),
    );
    const approval = await auth(
      request(app)
        .post('/workspaces/secondary/channels/bot/pairing-requests/approve')
        .send({ code: 'abcdefgh' }),
    );
    await request(app)
      .get('/workspaces/secondary/channels/bot/pairing-approvals')
      .expect(401);
    await request(app)
      .delete('/workspaces/secondary/channels/bot/pairing-approvals')
      .send({ senderId: 'sender-1' })
      .expect(401);
    const approvals = await auth(
      request(app).get('/workspaces/secondary/channels/bot/pairing-approvals'),
    );
    const revocation = await auth(
      request(app)
        .delete('/workspaces/secondary/channels/bot/pairing-approvals')
        .send({ senderId: 'sender-1' }),
    );

    expect(pairingRequests.status).toBe(200);
    expect(pairingRequests.headers['cache-control']).toBe('no-store');
    expect(pairingRequests.body).toEqual({ requests: [] });
    expect(approval.status).toBe(200);
    expect(approval.headers['cache-control']).toBe('no-store');
    expect(approval.body).toEqual({
      approved: {
        senderId: 'sender-1',
        senderName: 'Alice',
        subject: { type: 'user', id: 'sender-1', name: 'Alice' },
        code: 'ABCDEFGH',
        createdAt: 1,
      },
      requests: [],
    });
    expect(approvals.status).toBe(200);
    expect(approvals.headers['cache-control']).toBe('no-store');
    expect(approvals.body).toEqual({
      senderIds: ['sender-1'],
      groupIds: ['group-1'],
    });
    expect(revocation.status).toBe(200);
    expect(revocation.headers['cache-control']).toBe('no-store');
    expect(revocation.body).toEqual({
      revoked: 'sender-1',
      senderIds: [],
      groupIds: [],
    });
    expect(secondaryService.pairingRequests).toHaveBeenCalledWith('bot');
    expect(secondaryService.approvePairing).toHaveBeenCalledWith(
      'bot',
      'ABCDEFGH',
    );
    expect(secondaryService.pairingApprovals).toHaveBeenCalledWith('bot');
    expect(secondaryService.revokePairingApproval).toHaveBeenCalledWith('bot', {
      type: 'user',
      id: 'sender-1',
    });
    expect(primaryService.pairingRequests).not.toHaveBeenCalled();
    expect(primaryService.pairingApprovals).not.toHaveBeenCalled();

    const primaryPairingRequests = await auth(
      request(app).get('/workspace/channels/bot/pairing-requests'),
    );
    expect(primaryPairingRequests.status).toBe(200);
    expect(primaryService.pairingRequests).toHaveBeenCalledWith('bot');
  });

  // 【補足】groupId 指定の承認取り消しは subject { type: 'group', id } としてサービスに渡されることを検証。
  it('revokes a group pairing approval by stable group ID', async () => {
    const { app, secondaryService } = mount();

    const response = await auth(
      request(app)
        .delete('/workspaces/secondary/channels/bot/pairing-approvals')
        .send({ groupId: 'group-1' }),
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      revoked: 'group-1',
      senderIds: [],
      groupIds: [],
    });
    expect(secondaryService.revokePairingApproval).toHaveBeenCalledWith('bot', {
      type: 'group',
      id: 'group-1',
    });
  });

  // 【補足】取り消そうとした承認が既に無い場合、サービスのエラーコード channel_pairing_approval_not_found を 404 に対応付けることを検証。
  it('returns 404 when a pairing approval no longer exists', async () => {
    const { app, primaryService } = mount();
    vi.mocked(primaryService.revokePairingApproval).mockRejectedValueOnce(
      Object.assign(new Error('Pairing approval was not found.'), {
        code: 'channel_pairing_approval_not_found',
      }),
    );

    const response = await auth(
      request(app)
        .delete('/workspace/channels/bot/pairing-approvals')
        .send({ senderId: 'sender-1' }),
    );

    expect(response.status).toBe(404);
    expect(response.body.code).toBe('channel_pairing_approval_not_found');
  });

  // 【補足】クライアント ID が不正な場合、読み取り・変更を問わずすべてのルートが 400 invalid_client_id を返し、
  // サービスを一切呼ばないことを検証。
  it('rejects requests with an invalid client ID', async () => {
    const { app, primaryService } = mount();
    const invalidClient = (test: request.Test) =>
      test
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'invalid');

    const list = await invalidClient(request(app).get('/workspace/channels'));
    const upsert = await invalidClient(
      request(app)
        .put('/workspace/channels/bot')
        .send({ expectedRevision: 'r1', config: { type: 'dingtalk' } }),
    );
    const remove = await invalidClient(
      request(app)
        .delete('/workspace/channels/bot')
        .send({ expectedRevision: 'r1' }),
    );
    const start = await invalidClient(
      request(app).post('/workspace/channels/bot/start'),
    );
    const stop = await invalidClient(
      request(app).post('/workspace/channels/bot/stop'),
    );
    const restart = await invalidClient(
      request(app).post('/workspace/channels/bot/restart'),
    );
    const startup = await invalidClient(
      request(app)
        .put('/workspace/channels/bot/startup')
        .send({ expectedRevision: 'r1', enabled: true }),
    );
    const approve = await invalidClient(
      request(app)
        .post('/workspace/channels/bot/pairing-requests/approve')
        .send({ code: 'ABCDEFGH' }),
    );
    const pairingRequests = await invalidClient(
      request(app).get('/workspace/channels/bot/pairing-requests'),
    );
    const pairingApprovals = await invalidClient(
      request(app).get('/workspace/channels/bot/pairing-approvals'),
    );
    const revokePairingApproval = await invalidClient(
      request(app)
        .delete('/workspace/channels/bot/pairing-approvals')
        .send({ senderId: 'sender-1' }),
    );

    expect(list.status).toBe(400);
    expect(list.body.code).toBe('invalid_client_id');
    expect(upsert.status).toBe(400);
    expect(upsert.body.code).toBe('invalid_client_id');
    expect(remove.status).toBe(400);
    expect(start.status).toBe(400);
    expect(stop.status).toBe(400);
    expect(restart.status).toBe(400);
    expect(startup.status).toBe(400);
    expect(approve.status).toBe(400);
    expect(pairingRequests.status).toBe(400);
    expect(pairingApprovals.status).toBe(400);
    expect(revokePairingApproval.status).toBe(400);
    expect(primaryService.list).not.toHaveBeenCalled();
    expect(primaryService.upsert).not.toHaveBeenCalled();
    expect(primaryService.remove).not.toHaveBeenCalled();
    expect(primaryService.start).not.toHaveBeenCalled();
    expect(primaryService.stop).not.toHaveBeenCalled();
    expect(primaryService.restart).not.toHaveBeenCalled();
    expect(primaryService.setStartup).not.toHaveBeenCalled();
    expect(primaryService.approvePairing).not.toHaveBeenCalled();
    expect(primaryService.pairingRequests).not.toHaveBeenCalled();
    expect(primaryService.pairingApprovals).not.toHaveBeenCalled();
    expect(primaryService.revokePairingApproval).not.toHaveBeenCalled();
  });

  // 【補足】入力検証: 不正なチャネル名（a/b のエンコード）、サービスが拒否する危険な名前（prototype。プロトタイプ汚染対策と思われる【推測】）、
  // 空の revision、空の秘密値、短すぎるペアリングコード、空の senderId/groupId、両方指定（曖昧）や未指定の subject を
  // それぞれ専用のエラーコード（400）で拒否し、検証を通らないものはサービスを呼ばないことを検証。
  it('rejects malformed names, revisions, secrets, and pairing codes', async () => {
    const { app, primaryService } = mount();
    vi.mocked(primaryService.upsert).mockRejectedValueOnce(
      Object.assign(new Error('Channel name is not allowed.'), {
        code: 'channel_settings_invalid_name',
      }),
    );
    const invalidName = await auth(
      request(app).post('/workspace/channels/a%2Fb/start'),
    );
    const unsafeName = await auth(
      request(app)
        .put('/workspace/channels/prototype')
        .send({
          expectedRevision: 'r1',
          config: { type: 'dingtalk' },
        }),
    );
    const invalidRevision = await auth(
      request(app)
        .delete('/workspace/channels/bot')
        .send({ expectedRevision: '' }),
    );
    const invalidSecret = await auth(
      request(app)
        .put('/workspace/channels/bot')
        .send({
          expectedRevision: 'r1',
          config: { type: 'dingtalk' },
          secrets: { clientSecret: { operation: 'replace', value: '' } },
        }),
    );
    const invalidPairing = await auth(
      request(app)
        .post('/workspace/channels/bot/pairing-requests/approve')
        .send({ code: 'short' }),
    );
    const invalidSenderId = await auth(
      request(app)
        .delete('/workspace/channels/bot/pairing-approvals')
        .send({ senderId: '' }),
    );
    const invalidGroupId = await auth(
      request(app)
        .delete('/workspace/channels/bot/pairing-approvals')
        .send({ groupId: '' }),
    );
    const ambiguousSubject = await auth(
      request(app)
        .delete('/workspace/channels/bot/pairing-approvals')
        .send({ senderId: 'sender-1', groupId: 'group-1' }),
    );
    const missingSubject = await auth(
      request(app).delete('/workspace/channels/bot/pairing-approvals').send({}),
    );

    expect(invalidName.body.code).toBe('invalid_channel_instance_name');
    expect(unsafeName.status).toBe(400);
    expect(unsafeName.body.code).toBe('channel_settings_invalid_name');
    expect(invalidRevision.body.code).toBe(
      'invalid_channel_management_request',
    );
    expect(invalidSecret.body.code).toBe('channel_settings_invalid_secret');
    expect(invalidPairing.body.code).toBe('invalid_channel_pairing_code');
    expect(invalidSenderId.body.code).toBe('invalid_channel_pairing_sender_id');
    expect(invalidGroupId.body.code).toBe('invalid_channel_pairing_group_id');
    expect(ambiguousSubject.body.code).toBe('invalid_channel_pairing_subject');
    expect(missingSubject.status).toBe(400);
    expect(missingSubject.body.code).toBe('invalid_channel_pairing_subject');
    expect(primaryService.upsert).toHaveBeenCalledOnce();
    expect(primaryService.start).not.toHaveBeenCalled();
    expect(primaryService.approvePairing).not.toHaveBeenCalled();
    expect(primaryService.revokePairingApproval).not.toHaveBeenCalled();
  });

  // 【補足】チャネル名と本文の両方が不正な場合、名前のエラー（invalid_channel_instance_name）だけを返す（検証の優先順位）ことを検証。
  it('sends only the name error when both name and body are invalid', async () => {
    const { app, primaryService } = mount();

    const approve = await auth(
      request(app)
        .post('/workspace/channels/a%2Fb/pairing-requests/approve')
        .send({ code: 'short' }),
    );
    const revoke = await auth(
      request(app)
        .delete('/workspace/channels/a%2Fb/pairing-approvals')
        .send({ senderId: '' }),
    );
    const upsert = await auth(
      request(app)
        .put('/workspace/channels/a%2Fb')
        .send({ expectedRevision: '' }),
    );
    const remove = await auth(
      request(app)
        .delete('/workspace/channels/a%2Fb')
        .send({ expectedRevision: '' }),
    );
    const startup = await auth(
      request(app)
        .put('/workspace/channels/a%2Fb/startup')
        .send({ expectedRevision: '' }),
    );

    expect(approve.status).toBe(400);
    expect(approve.body.code).toBe('invalid_channel_instance_name');
    expect(revoke.status).toBe(400);
    expect(revoke.body.code).toBe('invalid_channel_instance_name');
    expect(upsert.status).toBe(400);
    expect(upsert.body.code).toBe('invalid_channel_instance_name');
    expect(remove.status).toBe(400);
    expect(remove.body.code).toBe('invalid_channel_instance_name');
    expect(startup.status).toBe(400);
    expect(startup.body.code).toBe('invalid_channel_instance_name');
    expect(primaryService.approvePairing).not.toHaveBeenCalled();
    expect(primaryService.revokePairingApproval).not.toHaveBeenCalled();
    expect(primaryService.upsert).not.toHaveBeenCalled();
    expect(primaryService.remove).not.toHaveBeenCalled();
    expect(primaryService.setStartup).not.toHaveBeenCalled();
  });
});

// 【補足】チャネルイベントジャーナル（受信・送信・タスク・ポーリングなどの記録）を返すルートのテスト群。
// QWEN_HOME を一時ディレクトリに向け、appendChannelEvent() で実際のジャーナルファイルに書き込んでから取得する。
describe('workspace Channel event journal', () => {
  let qwenHome: string;
  let savedQwenHome: string | undefined;

  beforeEach(() => {
    savedQwenHome = process.env['QWEN_HOME'];
    qwenHome = mkdtempSync(join(tmpdir(), 'channel-events-route-'));
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    rmSync(qwenHome, { recursive: true, force: true });
    if (savedQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = savedQwenHome;
  });

  // 【補足】ジャーナルに 1 件追記するヘルパー。index が偶数なら inbound（skipped・理由付き）、奇数なら poll（ok）のイベントになり、
  // 時刻は index 秒ずつずらす。
  function append(cwd: string, index: number, channel = 'bot') {
    const inbound = index % 2 === 0;
    appendChannelEvent(channel, cwd, {
      at: new Date(2026, 0, 1, 0, 0, index).toISOString(),
      type: inbound ? 'inbound' : 'poll',
      outcome: inbound ? 'skipped' : 'ok',
      ...(inbound ? { reason: 'reason_filter' } : {}),
      repository: 'owner/repo',
      number: 42,
    });
  }

  // 【補足】ジャーナルは運用者認証なしで読め、新しいものが末尾（newest-last）に並び、limit を超える分は切り捨てて
  // truncated: true を返すことを検証。異なるチャネルのイベントも同じワークスペースのジャーナルに含まれる。
  it('serves a workspace journal newest-last without operator auth', async () => {
    const { app } = mount();
    append('/work/primary', 1);
    append('/work/primary', 2);
    append('/work/primary', 3, 'other');

    const response = await request(app).get(
      '/workspace/channels/events?limit=2',
    );

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.truncated).toBe(true);
    expect(response.body.events).toHaveLength(2);
    expect(response.body.events.at(-1)).toMatchObject({
      channel: 'other',
      type: 'poll',
      outcome: 'ok',
    });
  });

  // 【補足】type と channel のクエリで絞り込めることを検証。
  it('filters by type and channel', async () => {
    const { app } = mount();
    append('/work/primary', 1);
    append('/work/primary', 2);

    const byType = await request(app).get(
      '/workspace/channels/events?type=inbound',
    );
    expect(byType.body.events).toHaveLength(1);
    expect(byType.body.events[0].reason).toBe('reason_filter');

    const byChannel = await request(app).get(
      '/workspace/channels/events?channel=other',
    );
    expect(byChannel.body.events).toEqual([]);
  });

  // 【補足】channel パラメーターは繰り返し指定（?channel=a&channel=b）で複数指定し、カンマを含む名前（a,b）も
  // 1 つの名前として扱う（カンマ区切りとは解釈しない）ことを検証。
  it('takes one repeatable parameter per channel name, commas included', async () => {
    const { app } = mount();
    append('/work/primary', 1, 'bot');
    append('/work/primary', 2, 'a,b');
    append('/work/primary', 3, 'other');

    const repeated = await request(app).get(
      '/workspace/channels/events?channel=bot&channel=other',
    );
    expect(
      repeated.body.events.map((event: { channel: string }) => event.channel),
    ).toEqual(['bot', 'other']);

    const commaNamed = await request(app).get(
      '/workspace/channels/events?channel=a%2Cb',
    );
    expect(commaNamed.body.events).toHaveLength(1);
    expect(commaNamed.body.events[0].channel).toBe('a,b');
  });

  // 【補足】各ルートは解決したワークスペースのジャーナルだけを読み、他のワークスペースのイベントを混ぜないことを検証。
  it('reads only the resolved workspace scope', async () => {
    const { app } = mount();
    append('/work/primary', 1);
    append('/work/secondary', 2);

    const primary = await request(app).get('/workspace/channels/events');
    const secondary = await request(app).get(
      '/workspaces/secondary/channels/events',
    );

    expect(primary.body.events).toHaveLength(1);
    expect(secondary.body.events).toHaveLength(1);
    expect(primary.body.events[0].at).not.toBe(secondary.body.events[0].at);
  });

  // 【補足】未信頼のワークスペースのジャーナルは 403 で提供しないことを検証。
  it('does not serve an untrusted workspace journal', async () => {
    const { app } = mount(false);
    const response = await request(app).get(
      '/workspaces/secondary/channels/events',
    );
    expect(response.status).toBe(403);
  });

  // 【補足】不正なクエリ（limit=0、未知の type、ISO 8601 でない since）を 400 と説明付きメッセージで拒否することを検証。
  it.each([
    ['limit=0', '`limit` must be a positive integer.'],
    ['type=bogus', '`type` accepts only: inbound, outbound, task, poll.'],
    ['since=yesterday', '`since` must be an ISO 8601 timestamp.'],
  ])('rejects %s with 400', async (query, message) => {
    const { app } = mount();
    const response = await request(app).get(
      `/workspace/channels/events?${query}`,
    );
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_channel_management_request');
    expect(response.body.error).toBe(message);
  });

  // 【補足】過大な limit は最大ページサイズ（500 件）に丸められ、501 件あれば truncated: true になることを検証。
  it('clamps an oversized limit to the maximum page', async () => {
    const { app } = mount();
    const path = channelEventFilePath('bot', '/work/primary');
    mkdirSync(dirname(path), { recursive: true });
    const line = JSON.stringify({
      at: new Date(2026, 0, 1).toISOString(),
      channel: 'bot',
      type: 'poll',
      outcome: 'ok',
    });
    writeFileSync(path, `${line}\n`.repeat(501));

    const response = await request(app).get(
      '/workspace/channels/events?limit=100000',
    );

    expect(response.status).toBe(200);
    expect(response.body.events).toHaveLength(500);
    expect(response.body.truncated).toBe(true);
  });

  // 【補足】ジャーナルのディレクトリが読めない（パーミッション 000）場合、空のジャーナルとして返すのではなく
  // 500 channel_management_failed で失敗を報告することを検証。finally でパーミッションを戻して後始末できるようにする。
  it('reports a failure instead of an empty journal when the scope is unreadable', async () => {
    const { app } = mount();
    append('/work/primary', 1);
    const dir = channelEventScopeDir('/work/primary');
    chmodSync(dir, 0o000);
    try {
      const response = await request(app).get('/workspace/channels/events');
      expect(response.status).toBe(500);
      expect(response.body.code).toBe('channel_management_failed');
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  // 【補足】ユーザー設定（~/.qwen/settings.json）にあり cwd でこのワークスペースを指すチャネルについて、
  // ジャーナルにリンク用メタデータ（種別・baseUrl・Web 上のオリジン）を付けること、トークンなどの秘密値は含めないことを検証。
  it('attaches link metadata for a user-scope channel owned by the workspace', async () => {
    // The documented GitHub setup: the channel lives in user settings with
    // cwd pointing at the project, so the scope-local management listing
    // has no entry for it even though its journal rows appear here.
    // 日本語
    // 文書化された GitHub の設定方法: チャネルはユーザー設定にあり cwd がプロジェクトを指すので、
    // そのジャーナル行はここに出てくるのに、スコープ内の管理一覧にはそのエントリーが無い。
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        channels: {
          'my-github': {
            type: 'github',
            token: 'super-secret',
            baseUrl: 'https://ghe.example.com/api/v3',
            cwd: '/work/primary',
          },
        },
      }),
    );
    const { app } = mount();
    append('/work/primary', 1, 'my-github');

    const response = await request(app).get('/workspace/channels/events');

    expect(response.status).toBe(200);
    expect(response.body.channelLinkMeta).toEqual({
      'my-github': {
        type: 'github',
        baseUrl: 'https://ghe.example.com/api/v3',
        webOrigin: 'https://ghe.example.com',
      },
    });
    expect(JSON.stringify(response.body)).not.toContain('super-secret');
  });

  // 【補足】リンク用メタデータはチャネルの cwd に基づいてワークスペースごとに分離され、他のワークスペースのチャネルの
  // メタデータは付かないことを検証（primary のジャーナルに secondary-gh の行があっても、primary には付けない）。
  it('keeps link metadata workspace-isolated by channel cwd', async () => {
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        channels: {
          'primary-gh': { type: 'github', cwd: '/work/primary' },
          'secondary-gh': { type: 'github', cwd: '/work/secondary' },
        },
      }),
    );
    const { app } = mount();
    append('/work/primary', 1, 'primary-gh');
    append('/work/primary', 2, 'secondary-gh');
    append('/work/secondary', 3, 'secondary-gh');

    const primary = await request(app).get('/workspace/channels/events');
    const secondary = await request(app).get(
      '/workspaces/secondary/channels/events',
    );

    expect(primary.body.channelLinkMeta).toEqual({
      'primary-gh': { type: 'github', webOrigin: 'https://github.com' },
    });
    expect(secondary.body.channelLinkMeta).toEqual({
      'secondary-gh': { type: 'github', webOrigin: 'https://github.com' },
    });
  });

  // 【補足】ジャーナル上のチャネルが統合後の設定で見つからない（削除済み等）場合は、channelLinkMeta 自体を省くことを検証。
  it('omits link metadata when no journal channel resolves in the merged settings', async () => {
    const { app } = mount();
    append('/work/primary', 1, 'deleted-channel');

    const response = await request(app).get('/workspace/channels/events');

    expect(response.status).toBe(200);
    expect(response.body.events).toHaveLength(1);
    expect(response.body).not.toHaveProperty('channelLinkMeta');
  });

  // 【補足】リンク用メタデータの解決が失敗しても、ジャーナル自体は提供する（メタデータ無しに縮退する）ことを検証。
  it('still serves the journal when link metadata resolution fails', async () => {
    vi.mocked(channelLinkMetaForEvents).mockImplementationOnce(() => {
      throw new Error('settings unavailable');
    });
    const { app } = mount();
    append('/work/primary', 1);

    const response = await request(app).get('/workspace/channels/events');

    expect(response.status).toBe(200);
    expect(response.body.events).toHaveLength(1);
    expect(response.body).not.toHaveProperty('channelLinkMeta');
  });

  // 【補足】メタデータ解決のためにワークスペースの設定を読み込んでも、ワークスペースの .env を
  // デーモンのプロセス環境変数（process.env）へ読み込まないことを検証（信頼境界を越えた環境汚染の防止）。
  it('never loads the workspace .env into the daemon process environment', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'channel-link-meta-ws-'));
    const sentinel = 'QWEN_LINK_META_SENTINEL';
    const savedSentinel = process.env[sentinel];
    delete process.env[sentinel];
    try {
      mkdirSync(join(ws, '.qwen'), { recursive: true });
      writeFileSync(join(ws, '.env'), `${sentinel}=leaked-from-workspace\n`);
      writeFileSync(
        join(ws, '.qwen', '.env'),
        `${sentinel}=leaked-from-workspace\n`,
      );
      writeFileSync(
        join(ws, '.qwen', 'settings.json'),
        JSON.stringify({ channels: { 'ws-gh': { type: 'github' } } }),
      );
      const { app } = mount(true, { cwd: ws });
      append(ws, 1, 'ws-gh');

      const response = await request(app).get('/workspace/channels/events');

      expect(response.status).toBe(200);
      expect(response.body.channelLinkMeta).toEqual({
        'ws-gh': { type: 'github', webOrigin: 'https://github.com' },
      });
      expect(process.env[sentinel]).toBeUndefined();
    } finally {
      if (savedSentinel === undefined) delete process.env[sentinel];
      else process.env[sentinel] = savedSentinel;
      rmSync(ws, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペースの設定ファイルが壊れている場合、ファイルに手を加えず（.corrupted へのリネーム等をしない）、
  // メタデータ無しに縮退してジャーナルを返すことを検証。
  it('leaves a corrupt workspace settings file untouched and degrades', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'channel-link-meta-corrupt-'));
    try {
      mkdirSync(join(ws, '.qwen'), { recursive: true });
      const corrupt = '{"channels": ';
      const settingsPath = join(ws, '.qwen', 'settings.json');
      writeFileSync(settingsPath, corrupt);
      const { app } = mount(true, { cwd: ws });
      append(ws, 1, 'ws-gh');

      const response = await request(app).get('/workspace/channels/events');

      expect(response.status).toBe(200);
      expect(response.body.events).toHaveLength(1);
      expect(response.body).not.toHaveProperty('channelLinkMeta');
      expect(readFileSync(settingsPath, 'utf8')).toBe(corrupt);
      expect(existsSync(`${settingsPath}.corrupted`)).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  // 【補足】ランタイムが環境変数のオーバーレイ（runtime-overlay）を持つ場合、メタデータはプロセスの環境ではなく
  // ランタイムの実効環境（effectiveEnv の QWEN_HOME）で解決されることを検証。
  it('resolves metadata against the runtime effective environment', async () => {
    const overlayHome = mkdtempSync(join(tmpdir(), 'channel-link-meta-env-'));
    try {
      // The process QWEN_HOME (qwenHome) configures no channels; only the
      // runtime overlay's home does, so a process-env read would find nothing.
      // プロセスの QWEN_HOME（qwenHome）にはチャネルが設定されておらず、ランタイムのオーバーレイ側のホームにだけあるので、
      // プロセス環境を読む実装では何も見つからない。
      writeFileSync(
        join(overlayHome, 'settings.json'),
        JSON.stringify({
          channels: {
            'overlay-gh': {
              type: 'github',
              baseUrl: 'https://overlay.example/api/v3',
            },
          },
        }),
      );
      const { app } = mount(true, {
        env: {
          mode: 'runtime-overlay',
          overlayKeys: ['QWEN_HOME'],
          effectiveEnv: { ...process.env, QWEN_HOME: overlayHome },
        },
      });
      append('/work/primary', 1, 'overlay-gh');

      const response = await request(app).get('/workspace/channels/events');

      expect(response.status).toBe(200);
      expect(response.body.channelLinkMeta).toEqual({
        'overlay-gh': {
          type: 'github',
          baseUrl: 'https://overlay.example/api/v3',
          webOrigin: 'https://overlay.example',
        },
      });
    } finally {
      rmSync(overlayHome, { recursive: true, force: true });
    }
  });

  // 【補足】primary ランタイムの環境が親プロセス由来の場合、メタデータはその時点の process.env ではなく
  // デーモン起動時の環境スナップショット（daemonEnv）で解決されることを検証。
  it('resolves metadata from the boot snapshot when it disagrees with the process environment', async () => {
    // R2-2: the daemonEnv branch must be behaviorally pinned — a live
    // process.env read would resolve nothing here and stay green otherwise.
    // R2-2: daemonEnv の分岐は振る舞いとして固定しておく必要がある。現在の process.env を読む実装だと
    // ここでは何も解決されず、それでも（このテストが無ければ）テストは通り続けてしまう。
    const bootHome = mkdtempSync(join(tmpdir(), 'channel-link-meta-boot-'));
    try {
      writeFileSync(
        join(bootHome, 'settings.json'),
        JSON.stringify({ channels: { 'boot-gh': { type: 'github' } } }),
      );
      // The process QWEN_HOME (qwenHome) configures no channels.
      // プロセスの QWEN_HOME（qwenHome）にはチャネルが設定されていない。
      const { app } = mount(true, {
        daemonEnv: { ...process.env, QWEN_HOME: bootHome },
      });
      append('/work/primary', 1, 'boot-gh');

      const response = await request(app).get('/workspace/channels/events');

      expect(response.status).toBe(200);
      expect(response.body.channelLinkMeta).toEqual({
        'boot-gh': { type: 'github', webOrigin: 'https://github.com' },
      });
    } finally {
      rmSync(bootHome, { recursive: true, force: true });
    }
  });

  // 【補足】前後に空白を含む baseUrl でも、Web オリジンは正しく解決される（api.github.com → github.com）ことを検証。
  // baseUrl 自体は設定値のまま返す。
  it('emits the resolved web origin for a whitespace-padded baseUrl', async () => {
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({
        channels: {
          'padded-gh': {
            type: 'github',
            baseUrl: ' https://api.github.com/ ',
          },
        },
      }),
    );
    const { app } = mount();
    append('/work/primary', 1, 'padded-gh');

    const response = await request(app).get('/workspace/channels/events');

    expect(response.status).toBe(200);
    expect(response.body.channelLinkMeta).toEqual({
      'padded-gh': {
        type: 'github',
        baseUrl: ' https://api.github.com/ ',
        webOrigin: 'https://github.com',
      },
    });
  });
});
