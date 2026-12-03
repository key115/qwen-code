/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration tests: verify DaemonWorkspaceService wiring through
 * Express routes. Uses `createServeApp` with an injected mock workspace
 * service to confirm routes delegate correctly and pass the expected
 * `WorkspaceRequestContext`.
 *
 * 日本語
 * 結合テスト: DaemonWorkspaceService が Express ルートを通して正しく配線されているかを検証する。
 * モックのワークスペースサービスを注入した `createServeApp` を使い、各ルートが処理を
 * サービスへ委譲していること、および期待どおりの `WorkspaceRequestContext` を渡していることを確認する。
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの HTTP 層（packages/cli/src/serve/server.ts の
// createServeApp）と、ワークスペース操作の窓口 DaemonWorkspaceService（../types.ts で定義、
// 実体は ../index.ts の createDaemonWorkspaceService）の間の「つなぎ目」だけを検証する。
// - サービス本体はすべて vi.fn() のモックに差し替えるため、ここではサービスの中身ではなく
//   「ルートがどのメソッドを、どんなコンテキスト（route 名・workspaceCwd・クライアント ID）で呼ぶか」を見る。
// - ACP ブリッジ（AcpSessionBridge: ACP 子プロセスとの通信層）も最小限の偽物で置き換える。
// - HTTP リクエストは supertest で実際のサーバーを起動せずに Express アプリへ直接送る。
// サービス本体のロジックは同ディレクトリの facade.test.ts で検証している。

import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { createServeApp } from '../../server.js';
import type { ServeOptions } from '../../types.js';
import type {
  DaemonWorkspaceService,
  WorkspaceRequestContext,
} from '../types.js';
import type { AcpSessionBridge } from '../../acp-session-bridge.js';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------
// （日本語: テスト用の固定データ）

// 【補足】デーモンが束縛（bind）されているワークスペースの絶対パス。path.resolve(path.sep, ...) で
// OS に依存しない絶対パス（Windows でもドライブ付き）を作る。実在するディレクトリである必要はない。
const WS_BOUND = path.resolve(path.sep, 'work', 'integration-ws');

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4170,
  mode: 'http-bridge',
  workspace: WS_BOUND,
};

// ---------------------------------------------------------------------------
// Minimal fake bridge — only implements what the routes under test need
// beyond the workspace service itself.
// ---------------------------------------------------------------------------
// （日本語: 最小限の偽ブリッジ — テスト対象のルートがワークスペースサービス以外に
// 必要とする部分だけを実装する）

// 【補足】AcpSessionBridge の全メソッドを vi.fn() のスタブで埋めたオブジェクトを返す。
// `as unknown as AcpSessionBridge` は型を強制変換する二段キャスト（Java のダウンキャストより強引で、
// コンパイラの型チェックを意図的に迂回する）。テストでは使わないメソッドまで本物を用意しないための措置。
// knownClientIds は X-Qwen-Client-Id ヘッダーの値を「既知のクライアント」と認めるかの判定に使われる。
function minimalBridge(
  overrides: { knownClientIds?: string[] } = {},
): AcpSessionBridge {
  const knownIds = new Set<string>(overrides.knownClientIds ?? []);
  return {
    permissionPolicy: 'first-responder',
    get sessionCount() {
      return 0;
    },
    get pendingPermissionCount() {
      return 0;
    },
    spawnOrAttach: vi.fn().mockResolvedValue({
      sessionId: 'fake-0',
      workspaceCwd: WS_BOUND,
      attached: false,
      clientId: 'client-0',
    }),
    loadSession: vi.fn().mockResolvedValue({
      sessionId: 'fake-0',
      workspaceCwd: WS_BOUND,
      attached: false,
      clientId: 'client-0',
      state: {},
    }),
    resumeSession: vi.fn().mockResolvedValue({
      sessionId: 'fake-0',
      workspaceCwd: WS_BOUND,
      attached: false,
      clientId: 'client-0',
      state: {},
    }),
    sendPrompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    cancelSession: vi.fn().mockResolvedValue(undefined),
    subscribeEvents: vi.fn().mockReturnValue(
      (async function* () {
        /* empty */
      })(),
    ),
    respondToPermission: vi.fn().mockReturnValue(true),
    respondToSessionPermission: vi.fn().mockReturnValue(true),
    listWorkspaceSessions: vi.fn().mockReturnValue([]),
    getWorkspaceMcpStatus: vi.fn().mockResolvedValue({}),
    getWorkspaceSkillsStatus: vi.fn().mockResolvedValue({}),
    getWorkspaceProvidersStatus: vi.fn().mockResolvedValue({}),
    getWorkspaceEnvStatus: vi.fn().mockResolvedValue({}),
    getWorkspacePreflightStatus: vi.fn().mockResolvedValue({}),
    getSessionContextStatus: vi.fn().mockResolvedValue({}),
    getSessionSupportedCommandsStatus: vi.fn().mockResolvedValue({}),
    setSessionModel: vi.fn().mockResolvedValue({}),
    setSessionApprovalMode: vi.fn().mockResolvedValue({}),
    generateSessionRecap: vi
      .fn()
      .mockResolvedValue({ sessionId: '', recap: null }),
    setWorkspaceToolEnabled: vi
      .fn()
      .mockResolvedValue({ toolName: '', enabled: true }),
    initWorkspace: vi.fn().mockResolvedValue({ path: '', action: 'created' }),
    restartMcpServer: vi
      .fn()
      .mockResolvedValue({ serverName: '', restarted: true, durationMs: 1 }),
    closeSession: vi.fn().mockResolvedValue(undefined),
    updateSessionMetadata: vi.fn().mockReturnValue({}),
    recordHeartbeat: vi.fn().mockReturnValue({ sessionId: '', lastSeenAt: 0 }),
    getHeartbeatState: vi.fn().mockReturnValue(undefined),
    publishWorkspaceEvent: vi.fn(),
    knownClientIds: vi.fn().mockReturnValue(knownIds),
    isChannelLive: vi.fn().mockReturnValue(false),
    queryWorkspaceStatus: vi
      .fn()
      .mockImplementation((_method: string, idle: () => unknown) => idle()),
    invokeWorkspaceCommand: vi.fn().mockResolvedValue({}),
    killSession: vi.fn().mockResolvedValue(true),
    detachClient: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
  } as unknown as AcpSessionBridge;
}

// ---------------------------------------------------------------------------
// Mock workspace service factory
// ---------------------------------------------------------------------------
// （日本語: モックのワークスペースサービスを作るファクトリ）

// 【補足】各メソッドが固定のレスポンス（v: 1 のエンベロープ）を返すモック。
// `Partial<DaemonWorkspaceService>` は全プロパティを省略可能にした型で、テストごとに
// 一部メソッドだけを差し替えられる（スプレッド `...overrides` で後勝ち上書き）。
function mockWorkspaceService(
  overrides: Partial<DaemonWorkspaceService> = {},
): DaemonWorkspaceService {
  return {
    getWorkspaceMcpStatus: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: WS_BOUND,
      initialized: true,
      discoveryState: 'completed',
      servers: [{ kind: 'mcp_server', name: 'test-server', status: 'ok' }],
    }),
    getWorkspaceSkillsStatus: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: WS_BOUND,
      initialized: true,
      skills: [{ name: 'test-skill', source: 'project' }],
    }),
    getWorkspaceProvidersStatus: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: WS_BOUND,
      initialized: true,
      providers: [],
    }),
    getWorkspaceEnvStatus: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: WS_BOUND,
      initialized: true,
      acpChannelLive: true,
      cells: [{ kind: 'env_var', name: 'NODE_ENV', status: 'ok' }],
    }),
    getWorkspacePreflightStatus: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: WS_BOUND,
      initialized: true,
      acpChannelLive: false,
      cells: [],
    }),
    setWorkspaceToolEnabled: vi
      .fn()
      .mockResolvedValue({ toolName: 'Bash', enabled: true }),
    initWorkspace: vi.fn().mockResolvedValue({
      path: path.resolve(WS_BOUND, 'QWEN.md'),
      action: 'created',
    }),
    restartMcpServer: vi.fn().mockResolvedValue({
      serverName: 'test-server',
      restarted: true,
      durationMs: 42,
    }),
    reload: vi.fn().mockResolvedValue({
      env: { updatedKeys: [], removedKeys: [] },
      changedKeys: [],
      childReloaded: false,
    }),
    ...overrides,
  } as DaemonWorkspaceService;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// （日本語: ヘルパー関数）

// 【補足】モックのサービスとブリッジを依存注入（第 3 引数）して Express アプリを作る。
// token を渡すと Bearer トークン認証が有効なデーモンになる（変更系ルートの 401 検証に使う）。
// 戻り値の workspace/bridge はテスト側で呼び出し回数や引数を検査するために返している。
function createTestApp(opts?: {
  workspaceOverrides?: Partial<DaemonWorkspaceService>;
  knownClientIds?: string[];
  token?: string;
}) {
  const workspace = mockWorkspaceService(opts?.workspaceOverrides);
  const bridge = minimalBridge({ knownClientIds: opts?.knownClientIds });
  const appOpts = opts?.token ? { ...baseOpts, token: opts.token } : baseOpts;
  const app = createServeApp(appOpts, undefined, {
    bridge,
    workspace,
    boundWorkspace: WS_BOUND,
  });
  return { app, workspace, bridge };
}

// 【補足】Host ヘッダーを明示する。server.ts の hostAllowlist ミドルウェアが DNS リバインディング
// （DNS rebinding）対策として許可外の Host を拒否するため、全リクエストにこのヘッダーを付けている。
function hostHeader() {
  return { Host: `127.0.0.1:${baseOpts.port}` };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// （日本語: テスト本体）

describe('workspace service REST integration', () => {
  // -------------------------------------------------------------------------
  // GET /workspace/mcp
  // -------------------------------------------------------------------------
  // （日本語: MCP サーバー状態を返す読み取り系ルート）

  describe('GET /workspace/mcp', () => {
    // 【補足】ルートがサービスの戻り値をそのまま 200 の JSON ボディとして返し、
    // サービスを 1 回だけ呼ぶこと（キャッシュや二重呼び出しが無いこと）を確認する。
    it('returns 200 with the result from workspace.getWorkspaceMcpStatus', async () => {
      const { app, workspace } = createTestApp();
      const res = await request(app).get('/workspace/mcp').set(hostHeader());

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        servers: [{ kind: 'mcp_server', name: 'test-server', status: 'ok' }],
      });
      expect(workspace.getWorkspaceMcpStatus).toHaveBeenCalledTimes(1);
    });

    // 【補足】サービスに渡る第 1 引数（WorkspaceRequestContext）の中身を検証する。
    // `.mock.calls[0][0]` は「1 回目の呼び出しの第 1 引数」。route はログ・エラー応答で使われるため
    // 正確な文字列である必要がある。
    it('passes correct WorkspaceRequestContext to the service', async () => {
      const { app, workspace } = createTestApp();
      await request(app).get('/workspace/mcp').set(hostHeader());

      const ctx = (workspace.getWorkspaceMcpStatus as ReturnType<typeof vi.fn>)
        .mock.calls[0][0] as WorkspaceRequestContext;
      expect(ctx.route).toBe('GET /workspace/mcp');
      expect(ctx.workspaceCwd).toBe(WS_BOUND);
      // No client-id header on GET — should be undefined
      // GET ではクライアント ID ヘッダーを付けていないので undefined になるはず
      expect(ctx.originatorClientId).toBeUndefined();
    });

    // 【補足】（describe 名は MCP だが中身は /workspace/skills の検証）スキル一覧のレスポンスで、
    // userInvocable フィールドは「手動起動不可（false）」のスキルにだけ付き、通常スキルには
    // 付かないこと（ルートがフィールドを足したり削ったりしないこと）を確認する。
    it('only includes userInvocable when manual invocation is disabled', async () => {
      const { app } = createTestApp({
        workspaceOverrides: {
          getWorkspaceSkillsStatus: vi.fn().mockResolvedValue({
            v: 1,
            workspaceCwd: WS_BOUND,
            initialized: true,
            skills: [
              { name: 'normal-skill', source: 'project' },
              {
                name: 'hidden-skill',
                source: 'project',
                userInvocable: false,
              },
            ],
          }),
        },
      });

      const res = await request(app).get('/workspace/skills').set(hostHeader());

      expect(res.status).toBe(200);
      expect(res.body.skills).toEqual([
        { name: 'normal-skill', source: 'project' },
        {
          name: 'hidden-skill',
          source: 'project',
          userInvocable: false,
        },
      ]);
    });
  });

  // -------------------------------------------------------------------------
  // GET /workspace/skills
  // -------------------------------------------------------------------------
  // （日本語: スキル一覧を返す読み取り系ルート。検証内容は MCP と同じ観点）

  describe('GET /workspace/skills', () => {
    it('returns 200 with the result from workspace.getWorkspaceSkillsStatus', async () => {
      const { app, workspace } = createTestApp();
      const res = await request(app).get('/workspace/skills').set(hostHeader());

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        skills: [{ name: 'test-skill', source: 'project' }],
      });
      expect(workspace.getWorkspaceSkillsStatus).toHaveBeenCalledTimes(1);
    });

    it('passes correct WorkspaceRequestContext to the service', async () => {
      const { app, workspace } = createTestApp();
      await request(app).get('/workspace/skills').set(hostHeader());

      const ctx = (
        workspace.getWorkspaceSkillsStatus as ReturnType<typeof vi.fn>
      ).mock.calls[0][0] as WorkspaceRequestContext;
      expect(ctx.route).toBe('GET /workspace/skills');
      expect(ctx.workspaceCwd).toBe(WS_BOUND);
      expect(ctx.originatorClientId).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // GET /workspace/env
  // -------------------------------------------------------------------------
  // （日本語: 環境変数などの環境診断セルを返す読み取り系ルート）

  describe('GET /workspace/env', () => {
    it('returns 200 with the result from workspace.getWorkspaceEnvStatus', async () => {
      const { app, workspace } = createTestApp();
      const res = await request(app).get('/workspace/env').set(hostHeader());

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        workspaceCwd: WS_BOUND,
        initialized: true,
        acpChannelLive: true,
        cells: [{ kind: 'env_var', name: 'NODE_ENV', status: 'ok' }],
      });
      expect(workspace.getWorkspaceEnvStatus).toHaveBeenCalledTimes(1);
    });

    it('passes correct WorkspaceRequestContext to the service', async () => {
      const { app, workspace } = createTestApp();
      await request(app).get('/workspace/env').set(hostHeader());

      const ctx = (workspace.getWorkspaceEnvStatus as ReturnType<typeof vi.fn>)
        .mock.calls[0][0] as WorkspaceRequestContext;
      expect(ctx.route).toBe('GET /workspace/env');
      expect(ctx.workspaceCwd).toBe(WS_BOUND);
      expect(ctx.originatorClientId).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // POST /workspace/init
  // -------------------------------------------------------------------------
  // （日本語: コンテキストファイル QWEN.md を作成する変更系ルート）

  // 【補足】変更系（POST）ルートは routes/workspace-lifecycle.ts で mutate({ strict: true }) の
  // ゲートを通るため、トークン付きデーモンでは Bearer 認証が必須になる。
  describe('POST /workspace/init', () => {
    // 【補足】正しいトークンを付けた場合に 200 でサービスの結果が返ることを確認する。
    it('returns 200 with the result from workspace.initWorkspace', async () => {
      const { app, workspace } = createTestApp({ token: 'test-secret' });
      const res = await request(app)
        .post('/workspace/init')
        .set(hostHeader())
        .set('Authorization', 'Bearer test-secret')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        path: path.resolve(WS_BOUND, 'QWEN.md'),
        action: 'created',
      });
      expect(workspace.initWorkspace).toHaveBeenCalledTimes(1);
    });

    // 【補足】ボディに force が無いとき、ルートが既定値 false を明示的に補ってサービスへ渡すこと
    // （undefined のまま渡さないこと）を確認する。第 2 引数がオプション。
    it('passes force:false opts when body is empty', async () => {
      const { app, workspace } = createTestApp({ token: 'test-secret' });
      await request(app)
        .post('/workspace/init')
        .set(hostHeader())
        .set('Authorization', 'Bearer test-secret')
        .send({});

      const [ctx, opts] = (workspace.initWorkspace as ReturnType<typeof vi.fn>)
        .mock.calls[0] as [WorkspaceRequestContext, { force?: boolean }];
      expect(ctx.route).toBe('POST /workspace/init');
      expect(ctx.workspaceCwd).toBe(WS_BOUND);
      expect(opts).toEqual({ force: false });
    });

    // 【補足】force: true（既存ファイルの上書き許可）がそのまま伝わることを確認する。
    // 分割代入の `_ctx` は未使用変数であることを示す命名規約（lint の未使用警告回避）。
    it('passes force:true when body has force=true', async () => {
      const { app, workspace } = createTestApp({ token: 'test-secret' });
      await request(app)
        .post('/workspace/init')
        .set(hostHeader())
        .set('Authorization', 'Bearer test-secret')
        .send({ force: true });

      const [_ctx, opts] = (workspace.initWorkspace as ReturnType<typeof vi.fn>)
        .mock.calls[0] as [WorkspaceRequestContext, { force?: boolean }];
      expect(opts).toEqual({ force: true });
    });

    // 【補足】X-Qwen-Client-Id ヘッダーで送ったクライアント ID が、ブリッジが知っている ID なら
    // originatorClientId としてサービスに渡ることを確認する。サービスはこの ID をイベント通知の
    // 発信元に載せ、クライアントが自分起因のイベントを識別できるようにする。
    it('passes client identity through WorkspaceRequestContext', async () => {
      const { app, workspace } = createTestApp({
        token: 'test-secret',
        knownClientIds: ['my-client'],
      });
      await request(app)
        .post('/workspace/init')
        .set(hostHeader())
        .set('Authorization', 'Bearer test-secret')
        .set('X-Qwen-Client-Id', 'my-client')
        .send({});

      const ctx = (workspace.initWorkspace as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as WorkspaceRequestContext;
      expect(ctx.originatorClientId).toBe('my-client');
      expect(ctx.route).toBe('POST /workspace/init');
      expect(ctx.workspaceCwd).toBe(WS_BOUND);
    });

    // 【補足】認証ヘッダー無しなら 401 で拒否し、サービスが一切呼ばれない（ファイルが作られない）ことを確認する。
    // 認証チェックが処理より前に行われる保証として重要。
    it('401 without bearer token on token-protected daemon', async () => {
      const { app, workspace } = createTestApp({ token: 'test-secret' });
      const res = await request(app)
        .post('/workspace/init')
        .set(hostHeader())
        .send({});

      expect(res.status).toBe(401);
      expect(workspace.initWorkspace).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Cross-cutting: workspace service is NOT called on the bridge
  // -------------------------------------------------------------------------
  // （日本語: 横断的な確認 — ワークスペース操作はブリッジ側では呼ばれない）

  // 【補足】偽ブリッジにも同名メソッド（getWorkspaceMcpStatus 等）が存在するため、ルートが
  // 古い経路（ブリッジ直呼び）ではなく注入されたワークスペースサービスを使っていることを確かめる。
  // 【注意: 実装との差異】説明は「ブリッジは呼ばれない」だが、各テストはサービスが呼ばれたことのみを
  // 検証しており、bridge 側のメソッドが呼ばれていないことまでは assert していない。
  describe('workspace service isolation from bridge', () => {
    it('GET /workspace/mcp uses injected workspace service, not bridge', async () => {
      const { app, workspace } = createTestApp();
      await request(app).get('/workspace/mcp').set(hostHeader());

      // The workspace service should be called
      // ワークスペースサービスが呼ばれているはず
      expect(workspace.getWorkspaceMcpStatus).toHaveBeenCalledTimes(1);
    });

    it('GET /workspace/skills uses injected workspace service, not bridge', async () => {
      const { app, workspace } = createTestApp();
      await request(app).get('/workspace/skills').set(hostHeader());

      expect(workspace.getWorkspaceSkillsStatus).toHaveBeenCalledTimes(1);
    });
  });
});
