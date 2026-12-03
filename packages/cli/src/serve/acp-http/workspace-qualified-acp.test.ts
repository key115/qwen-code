/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）HTTP/WebSocket エンドポイントのうち、
// ワークスペース指定付きのルート `/workspaces/:workspace/acp`（およびその上の Voice WS 等）の結合テスト。
// acp-http/index.ts の mountAcpHttp() を本物の Express サーバーに載せ、実際に fetch / WebSocket で
// アクセスして検証する。デーモン（qwen serve）は 1 プロセスで複数ワークスペースを扱えるため、
// 各ワークスペースは workspace-registry.ts の WorkspaceRuntime（専用の bridge・環境変数・ストレージ）を持つ。
// このテストの主な観点:
//   1. ルーティング: id / URL エンコードした cwd でワークスペースを選び、正しい bridge に届くこと
//   2. 分離: 接続・セッション・シェル・環境変数（プロキシ）・保存データが他ワークスペースへ漏れないこと
//   3. 拒否: 未知（400 workspace_mismatch）・未信頼（403 untrusted_workspace）・Live ランタイム・dispose 後（503）
//   4. ランタイム差し替え（世代 generation）中の巻き戻し、ドレイン（draining）、マウントの破棄と再作成
//   5. SSE 同時接続上限（admission）下での plural マウントと追加 WS ルートの扱い（issue #17554）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { promises as fsp } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import WebSocket from 'ws';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core';
import { type AcpHttpHandle, mountAcpHttp } from './index.js';
import { DeviceFlowRegistry } from '../auth/device-flow.js';
import { CdpTunnelRegistry } from '../cdp-tunnel/cdp-tunnel-registry.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
  type WorkspaceRuntimeEnvMetadata,
} from '../workspace-registry.js';
import { ClientMcpSenderRegistry } from './client-mcp-sender-registry.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { createSessionOrganizationService } from '../session-organization-helpers.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';
import { resolveSseAdmissionCaps } from '../daemon-status.js';
import { countSseStream, getSseOccupancy } from '../sse-occupancy.js';

// 【補足】vi.hoisted() はこの値を vi.mock() のファクトリより先に初期化するための仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、通常の const だと参照時に未初期化になる。
const setupGithubMock = vi.hoisted(() => vi.fn());

// 【補足】stderr ログ出力をモック化し、テストでログ内容を検証できるようにする（実際の出力も抑制）。
// setup-github はワークスペースに GitHub 連携をセットアップする処理。本物はネットワーク・ファイル操作を
// 行うため、他の export は本物のまま（importOriginal）setupGithub だけを差し替える。
vi.mock('../../utils/stdioHelpers.js', () => ({ writeStderrLine: vi.fn() }));
vi.mock('../../services/setup-github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/setup-github.js')>()),
  setupGithub: setupGithubMock,
}));

// 【補足】「親プロセスの環境変数をそのまま使う」ワークスペースの環境設定。これに対し
// 'runtime-overlay' はワークスペース専用の環境変数（effectiveEnv）だけを使うモード。
const PARENT_ENV: WorkspaceRuntimeEnvMetadata = {
  mode: 'parent-process',
  overlayKeys: [],
};

// 【補足】HttpAcpBridge（ACP リクエストを実際のエージェント子プロセスへ橋渡しする層）の偽物を作る。
// spawnOrAttach は cwd が '/ws-b' なら 'secondary-*'、それ以外は 'primary-*' の ID を返すので、
// どのワークスペースの bridge に届いたかをテストで見分けられる。getSessionSummary は常に
// 「セッションなし」を投げ、保存済みセッションのディスク読み込み経路を通るようにしている【推測】。
// `as unknown as HttpAcpBridge` は一部メソッドだけの偽物を型に合わせるための二段キャスト。
function makeBridge(): HttpAcpBridge {
  return {
    spawnOrAttach: vi.fn(
      async (req: { workspaceCwd: string; sessionId?: string }) => ({
        sessionId:
          req.sessionId ??
          (req.workspaceCwd === '/ws-b'
            ? 'secondary-session'
            : 'primary-session'),
        workspaceCwd: req.workspaceCwd,
        attached: false,
        clientId:
          req.workspaceCwd === '/ws-b' ? 'secondary-client' : 'primary-client',
      }),
    ),
    getSessionSummary: vi.fn((sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    }),
    killSession: vi.fn(async () => true),
    detachClient: vi.fn(async () => {}),
    getSessionCatalogVersion: vi.fn(() => ({
      generation: 'wq-acp-fake-catalog-generation',
      revision: 0,
    })),
    markSessionCatalogChanged: vi.fn(),
    executeShellCommand: vi.fn(async () => ({
      exitCode: 0,
      output: 'ok',
      aborted: false,
    })),
    isWorkspaceMemoryRememberAvailable: vi.fn(async () => true),
    runWorkspaceMemoryRemember: vi.fn(async () => ({
      filesTouched: [],
      touchedScopes: [],
    })),
    runWorkspaceMemoryForget: vi.fn(async () => ({
      summary: 'forgot',
      removedEntries: [],
      touchedTopics: [],
      touchedScopes: [],
    })),
    publishWorkspaceEvent: vi.fn(),
  } as unknown as HttpAcpBridge;
}

// 【補足】テスト用の WorkspaceRuntime（1 ワークスペース分の実行環境）を組み立てる。
// primary: デーモン起動時の既定ワークスペースか、trusted: フォルダ信頼済みか、env: 環境変数の扱い、
// provenance: 由来（'live-conversation' なら Live 会話専用ランタイム）。
// `...(cond ? { x } : {})` は条件付きでプロパティを追加するスプレッド構文のイディオム。
function makeRuntime(input: {
  id: string;
  cwd: string;
  primary: boolean;
  trusted: boolean;
  bridge: HttpAcpBridge;
  sessionRuntimeBaseDir?: string;
  env?: WorkspaceRuntimeEnvMetadata;
  provenance?: WorkspaceRuntime['provenance'];
}): WorkspaceRuntime {
  return {
    workspaceId: input.id,
    workspaceCwd: input.cwd,
    sessionRuntimeBaseDir:
      input.sessionRuntimeBaseDir ?? Storage.getRuntimeBaseDir(),
    primary: input.primary,
    trusted: input.trusted,
    env: input.env ?? PARENT_ENV,
    bridge: input.bridge,
    workspaceService: {} as unknown as DaemonWorkspaceService,
    routeFileSystemFactory: {
      assertCanWrite: () => {},
      forRequest: () => ({}),
    } as unknown as WorkspaceFileSystemFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    ...(input.provenance ? { provenance: input.provenance } : {}),
  };
}

// 【補足】ACP 接続の最初に送る JSON-RPC の initialize リクエスト（id=1）。
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
});

// 【補足】指定 cwd のプロジェクト用ディレクトリ配下 chats/<sessionId>.jsonl に、保存済みセッションの
// 履歴ファイル（JSON Lines 形式）を書き出す。session/load・session/list・組織化（ピン留め）など、
// ディスク上のセッションを読む処理のテストデータとして使う。metadata があれば親セッションや
// 起点（session_source）を示す system レコードも追加する。
async function writeStoredSession(
  sessionId: string,
  cwd: string,
  metadata: {
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
  } = {},
) {
  const chatsDir = path.join(new Storage(cwd).getProjectDir(), 'chats');
  await fsp.mkdir(chatsDir, { recursive: true });
  const records: unknown[] = [
    {
      uuid: `${sessionId}-user-1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'secondary session' }] },
      cwd,
    },
  ];
  if (metadata.parentSessionId) {
    records.push({
      uuid: `${sessionId}-parent-1`,
      parentUuid: `${sessionId}-user-1`,
      sessionId,
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'system',
      subtype: 'parent_session',
      systemPayload: { parentSessionId: metadata.parentSessionId },
      cwd,
    });
  }
  if (metadata.sourceType) {
    records.push({
      uuid: `${sessionId}-source-1`,
      parentUuid: `${sessionId}-user-1`,
      sessionId,
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      systemPayload: {
        sourceType: metadata.sourceType,
        ...(metadata.sourceId ? { sourceId: metadata.sourceId } : {}),
      },
      cwd,
    });
  }
  await fsp.writeFile(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
}

// 【補足】メインのテストスイート。ワークスペースは 3 つ用意する:
//   - primary-id（/ws）: 既定ワークスペース。従来の `/acp` でもアクセスされる
//   - secondary-id（/ws-b）: 信頼済み。専用のプロキシ環境変数（runtime-overlay）を持つ
//   - untrusted-id（/ws-c）: 未信頼。アクセスは 403 になるべき
describe('workspace-qualified ACP (/workspaces/:workspace/acp)', () => {
  let server: Server;
  let base: string;
  let port: number;
  let handle: AcpHttpHandle | undefined;
  let deviceFlowRegistry: DeviceFlowRegistry | undefined;
  let cdpRegistry: CdpTunnelRegistry;
  let checkRate: ReturnType<typeof vi.fn>;
  let primaryBridge: HttpAcpBridge;
  let secondaryBridge: HttpAcpBridge;
  let workspaceRegistry: ReturnType<typeof createWorkspaceRegistry>;
  let secondaryRuntime: WorkspaceRuntime;
  let workspaceVoiceConnection: ReturnType<typeof vi.fn>;
  let materializeLiveConversationDirectory: ReturnType<typeof vi.fn>;
  let activeLiveSessionIds: Set<string>;
  let runtimeDir: string;
  let previousRuntimeDir: string | undefined;

  // 【補足】各テスト前の準備: 一時ディレクトリを QWEN_RUNTIME_DIR に設定してセッション保存先を隔離し、
  // 偽 bridge とワークスペースレジストリを作り、mountAcpHttp() を Express に載せてランダムポート（0）で起動する。
  beforeEach(async () => {
    previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-workspace-qualified-acp-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    setupGithubMock.mockReset();
    setupGithubMock.mockImplementation(async ({ cwd }: { cwd: string }) => ({
      kind: 'github_setup',
      workspaceCwd: cwd,
      gitRepoRoot: cwd,
      releaseTag: 'v1.2.3',
      readmeUrl: 'https://example.test/readme',
      workflows: [],
      gitignore: { path: '.gitignore', status: 'unchanged' },
      warnings: [],
    }));
    primaryBridge = makeBridge();
    secondaryBridge = makeBridge();
    const untrustedBridge = makeBridge();

    secondaryRuntime = makeRuntime({
      id: 'secondary-id',
      cwd: '/ws-b',
      primary: false,
      trusted: true,
      bridge: secondaryBridge,
      env: {
        mode: 'runtime-overlay',
        overlayKeys: ['HTTPS_PROXY'],
        effectiveEnv: {
          HTTPS_PROXY: 'http://secondary-proxy.example:8080',
        },
      },
    });
    workspaceRegistry = createWorkspaceRegistry([
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: primaryBridge,
        env: PARENT_ENV,
      }),
      secondaryRuntime,
      makeRuntime({
        id: 'untrusted-id',
        cwd: '/ws-c',
        primary: false,
        trusted: false,
        bridge: untrustedBridge,
      }),
    ]);

    // 【補足】デバイスフロー認証（OAuth Device Flow）のレジストリ。タイマーは無効化した偽物を渡し、
    // テスト中に定期処理が動かないようにしている。
    deviceFlowRegistry = new DeviceFlowRegistry({
      events: { publish: () => {} },
      resolveProvider: () => undefined,
      scheduleInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearScheduledInterval: () => {},
    });
    cdpRegistry = new CdpTunnelRegistry();
    // 【補足】checkRate はレート制限の判定関数。常に true（許可）を返しつつ、呼ばれたキーを記録して
    // 「ワークスペースごとに別々に計量されているか」を検証する。
    checkRate = vi.fn().mockReturnValue(true);
    // 【補足】Voice（音声）WS 接続の偽ハンドラ。受け取ったランタイムの cwd を送り返してすぐ閉じるので、
    // どのワークスペースにルーティングされたかを確認できる。
    workspaceVoiceConnection = vi.fn(
      (runtime: WorkspaceRuntime, ws: WebSocket) => {
        ws.send(JSON.stringify({ workspaceCwd: runtime.workspaceCwd }));
        ws.close(1000, 'done');
      },
    );
    // 【補足】Live 会話（liveSessionIsolation）用の偽実装。会話ごとのディレクトリを返す。
    materializeLiveConversationDirectory = vi.fn(
      async (sessionId: string) => `/live-root/conversation-${sessionId}`,
    );
    activeLiveSessionIds = new Set();

    const app = express();
    app.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    // 【補足】mountAcpHttp() が ACP ルート一式（POST/GET/DELETE /acp、WS upgrade、/workspaces/:workspace/acp 等）を
    // Express アプリに登録し、操作用のハンドル（dispose・getSnapshot・ドレイン制御など）を返す。
    // requestedSessionIdAdmission は「呼び出し側が指定したセッション ID」の重複作成を全ワークスペース横断で
    // 防ぐ仕組み。extraWsRoutes はテスト用の追加 WS ルート（bypassPrimaryDrain の有無でドレイン時の挙動が異なる）。
    handle = mountAcpHttp(app, primaryBridge, {
      boundWorkspace: '/ws',
      workspace: {} as unknown as DaemonWorkspaceService,
      fsFactory: workspaceRegistry.primary.routeFileSystemFactory,
      enabled: true,
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () =>
          workspaceRegistry.listManaged().map((runtime) => runtime.bridge),
        getPersistenceTargets: () =>
          workspaceRegistry.listManaged().map((runtime) => ({
            workspaceCwd: runtime.workspaceCwd,
            runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          })),
        getBridgeWorkspaceId: (bridge) =>
          workspaceRegistry
            .listEntries()
            .find((entry) => entry.current?.runtime.bridge === bridge)
            ?.workspaceId,
      }),
      daemonEnv: {
        ...process.env,
        HTTPS_PROXY: 'http://primary-proxy.example:8080',
      },
      workspaceRegistry,
      extraWsRoutes: [
        {
          path: '/test-extra',
          bypassPrimaryDrain: true,
          onConnection: (ws) => {
            ws.send('extra-ready');
            ws.close(1000, 'done');
          },
        },
        { path: '/test-primary-extra', onConnection: () => {} },
      ],
      deviceFlowRegistry,
      cdpTunnelOverWs: true,
      cdpTunnelRegistry: cdpRegistry,
      checkRate,
      sessionShellCommandEnabled: true,
      workspaceRememberLane: new WorkspaceRememberTaskLane(primaryBridge),
      workspaceVoiceConnection,
      liveSessionIsolation: {
        materializeConversationDirectory: materializeLiveConversationDirectory,
        isSessionActive: (sessionId: string) =>
          activeLiveSessionIds.has(sessionId),
      },
    });

    // 【補足】Express のサーバーが listen（ポート 0＝空きポートを自動割当）し終えたら、WS upgrade を
    // 処理できるようハンドルをサーバーに接続する（attachServer）。
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        handle?.attachServer(server);
        resolve();
      });
    });
    base = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    handle?.dispose();
    deviceFlowRegistry?.dispose();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    if (previousRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
    }
    await fsp.rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】ここから下はテスト用ヘルパー。postInitialize は HTTP の POST で initialize を送り、
  // レスポンスヘッダー acp-connection-id で接続 ID を受け取る（HTTP トランスポートの接続開始）。
  async function postInitialize(pathname: string): Promise<Response> {
    return fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: INITIALIZE,
    });
  }

  // 【補足】既存の接続 ID を付けて任意の JSON-RPC（未知メソッド）を POST する。レート計量の確認に使う。
  async function postMessage(
    pathname: string,
    connectionId: string,
    id: number,
  ): Promise<Response> {
    return fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'acp-connection-id': connectionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'unknown/mutation',
      }),
    });
  }

  // 【補足】WS で接続し、initialize の応答（id=1）を受けたら request を送り、同じ id の応答で resolve する。
  // 途中のサーバー通知（id が違うメッセージ）は無視する。
  async function sendWsRequest(
    pathname: string,
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {
        handshakeTimeout: 2000,
      });
      ws.on('open', () => ws.send(INITIALIZE));
      ws.on('message', (data: WebSocket.RawData) => {
        try {
          const message = JSON.parse(data.toString()) as Record<
            string,
            unknown
          >;
          if (message['id'] === 1) {
            ws.send(JSON.stringify(request));
            return;
          }
          if (message['id'] === request['id']) {
            ws.close();
            resolve(message);
          }
        } catch (err) {
          ws.terminate();
          reject(err as Error);
        }
      });
      ws.on('error', reject);
    });
  }

  // 【補足】sendWsRequest の複数版。1 本の WS 接続上で requests を順番に送り、それぞれの応答を待ってから
  // 次を送る。同じ接続で作ったセッションを次のリクエストで使う（session/new → shell など）テストに使う。
  async function sendWsRequests(
    pathname: string,
    requests: Array<Record<string, unknown>>,
  ): Promise<Array<Record<string, unknown>>> {
    return new Promise((resolve, reject) => {
      const responses: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {
        handshakeTimeout: 2000,
      });
      ws.on('open', () => ws.send(INITIALIZE));
      ws.on('message', (data: WebSocket.RawData) => {
        try {
          const message = JSON.parse(data.toString()) as Record<
            string,
            unknown
          >;
          if (message['id'] === 1) {
            ws.send(JSON.stringify(requests[0]));
            return;
          }
          const request = requests[responses.length];
          if (message['id'] !== request?.['id']) return;
          responses.push(message);
          if (responses.length === requests.length) {
            ws.close();
            resolve(responses);
            return;
          }
          ws.send(JSON.stringify(requests[responses.length]));
        } catch (err) {
          ws.terminate();
          reject(err as Error);
        }
      });
      ws.on('error', reject);
    });
  }

  // 【補足】WS で initialize だけを送り、最初に届いたメッセージ（initialize の応答）を返す。
  async function initializeWs(pathname: string): Promise<{
    result?: {
      protocolVersion?: number;
      agentCapabilities?: {
        _meta?: { qwen?: { workspaceCwd?: string } };
      };
    };
    error?: {
      data?: { code?: string; workspaceCwd?: string };
    };
  }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {
        handshakeTimeout: 2000,
      });
      ws.on('open', () => ws.send(INITIALIZE));
      ws.on('message', (data: WebSocket.RawData) => {
        try {
          resolve(JSON.parse(data.toString()));
        } catch (err) {
          reject(err as Error);
        } finally {
          ws.close();
        }
      });
      ws.on('error', reject);
    });
  }

  // 【補足】id 指定で信頼済みの secondary ワークスペースに initialize が届き、接続が確立してログが出ること。
  it('routes initialize to a trusted secondary workspace by id', async () => {
    vi.mocked(writeStderrLine).mockClear();
    const res = await postInitialize('/workspaces/secondary-id/acp');
    expect(res.status).toBe(200);
    expect(res.headers.get('acp-connection-id')).toBeTruthy();
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        '/workspaces/secondary-id/acp connection established',
      ),
    );
  });

  // 【補足】setup-github に渡すプロキシ設定が、各ワークスペースの環境から取られること。
  // secondary は自分の overlay のプロキシ、primary（parent-process）はデーモン環境のプロキシを使い、
  // 互いに混ざらないこと（別ワークスペースのプロキシで外部通信してしまうのを防ぐ）。
  it('uses daemon env for parent-process setup-github without leaking into overlays', async () => {
    const secondary = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });
    expect(secondary['result']).toMatchObject({ workspaceCwd: '/ws-b' });
    expect(setupGithubMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cwd: '/ws-b',
        proxy: 'http://secondary-proxy.example:8080',
      }),
    );

    const primary = await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });
    expect(primary['result']).toMatchObject({ workspaceCwd: '/ws' });
    expect(setupGithubMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cwd: '/ws',
        proxy: 'http://primary-proxy.example:8080',
      }),
    );
  });

  // 【補足】overlay が空のワークスペースでも、デーモンの環境変数（primary のプロキシ）にフォールバックせず
  // proxy が undefined のままであること。「空 = 親の環境を使う」と誤解されないことの確認。
  it('keeps empty runtime overlays isolated from daemon env', async () => {
    workspaceRegistry.add(
      makeRuntime({
        id: 'empty-overlay-id',
        cwd: '/ws-empty',
        primary: false,
        trusted: true,
        bridge: makeBridge(),
        env: { mode: 'runtime-overlay', overlayKeys: [] },
      }),
    );

    const response = await sendWsRequest('/workspaces/empty-overlay-id/acp', {
      jsonrpc: '2.0',
      id: 4,
      method: '_qwen/workspace/setup-github',
      params: { consent: true },
    });

    expect(response['result']).toMatchObject({ workspaceCwd: '/ws-empty' });
    expect(setupGithubMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: '/ws-empty', proxy: undefined }),
    );
  });

  // 【補足】ワークスペース指定には id だけでなく URL エンコードした cwd（%2Fws-b）も使えること。
  it('routes initialize to a trusted secondary workspace by encoded cwd', async () => {
    const res = await postInitialize(
      `/workspaces/${encodeURIComponent('/ws-b')}/acp`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('acp-connection-id')).toBeTruthy();
  });

  // 【補足】レート制限がワークスペースのマウントごとに別のキーで計量されること（HTTP）。
  // 片方のワークスペースの大量アクセスが、もう片方のレート枠を食いつぶさないようにするため。
  it('meters HTTP requests independently across workspace mounts', async () => {
    const primary = await postInitialize('/acp');
    const secondary = await postInitialize('/workspaces/secondary-id/acp');
    const primaryId = primary.headers.get('acp-connection-id');
    const secondaryId = secondary.headers.get('acp-connection-id');
    expect(primaryId).toBeTruthy();
    expect(secondaryId).toBeTruthy();
    checkRate.mockClear();

    // 【補足】`primaryId!` の `!` は non-null アサーション（null でないとコンパイラに伝える。実行時の検査は無い）。
    await postMessage('/acp', primaryId!, 2);
    await postMessage('/workspaces/secondary-id/acp', secondaryId!, 3);

    expect(checkRate).toHaveBeenCalledTimes(2);
    const keys = checkRate.mock.calls.map(([key]) => key as string);
    expect(new Set(keys).size).toBe(2);
  });

  // 【補足】同じくレート計量の分離を WS トランスポートで確認する。
  it('meters WS requests independently across workspace mounts', async () => {
    checkRate.mockClear();
    await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'unknown/mutation',
    });
    await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'unknown/mutation',
    });

    expect(checkRate).toHaveBeenCalledTimes(2);
    const keys = checkRate.mock.calls.map(([key]) => key as string);
    expect(new Set(keys).size).toBe(2);
  });

  // 【補足】ワークスペース指定ルートでも、POST（initialize）→ GET（SSE ストリーム）→ DELETE（切断）の
  // 接続ライフサイクル全体が動き、切断後に接続数が 0 になること。
  it('opens and deletes a connection through qualified GET and DELETE', async () => {
    const initialized = await postInitialize('/workspaces/secondary-id/acp');
    const connectionId = initialized.headers.get('acp-connection-id');
    expect(connectionId).toBeTruthy();

    const stream = await fetch(`${base}/workspaces/secondary-id/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connectionId!,
      },
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    await stream.body?.cancel();

    const deleted = await fetch(`${base}/workspaces/secondary-id/acp`, {
      method: 'DELETE',
      headers: { 'acp-connection-id': connectionId! },
    });
    expect(deleted.status).toBe(202);
    expect(handle!.getSnapshot().connectionCount).toBe(0);
  });

  // 【補足】secondary で作った接続 ID を primary の `/acp` で使っても見つからない（404）こと。
  // 接続はマウント（ワークスペース）ごとに分離されている。
  it('does not resolve a secondary connection on the primary mount', async () => {
    const initialized = await postInitialize('/workspaces/secondary-id/acp');
    const connectionId = initialized.headers.get('acp-connection-id');
    expect(connectionId).toBeTruthy();

    const primary = await fetch(`${base}/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connectionId!,
      },
    });
    expect(primary.status).toBe(404);
  });

  // 【補足】ACP シェル（_qwen/session/shell）が、その接続のワークスペースの bridge でだけ実行されること。
  // secondary のセッション ID を primary 側の接続から指定しても実行されない（-32602 = 無効なパラメータ）。
  // 別ワークスペースのセッションでコマンドを実行できてしまうとセキュリティ上の問題になる。
  it('keeps ACP shell scoped to the workspace-qualified connection', async () => {
    const secondary = await sendWsRequests('/workspaces/secondary-id/acp', [
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { workspaceCwd: '/ws-b' },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: '_qwen/session/shell',
        params: { sessionId: 'secondary-session', command: 'pwd' },
      },
    ]);
    expect(secondary[1]?.['result']).toMatchObject({
      exitCode: 0,
      output: 'ok',
    });
    expect(secondaryBridge.executeShellCommand).toHaveBeenCalledWith(
      'secondary-session',
      'pwd',
      expect.any(AbortSignal),
      expect.objectContaining({ clientId: 'secondary-client' }),
    );
    expect(primaryBridge.executeShellCommand).not.toHaveBeenCalled();

    const primary = await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 4,
      method: '_qwen/session/shell',
      params: { sessionId: 'secondary-session', command: 'pwd' },
    });
    expect(primary['error']).toMatchObject({ code: -32602 });
    expect(primaryBridge.executeShellCommand).not.toHaveBeenCalled();
  });

  // 【補足】クライアントが指定したセッション ID（_meta の 'qwen-code/sessionId'）の予約は全マウント共通であること。
  // 手順: primary で作成中（primaryGate で停止）の ID を secondary でも作ろうとすると、
  // 409 session_id_conflict（pending）で拒否され、secondary の bridge は呼ばれない。最後に primary を完了させる。
  it('shares caller-supplied sessionId admission across primary and qualified mounts', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440181';
    // 【補足】`let x!: T` は「後で必ず代入される」と宣言する明確な代入アサーション。Promise の resolve 関数を
    // 外へ取り出し、テスト側から任意のタイミングで処理を進めるための定番パターン。
    let releasePrimary!: () => void;
    const primaryGate = new Promise<void>((resolve) => {
      releasePrimary = resolve;
    });
    vi.mocked(primaryBridge.spawnOrAttach).mockImplementationOnce(
      async (request) => {
        await primaryGate;
        return {
          sessionId: request.sessionId!,
          workspaceCwd: request.workspaceCwd,
          attached: false,
          clientId: 'primary-client',
        };
      },
    );

    const primary = sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        workspaceCwd: '/ws',
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    await vi.waitFor(() =>
      expect(primaryBridge.spawnOrAttach).toHaveBeenCalledOnce(),
    );

    const secondary = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/new',
      params: {
        workspaceCwd: '/ws-b',
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    expect(secondary['error']).toMatchObject({
      code: -32602,
      data: {
        httpStatus: 409,
        errorKind: 'session_id_conflict',
        conflict: 'pending',
      },
    });
    expect(secondaryBridge.spawnOrAttach).not.toHaveBeenCalled();

    releasePrimary();
    await expect(primary).resolves.toMatchObject({
      result: { sessionId },
    });
  });

  // 【補足】セッション復元（load/resume）の受付は、ランタイム差し替え前の「具体的な bridge の世代」で管理されること。
  // 手順:
  //   1. 旧 bridge で session/load を開始し、restoreGate で止めておく
  //   2. その間にレジストリで primary ランタイムを新 bridge へ差し替える（beginReplacement → activateReplacement）
  //   3. 同じセッションの session/resume は 409 session_workspace_conflict（pending）で拒否される
  //   4. 旧 load を完了させると、世代が変わったため 503 workspace_runtime_unavailable（再試行可）になり、
  //      旧 bridge 上のセッションは killSession で後始末される
  it('uses the concrete primary bridge generation for restore admission', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440182';
    await writeStoredSession(sessionId, '/ws');
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    primaryBridge.loadSession = vi.fn(async (request) => {
      await restoreGate;
      return {
        sessionId,
        workspaceCwd: request.workspaceCwd,
        attached: false,
        clientId: request.clientId ?? 'old-primary-client',
        state: {},
        hasActivePrompt: false,
      };
    });

    const first = sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/load',
      params: { sessionId, workspaceCwd: '/ws' },
    });
    await vi.waitFor(() =>
      expect(primaryBridge.loadSession).toHaveBeenCalledOnce(),
    );

    const entry = workspaceRegistry.primaryEntry;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    const replacementBridge = makeBridge();
    replacementBridge.resumeSession = vi.fn(async (request) => ({
      sessionId,
      workspaceCwd: request.workspaceCwd,
      attached: false,
      clientId: request.clientId ?? 'new-primary-client',
      state: {},
      hasActivePrompt: false,
    }));
    workspaceRegistry.activateReplacement(
      entry,
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: replacementBridge,
      }),
      'policy-2',
    );

    const second = await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/resume',
      params: { sessionId, workspaceCwd: '/ws' },
    });
    expect(second['error']).toMatchObject({
      code: -32602,
      data: {
        httpStatus: 409,
        errorKind: 'session_workspace_conflict',
        conflict: 'pending',
        workspaceId: 'primary-id',
      },
    });
    expect(replacementBridge.resumeSession).not.toHaveBeenCalled();

    releaseRestore();
    await expect(first).resolves.toMatchObject({
      error: {
        code: -32603,
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          retryable: true,
        },
      },
    });
    expect(primaryBridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
  });

  // 【補足】it.each は同じテストを引数を変えて複数回実行する（ここでは load と resume）。
  // 差し替え後のランタイムが専用のストレージ（sessionRuntimeBaseDir）を持つ場合、復元処理がその
  // ストレージを参照する状態（Storage.getRuntimeBaseDir()）で実行されることを確認する。
  it.each(['load', 'resume'] as const)(
    'restores session/%s in the selected runtime storage',
    async (action) => {
      const sessionId =
        action === 'load'
          ? '550e8400-e29b-41d4-a716-446655440191'
          : '550e8400-e29b-41d4-a716-446655440192';
      const replacementRuntimeBaseDir = path.join(
        runtimeDir,
        'replacement-runtime',
      );
      await Storage.runWithResolvedRuntimeBaseDir(
        replacementRuntimeBaseDir,
        () => writeStoredSession(sessionId, '/ws'),
      );

      const replacementBridge = makeBridge();
      const restoreSession = vi.fn(
        async (request: { workspaceCwd: string; clientId?: string }) => {
          expect(Storage.getRuntimeBaseDir()).toBe(replacementRuntimeBaseDir);
          return {
            sessionId,
            workspaceCwd: request.workspaceCwd,
            attached: false,
            clientId: request.clientId ?? 'replacement-client',
            state: {},
            hasActivePrompt: false,
          };
        },
      );
      Object.assign(replacementBridge, {
        loadSession: action === 'load' ? restoreSession : vi.fn(),
        resumeSession: action === 'resume' ? restoreSession : vi.fn(),
        getSessionContextStatus: vi.fn(async () => ({ state: {} })),
      });

      const entry = workspaceRegistry.primaryEntry;
      expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
      workspaceRegistry.activateReplacement(
        entry,
        makeRuntime({
          id: 'primary-id',
          cwd: '/ws',
          primary: true,
          trusted: true,
          bridge: replacementBridge,
          sessionRuntimeBaseDir: replacementRuntimeBaseDir,
        }),
        'policy-2',
      );

      const response = await sendWsRequest('/acp', {
        jsonrpc: '2.0',
        id: 2,
        method: `session/${action}`,
        params: { sessionId, workspaceCwd: '/ws' },
      });

      expect(response['error']).toBeUndefined();
      expect(response['result']).toMatchObject({
        sessionId,
        workspaceCwd: '/ws',
        attached: false,
        clientId: expect.any(String),
      });
      expect(restoreSession).toHaveBeenCalledOnce();
    },
  );

  // 【補足】session/new の応答を組み立てている最中（getSessionContextStatus 待ち）にランタイムが差し替わったら、
  // 作成したセッションを旧 bridge で killSession して巻き戻し、503 再試行可エラーを返すこと。
  // 古い世代のセッションが取り残され、存在しない bridge に紐づくのを防ぐ。
  it('rolls back session/new when its generation changes while building the response', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440183';
    let releaseContext!: () => void;
    const contextGate = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });
    primaryBridge.getSessionContextStatus = vi.fn(async () => {
      await contextGate;
      return { v: 1 as const, sessionId, workspaceCwd: '/ws', state: {} };
    });

    const pending = sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        workspaceCwd: '/ws',
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    await vi.waitFor(() =>
      expect(primaryBridge.getSessionContextStatus).toHaveBeenCalledOnce(),
    );

    const entry = workspaceRegistry.primaryEntry;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    workspaceRegistry.activateReplacement(
      entry,
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: makeBridge(),
      }),
      'policy-2',
    );
    releaseContext();

    await expect(pending).resolves.toMatchObject({
      error: {
        code: -32603,
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          retryable: true,
        },
      },
    });
    expect(primaryBridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
  });

  // 【補足】session/fork（セッションの分岐）中に差し替えが起きた場合も、分岐を作った旧 bridge 側で
  // 巻き戻し（killSession）し、新 bridge には触れないこと。
  it('rolls back session/fork through the bridge generation that created it', async () => {
    let releaseFork!: () => void;
    const forkGate = new Promise<void>((resolve) => {
      releaseFork = resolve;
    });
    primaryBridge.branchSession = vi.fn(async (sessionId) => {
      await forkGate;
      return {
        sessionId: 'forked-primary-session',
        workspaceCwd: '/ws',
        attached: false,
        clientId: 'forked-primary-client',
        state: {},
        displayName: 'Forked primary session',
        forkedFrom: { sessionId, displayName: sessionId },
      };
    });
    const pending = sendWsRequests('/acp', [
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { workspaceCwd: '/ws' },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'session/fork',
        params: { sessionId: 'primary-session' },
      },
    ]);
    await vi.waitFor(() =>
      expect(primaryBridge.branchSession).toHaveBeenCalledOnce(),
    );

    const replacementBridge = makeBridge();
    const entry = workspaceRegistry.primaryEntry;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    workspaceRegistry.activateReplacement(
      entry,
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: replacementBridge,
      }),
      'policy-2',
    );
    releaseFork();

    const responses = await pending;
    expect(responses[1]).toMatchObject({
      error: {
        code: -32603,
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          retryable: true,
        },
      },
    });
    expect(primaryBridge.killSession).toHaveBeenCalledWith(
      'forked-primary-session',
      { requireZeroAttaches: true },
    );
    expect(replacementBridge.killSession).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース指定マウントでも、レジストリの世代ガードが効くこと。secondary の差し替えを
  // 開始（beginReplacement）しただけで、作成中の session/new は巻き戻されて 503 になる。
  it('uses the registry generation guard for qualified ACP mounts', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440184';
    let releaseContext!: () => void;
    const contextGate = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });
    secondaryBridge.getSessionContextStatus = vi.fn(async () => {
      await contextGate;
      return { v: 1 as const, sessionId, workspaceCwd: '/ws-b', state: {} };
    });

    const pending = sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        workspaceCwd: '/ws-b',
        _meta: { 'qwen-code/sessionId': sessionId },
      },
    });
    await vi.waitFor(() =>
      expect(secondaryBridge.getSessionContextStatus).toHaveBeenCalledOnce(),
    );

    const entry = workspaceRegistry.getEntryByWorkspaceId('secondary-id')!;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    releaseContext();

    await expect(pending).resolves.toMatchObject({
      error: {
        code: -32603,
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          retryable: true,
        },
      },
    });
    expect(secondaryBridge.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
  });

  // 【補足】リクエスト本文の workspaceCwd が、URL で選んだワークスペースと異なる場合は拒否すること
  // （URL と本文で別のワークスペースを指して境界をすり抜けるのを防ぐ）。
  it('rejects a body workspaceCwd that differs from the selected mount', async () => {
    const response = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/list',
      params: { workspaceCwd: '/ws' },
    });

    expect(response['error']).toMatchObject({ code: -32602 });
  });

  // 【補足】セッションの「組織化」情報（ピン留め等）が、選んだワークスペースの保存先にだけ書かれること。
  // secondary でピン留め → 一覧に反映。primary の `/acp` からは同じセッションを更新できず、
  // primary のスナップショットにも現れない。
  it('updates persisted organization in the selected workspace only', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440180';
    await writeStoredSession(sessionId, '/ws-b');

    const response = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/session/update_organization',
      params: { sessionId, isPinned: true },
    });

    expect(response['result']).toMatchObject({ sessionId, isPinned: true });
    const listed = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/list',
      params: { view: 'organized', group: 'pinned' },
    });
    expect(listed['result']).toMatchObject({
      sessions: [expect.objectContaining({ sessionId, isPinned: true })],
    });

    const legacy = await sendWsRequest('/acp', {
      jsonrpc: '2.0',
      id: 4,
      method: '_qwen/session/update_organization',
      params: { sessionId, isPinned: false },
    });
    expect(legacy['error']).toMatchObject({ code: -32602 });

    const secondarySnapshot =
      await createSessionOrganizationService('/ws-b').readSnapshot();
    const primarySnapshot =
      await createSessionOrganizationService('/ws').readSnapshot();
    expect(secondarySnapshot.sessions.get(sessionId)).toMatchObject({
      isPinned: true,
    });
    expect(primarySnapshot.sessions.has(sessionId)).toBe(false);
  });

  // 【補足】未信頼ワークスペースへのアクセスは 403 untrusted_workspace で拒否されること。
  it('rejects an untrusted workspace with 403 untrusted_workspace', async () => {
    const res = await postInitialize('/workspaces/untrusted-id/acp');
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('untrusted_workspace');
  });

  // 【補足】存在しないワークスペースの指定は 400 workspace_mismatch になること。
  it('rejects an unknown workspace selector with 400 workspace_mismatch', async () => {
    const res = await postInitialize(
      `/workspaces/${encodeURIComponent('/does-not-exist')}/acp`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('workspace_mismatch');
  });

  // 【補足】primary を id で指定しても、従来の `/acp` と同じ primary マウントに届くこと。
  it('routes the primary selector to the primary mount', async () => {
    const res = await postInitialize('/workspaces/primary-id/acp');
    expect(res.status).toBe(200);
  });

  // 【補足】後方互換: 従来のワークスペース指定なし `/acp` も引き続き動くこと。
  it('keeps legacy /acp working', async () => {
    const res = await postInitialize('/acp');
    expect(res.status).toBe(200);
  });

  // 【補足】Live 会話用ランタイム（provenance: 'live-conversation'）には、ワークスペース指定 ACP / WS /
  // Voice のいずれからもアクセスできない（400）こと。Live ランタイムは Live 機能専用の隔離環境であり、
  // 一般の ACP クライアントからセッションを操作されないようにするため。bridge が一切呼ばれないことも確認する。
  it('rejects workspace-qualified ACP access to the Live runtime', async () => {
    const liveBridge = makeBridge();
    const restoreSession = async (req: { sessionId: string }) => ({
      sessionId: req.sessionId,
      workspaceCwd: '/live-root',
      attached: req.sessionId.startsWith('live-active'),
      clientId: 'live-client',
      state: {},
      hasActivePrompt: req.sessionId.startsWith('live-active'),
      ...(req.sessionId === 'live-active'
        ? { currentCwd: '/live-root/conversation-live-active' }
        : {}),
    });
    const loadSession = vi.fn(restoreSession);
    const resumeSession = vi.fn(restoreSession);
    const changeSessionCwd = vi.fn(
      async (sessionId: string, req: { path: string }) => ({
        sessionId,
        previousCwd: '/live-root',
        newCwd: req.path,
        warnings: [],
      }),
    );
    Object.assign(liveBridge, {
      loadSession,
      resumeSession,
      changeSessionCwd,
      branchSession: vi.fn(),
      closeSession: vi.fn(async () => undefined),
      killSession: vi.fn(async () => true),
      getSessionContextStatus: vi.fn(async () => ({ state: {} })),
    });
    workspaceRegistry.add(
      makeRuntime({
        id: 'live-id',
        cwd: '/live-root',
        primary: false,
        trusted: true,
        bridge: liveBridge,
        provenance: 'live-conversation',
      }),
    );

    for (const route of [
      '/workspaces/live-id/acp',
      '/workspaces/%2Flive-root/acp',
    ]) {
      const response = await postInitialize(route);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        code: 'workspace_mismatch',
      });
    }

    await expect(
      sendWsRequest('/workspaces/live-id/acp', {
        jsonrpc: '2.0',
        id: 40,
        method: 'session/load',
        params: { sessionId: 'live-session' },
      }),
    ).rejects.toThrow('Unexpected server response: 400');
    await expect(
      sendWsRequest('/workspaces/%2Flive-root/acp', {
        jsonrpc: '2.0',
        id: 41,
        method: 'session/load',
        params: { sessionId: 'live-session' },
      }),
    ).rejects.toThrow('Unexpected server response: 400');
    for (const route of [
      '/workspaces/live-id/voice/stream',
      '/workspaces/%2Flive-root/voice/stream',
    ]) {
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, {
            handshakeTimeout: 2_000,
          });
          ws.on('open', () => {
            ws.close();
            resolve();
          });
          ws.on('error', reject);
        }),
      ).rejects.toThrow('Unexpected server response: 400');
    }
    expect(liveBridge.spawnOrAttach).not.toHaveBeenCalled();
    expect(loadSession).not.toHaveBeenCalled();
    expect(resumeSession).not.toHaveBeenCalled();
  });

  // 【補足】想定外の例外（ここでは registry.create を失敗させる）は自前で握りつぶさず Express の
  // エラーハンドラへ渡し、500 になること。
  it('forwards unexpected legacy POST failures to Express', async () => {
    vi.spyOn(handle!.registry, 'create').mockImplementationOnce(() => {
      throw new Error('unexpected registry failure');
    });

    const res = await fetch(`${base}/acp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: INITIALIZE,
    });

    expect(res.status).toBe(500);
  });

  // 【補足】ワークスペースが primary の 1 つだけの構成でも、ワークスペース指定の HTTP/WS ルートが有効であること。
  // さらに後から追加したワークスペース（dynamic-id）が、ドレイン中は 503 workspace_draining、
  // ドレイン取り消し後は 200 になることも確認する。このテストは専用のサーバーを立てて最後に片付ける。
  it('exposes qualified HTTP and WS routes with one runtime', async () => {
    const primaryBridge = makeBridge();
    const registry = createWorkspaceRegistry([
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: primaryBridge,
      }),
    ]);
    const app = express();
    app.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    const singleHandle = mountAcpHttp(app, primaryBridge, {
      boundWorkspace: '/ws',
      workspace: {} as DaemonWorkspaceService,
      enabled: true,
      workspaceRegistry: registry,
      workspaceRememberLane: new WorkspaceRememberTaskLane(primaryBridge),
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () =>
          registry.listManaged().map((runtime) => runtime.bridge),
        getPersistenceTargets: () =>
          registry.listManaged().map((runtime) => ({
            workspaceCwd: runtime.workspaceCwd,
            runtimeBaseDir: runtime.sessionRuntimeBaseDir,
          })),
        getBridgeWorkspaceId: (bridge) =>
          registry
            .listEntries()
            .find((entry) => entry.current?.runtime.bridge === bridge)
            ?.workspaceId,
      }),
    })!;
    const singleServer = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    singleHandle.attachServer(singleServer);
    const singlePort = (singleServer.address() as AddressInfo).port;

    try {
      const qualified = await fetch(
        `http://127.0.0.1:${singlePort}/workspaces/primary-id/acp`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: INITIALIZE,
        },
      );
      expect(qualified.status).toBe(200);

      const upgradeStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${singlePort}/workspaces/primary-id/acp`,
        );
        ws.on('open', () => {
          ws.close();
          resolve(101);
        });
        ws.on('unexpected-response', (_req, res) => {
          ws.terminate();
          resolve(res.statusCode ?? 0);
        });
        ws.on('error', () => resolve(0));
      });
      expect(upgradeStatus).toBe(101);

      const legacy = await fetch(`http://127.0.0.1:${singlePort}/acp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: INITIALIZE,
      });
      expect(legacy.status).toBe(200);

      registry.add(
        makeRuntime({
          id: 'dynamic-id',
          cwd: '/dynamic',
          primary: false,
          trusted: true,
          bridge: makeBridge(),
        }),
      );
      singleHandle.beginWorkspaceDrain('dynamic-id');
      const drainingDynamic = await fetch(
        `http://127.0.0.1:${singlePort}/workspaces/dynamic-id/acp`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: INITIALIZE,
        },
      );
      expect(drainingDynamic.status).toBe(503);
      await expect(drainingDynamic.json()).resolves.toMatchObject({
        code: 'workspace_draining',
      });

      singleHandle.cancelWorkspaceDrain('dynamic-id');
      const dynamic = await fetch(
        `http://127.0.0.1:${singlePort}/workspaces/dynamic-id/acp`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: INITIALIZE,
        },
      );
      expect(dynamic.status).toBe(200);
    } finally {
      singleHandle.dispose();
      singleServer.closeAllConnections?.();
      await new Promise<void>((resolve) => singleServer.close(() => resolve()));
    }
  });

  // 【補足】WS でも id 指定で secondary に届き、initialize 応答の _meta に secondary の cwd が入ること。
  it('routes a WS upgrade + initialize to a trusted secondary workspace', async () => {
    const result = await initializeWs('/workspaces/secondary-id/acp');
    expect(result.result?.protocolVersion).toBeGreaterThanOrEqual(1);
    expect(result.result?.agentCapabilities?._meta?.qwen?.workspaceCwd).toBe(
      '/ws-b',
    );
  });

  // 【補足】WS でもエンコードした cwd でワークスペースを選べること。
  it('routes a WS upgrade by encoded workspace cwd', async () => {
    const result = await initializeWs(
      `/workspaces/${encodeURIComponent('/ws-b')}/acp`,
    );
    expect(result.result?.agentCapabilities?._meta?.qwen?.workspaceCwd).toBe(
      '/ws-b',
    );
  });

  // 【補足】Voice WS（/workspaces/:workspace/voice/stream）も id とエンコード cwd の両方でルーティングされ、
  // ハンドラに secondary のランタイムそのものが渡されること。
  it('routes workspace-qualified Voice WS by id and encoded cwd', async () => {
    const connect = (selector: string) =>
      new Promise<{ workspaceCwd?: string }>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/workspaces/${selector}/voice/stream`,
          { handshakeTimeout: 2000 },
        );
        ws.on('message', (data: WebSocket.RawData) => {
          resolve(JSON.parse(data.toString()) as { workspaceCwd?: string });
        });
        ws.on('error', reject);
      });

    await expect(connect('secondary-id')).resolves.toEqual({
      workspaceCwd: '/ws-b',
    });
    await expect(connect(encodeURIComponent('/ws-b'))).resolves.toEqual({
      workspaceCwd: '/ws-b',
    });
    expect(workspaceVoiceConnection).toHaveBeenCalledTimes(2);
    expect(workspaceVoiceConnection.mock.calls[0]?.[0]).toBe(secondaryRuntime);
    expect(workspaceVoiceConnection.mock.calls[1]?.[0]).toBe(secondaryRuntime);
  });

  // 【補足】Voice WS でも、未知のワークスペースは 400、未信頼は 403 で upgrade 前に拒否されること。
  // 'unexpected-response' は WS ハンドシェイクが 101 以外で返されたときに発火するイベント。
  it('rejects unknown and untrusted workspace-qualified Voice WS upgrades', async () => {
    const status = (selector: string) =>
      new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/workspaces/${selector}/voice/stream`,
          { handshakeTimeout: 2000 },
        );
        ws.on('unexpected-response', (_req, response) => {
          resolve(response.statusCode ?? 0);
          ws.terminate();
        });
        ws.on('open', () => {
          ws.close();
          reject(new Error('rejected Voice WS upgrade should not open'));
        });
        ws.on('error', (err) =>
          reject(
            new Error(
              `unexpected Voice WS error for ${selector}: ${err.message}`,
            ),
          ),
        );
      });

    await expect(status('missing')).resolves.toBe(400);
    await expect(status('untrusted-id')).resolves.toBe(403);
    expect(workspaceVoiceConnection).not.toHaveBeenCalled();
  });

  // 【補足】相対パス（例: ../../ws-b）をエンコードしたセレクタは 400 で拒否すること。
  // 実行時のカレントディレクトリ次第で解決先が変わる曖昧な指定を受け付けないため。
  it('rejects an encoded relative workspace-qualified Voice selector', async () => {
    const relativeSelector = path.relative(process.cwd(), '/ws-b');
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/${encodeURIComponent(relativeSelector)}/voice/stream`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', (_req, response) => {
        resolve(response.statusCode ?? 0);
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('relative Voice WS selector should not open'));
      });
      ws.on('error', reject);
    });

    expect(status).toBe(400);
    expect(workspaceVoiceConnection).not.toHaveBeenCalled();
  });

  // 【補足】ACP WS でも未信頼ワークスペースへの upgrade は 403 で拒否されること。
  it('rejects a WS upgrade to an untrusted workspace', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/untrusted-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('untrusted WS upgrade should not open'));
      });
      ws.on('error', (err) =>
        reject(new Error(`unexpected ACP WS error: ${err.message}`)),
      );
    });
    expect(status).toBe(403);
  });

  // 【補足】dispose()（デーモン停止処理）後のリクエストは 503 server_disposed になること。
  it('returns 503 server_disposed after dispose()', async () => {
    handle?.dispose();
    const res = await postInitialize('/workspaces/secondary-id/acp');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe('server_disposed');
  });

  // 【補足】「記憶（remember）タスク」用レーンの遅延作成と dispose 後の作成禁止を確認する。
  // レーンはワークスペースごとにメモリ保存タスクを直列実行するキュー（workspace-remember.ts）。
  it('creates a remember lane on demand but never after dispose()', () => {
    // A trusted secondary registered after mount has no lane until one is
    // created on demand.
    //
    // 日本語
    // マウント後に登録された信頼済み secondary には、要求に応じて作られるまでレーンが無い。
    workspaceRegistry.add(
      makeRuntime({
        id: 'late-id',
        cwd: '/ws-late',
        primary: false,
        trusted: true,
        bridge: makeBridge(),
      }),
    );
    expect(handle?.getWorkspaceRememberLane('late-id')).toBeUndefined();
    expect(handle?.ensureWorkspaceRememberLane('late-id')).toBeDefined();
    expect(handle?.getWorkspaceRememberLane('late-id')).toBeDefined();

    handle?.dispose();
    workspaceRegistry.add(
      makeRuntime({
        id: 'late-2',
        cwd: '/ws-late-2',
        primary: false,
        trusted: true,
        bridge: makeBridge(),
      }),
    );
    // The create-after-dispose path must stay closed (the resolver's 503 is the
    // right answer); without the guard this would allocate a
    // dispatcher/registry/lane that nothing will ever tear down.
    //
    // 日本語
    // dispose 後の作成経路は閉じたままでなければならない（リゾルバーの 503 が正しい応答）。
    // このガードが無いと、誰も後片付けしない dispatcher/registry/lane を確保してしまう（リソースリーク）。
    expect(handle?.ensureWorkspaceRememberLane('late-2')).toBeUndefined();
    expect(handle?.getWorkspaceRememberLane('late-2')).toBeUndefined();
  });

  // 【補足】dispose 前に upgrade 済み（initialize 前）の WS も、dispose で閉じられ接続数 0 になること。
  // 2 秒のタイマーは「閉じられずに残る」不具合をテスト失敗として検出するための保険。
  it('closes a WS upgraded before dispose without allowing initialize', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
      { handshakeTimeout: 2000 },
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('WebSocket stayed open after ACP disposal')),
        2000,
      );
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    handle!.dispose();
    try {
      await closed;
      expect(handle!.getSnapshot().connectionCount).toBe(0);
    } finally {
      ws.terminate();
    }
  });

  // 【補足】initialize 前の WS もワークスペースの活動（acpConnections）として数えられ、ワークスペース削除
  // （ドレイン開始 → 削除確定 → マウント破棄）で閉じられること。primary は影響を受けず使えることも確認する。
  it('counts and closes an uninitialized workspace WebSocket on removal', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
      { handshakeTimeout: 2000 },
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    expect(handle!.getWorkspaceActivity('secondary-id').acpConnections).toBe(1);

    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(new Error('Workspace WebSocket stayed open after removal')),
        2000,
      );
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    handle!.beginWorkspaceDrain('secondary-id');
    handle!.commitWorkspaceRemoval('secondary-id');
    handle!.disposeWorkspace('secondary-id');
    await closed;

    expect(handle!.getWorkspaceActivity('secondary-id').acpConnections).toBe(0);
    await expect(initializeWs('/acp')).resolves.toMatchObject({
      result: {
        agentCapabilities: { _meta: { qwen: { workspaceCwd: '/ws' } } },
      },
    });
  });

  // 【補足】secondary の破棄が secondary の WS だけを閉じ、primary の WS は動き続けること。
  // その後、同じ id でワークスペースを再登録すると新しいマウントが作られて接続できること。
  it('disposes only the target live WebSocket and allows a fresh mount', async () => {
    const connect = (pathname: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`, {
          handshakeTimeout: 2000,
        });
        ws.on('open', () => ws.send(INITIALIZE));
        ws.on('message', (data: WebSocket.RawData) => {
          const message = JSON.parse(data.toString()) as { id?: number };
          if (message.id === 1) resolve(ws);
        });
        ws.on('error', reject);
      });
    const primaryWs = await connect('/acp');
    const secondaryWs = await connect('/workspaces/secondary-id/acp');
    const secondaryClosed = new Promise<void>((resolve) => {
      secondaryWs.once('close', () => resolve());
    });

    expect(workspaceRegistry.beginDrain(secondaryRuntime)).toBe(true);
    handle!.beginWorkspaceDrain('secondary-id');
    handle!.commitWorkspaceRemoval('secondary-id');
    handle!.disposeWorkspace('secondary-id');
    workspaceRegistry.completeDrain(secondaryRuntime);
    await secondaryClosed;

    const primaryReply = new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        primaryWs.once('message', (data: WebSocket.RawData) => {
          try {
            resolve(JSON.parse(data.toString()) as Record<string, unknown>);
          } catch (err) {
            reject(err as Error);
          }
        });
      },
    );
    primaryWs.send(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'unknown/mutation' }),
    );
    expect(await primaryReply).toMatchObject({ id: 2 });
    primaryWs.close();

    workspaceRegistry.add(
      makeRuntime({
        id: 'secondary-id',
        cwd: '/ws-b',
        primary: false,
        trusted: true,
        bridge: makeBridge(),
      }),
    );
    await expect(
      initializeWs('/workspaces/secondary-id/acp'),
    ).resolves.toMatchObject({
      result: {
        agentCapabilities: { _meta: { qwen: { workspaceCwd: '/ws-b' } } },
      },
    });
  });

  // 【補足】競合状態の再現: prependOnceListener で ACP の upgrade 処理より先に dispose() を実行させ、
  // upgrade 処理が始まった時点で既に破棄済みなら接続を受け付けないことを確認する。
  it('rejects an upgrade whose listener starts after disposal', async () => {
    server.prependOnceListener('upgrade', () => handle!.dispose());

    const outcome = await new Promise<'opened' | 'rejected'>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.once('open', () => {
        ws.terminate();
        resolve('opened');
      });
      ws.once('unexpected-response', () => {
        ws.terminate();
        resolve('rejected');
      });
      ws.once('error', () => resolve('rejected'));
    });

    expect(outcome).toBe('rejected');
    expect(handle!.getSnapshot().connectionCount).toBe(0);
  });

  // 【補足】dispose 後に attachServer を呼んでも upgrade リスナーが再登録されない（リスナー数が増えない）こと。
  it('does not reattach a WebSocket listener after disposal', () => {
    handle!.dispose();
    const listenerCount = server.listenerCount('upgrade');

    handle!.attachServer(server);

    expect(server.listenerCount('upgrade')).toBe(listenerCount);
  });

  // 【補足】getSnapshot()（接続状況の集計。デーモンの状態表示に使われる）が primary と信頼済み secondary の
  // マウントをまとめて返し、未信頼ワークスペースは含まないこと。
  it('aggregates a connection snapshot across primary + trusted secondary mounts', async () => {
    const res = await postInitialize('/workspaces/secondary-id/acp');
    expect(res.status).toBe(200);

    const snap = handle!.getSnapshot();
    // primary (workspaceId null) + the trusted secondary only; untrusted
    // workspaces get no mount, so they never appear in the aggregate snapshot.
    //
    // 日本語
    // primary（workspaceId は null）＋ 信頼済み secondary のみ。未信頼ワークスペースにはマウントが作られないため、
    // 集計スナップショットに現れることはない。
    expect(snap.mounts).toHaveLength(2);
    expect(snap.mounts.find((m) => m.primary)?.workspaceId).toBeNull();
    const ids = snap.mounts.map((m) => m.workspaceId);
    expect(ids).toContain('secondary-id');
    expect(ids).not.toContain('untrusted-id');
    expect(snap.connectionCount).toBe(1);
    expect(snap.connections).toEqual([
      expect.objectContaining({
        workspaceId: 'secondary-id',
        workspaceCwd: '/ws-b',
        primary: false,
      }),
    ]);
  });

  // 【補足】secondary マウントのライフサイクル全体を順に確認する:
  //   1. 接続すると活動数 acpConnections=1
  //   2. ドレイン開始中の新規接続は 503 workspace_draining（Retry-After: 5）
  //   3. ドレイン取り消しで再び 200
  //   4. レジストリ側もドレインし、削除確定・破棄すると活動数 0、スナップショットから消える
  //   5. 同じ id で新しいランタイムを登録すると、マウントが作り直されて接続できる
  it('drains, rolls back, disposes, and recreates a secondary mount', async () => {
    const initialized = await postInitialize('/workspaces/secondary-id/acp');
    expect(initialized.status).toBe(200);
    expect(handle!.getWorkspaceActivity('secondary-id')).toEqual({
      acpConnections: 1,
      memoryTasks: 0,
    });

    handle!.beginWorkspaceDrain('secondary-id');
    const draining = await postInitialize('/workspaces/secondary-id/acp');
    expect(draining.status).toBe(503);
    expect(draining.headers.get('retry-after')).toBe('5');
    await expect(draining.json()).resolves.toMatchObject({
      code: 'workspace_draining',
    });

    handle!.cancelWorkspaceDrain('secondary-id');
    expect((await postInitialize('/workspaces/secondary-id/acp')).status).toBe(
      200,
    );

    expect(workspaceRegistry.beginDrain(secondaryRuntime)).toBe(true);
    handle!.beginWorkspaceDrain('secondary-id');
    const registryDraining = await postInitialize(
      '/workspaces/secondary-id/acp',
    );
    expect(registryDraining.status).toBe(503);
    await expect(registryDraining.json()).resolves.toMatchObject({
      code: 'workspace_draining',
    });
    handle!.commitWorkspaceRemoval('secondary-id');
    handle!.disposeWorkspace('secondary-id');
    workspaceRegistry.completeDrain(secondaryRuntime);
    expect(handle!.getWorkspaceActivity('secondary-id')).toEqual({
      acpConnections: 0,
      memoryTasks: 0,
    });
    expect(
      handle!
        .getSnapshot()
        .mounts.some((mount) => mount.workspaceId === 'secondary-id'),
    ).toBe(false);

    const replacementBridge = makeBridge();
    workspaceRegistry.add(
      makeRuntime({
        id: 'secondary-id',
        cwd: '/ws-b',
        primary: false,
        trusted: true,
        bridge: replacementBridge,
      }),
    );
    expect((await postInitialize('/workspaces/secondary-id/acp')).status).toBe(
      200,
    );
    expect(handle!.getWorkspaceActivity('secondary-id').acpConnections).toBe(1);
  });

  // 【補足】ランタイム差し替え中（世代の遷移中）に破棄されたマウントは、その途中状態からは作り直さないこと。
  // 遷移中のアクセスは 503 workspace_runtime_unavailable（Retry-After: 1）で、新ランタイムの有効化と
  // ドレイン取り消しの後に初めて 200 になる。中途半端な旧ランタイムでマウントを作るのを防ぐ。
  it('does not recreate a disposed mount from a transitioning generation', async () => {
    const entry = workspaceRegistry.getEntryByWorkspaceId('secondary-id')!;
    expect(workspaceRegistry.beginReplacement(entry, 'policy-2')).toBe(true);
    handle!.beginWorkspaceDrain('secondary-id');
    handle!.disposeWorkspace('secondary-id');

    const transitioning = await postInitialize('/workspaces/secondary-id/acp');
    expect(transitioning.status).toBe(503);
    expect(transitioning.headers.get('retry-after')).toBe('1');
    await expect(transitioning.json()).resolves.toMatchObject({
      code: 'workspace_runtime_unavailable',
    });
    expect(
      handle!
        .getSnapshot()
        .mounts.some((mount) => mount.workspaceId === 'secondary-id'),
    ).toBe(false);

    const replacement = makeRuntime({
      id: 'secondary-id',
      cwd: '/ws-b',
      primary: false,
      trusted: true,
      bridge: makeBridge(),
    });
    workspaceRegistry.activateReplacement(entry, replacement, 'policy-2');
    handle!.cancelWorkspaceDrain('secondary-id');

    expect((await postInitialize('/workspaces/secondary-id/acp')).status).toBe(
      200,
    );
  });

  // 【補足】既に開いている WS 上でも、ドレイン開始後のリクエストには JSON-RPC エラー（data.code =
  // workspace_draining と対象 cwd）が返ること。クライアントが理由を判別できるよう構造化されている。
  it('returns a structured workspace_draining error on an existing WebSocket', async () => {
    const reply = await new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
          { handshakeTimeout: 2000 },
        );
        ws.on('open', () => ws.send(INITIALIZE));
        ws.on('message', (data: WebSocket.RawData) => {
          const message = JSON.parse(data.toString()) as Record<
            string,
            unknown
          >;
          if (message['id'] === 1) {
            handle!.beginWorkspaceDrain('secondary-id');
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'unknown/mutation',
              }),
            );
            return;
          }
          if (message['id'] === 2) {
            ws.close();
            resolve(message);
          }
        });
        ws.on('error', reject);
      },
    );

    expect(reply).toMatchObject({
      error: {
        data: {
          code: 'workspace_draining',
          workspaceCwd: '/ws-b',
        },
      },
    });
  });

  // 【補足】ドレイン中のワークスペースへの新しい WS upgrade は 503（Retry-After: 5）で拒否されること。
  it('rejects a new WebSocket upgrade while its workspace is draining', async () => {
    expect(workspaceRegistry.beginDrain(secondaryRuntime)).toBe(true);
    handle!.beginWorkspaceDrain('secondary-id');

    const response = await new Promise<{
      status: number | undefined;
      retryAfter: string | string[] | undefined;
    }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', (_req, res) => {
        resolve({
          status: res.statusCode,
          retryAfter: res.headers['retry-after'],
        });
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('draining workspace WS upgrade should not open'));
      });
      ws.on('error', reject);
    });

    expect(response).toEqual({ status: 503, retryAfter: '5' });
  });

  // 【補足】bypassPrimaryDrain: true の追加 WS ルートは、primary がドレイン中でも接続できること。
  it('does not apply primary ACP drain to an extra WebSocket route', async () => {
    handle!.beginWorkspaceDrain('primary-id');

    const message = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/test-extra`, {
        handshakeTimeout: 2000,
      });
      ws.on('message', (data: WebSocket.RawData) => resolve(data.toString()));
      ws.on('error', reject);
    });

    expect(message).toBe('extra-ready');
  });

  // 【補足】bypassPrimaryDrain を指定していない追加ルートは primary のドレインの影響を受け、503 になること。
  it('keeps primary-scoped extra routes behind the primary drain gate', async () => {
    handle!.beginWorkspaceDrain('primary-id');

    const status = await new Promise<number | undefined>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/test-primary-extra`, {
        handshakeTimeout: 2000,
      });
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode);
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('primary-scoped extra route should not open'));
      });
      ws.on('error', reject);
    });

    expect(status).toBe(503);
  });

  // 【補足】ドレイン中は、クライアントからの「応答系」フレームも拒否されること。対象は、サーバーが送っていない
  // JSON-RPC 応答（id: 99）、未知の CDP 結果（cdp_result）、未知の MCP メッセージ（mcp_message）。
  // 偽装した相関フレームで処理を進められないようにするため、4 件すべてが workspace_draining になる。
  it('rejects unowned and spoofed correlation frames during drain', async () => {
    const replies = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        const received: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
          { handshakeTimeout: 2000 },
        );
        ws.on('open', () => ws.send(INITIALIZE));
        ws.on('message', (data: WebSocket.RawData) => {
          const message = JSON.parse(data.toString()) as Record<
            string,
            unknown
          >;
          if (message['id'] === 1) {
            handle!.beginWorkspaceDrain('secondary-id');
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} }));
            ws.send(
              JSON.stringify({ type: 'cdp_result', requestId: 'unknown' }),
            );
            ws.send(
              JSON.stringify({
                type: 'mcp_message',
                id: 'unknown',
                server: 'missing',
                payload: {},
              }),
            );
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'unknown/mutation',
              }),
            );
            return;
          }
          received.push(message);
          if (message['id'] === 2) {
            ws.close();
            resolve(received);
          }
        });
        ws.on('error', reject);
      },
    );

    expect(replies).toHaveLength(4);
    for (const reply of replies) {
      expect(reply).toMatchObject({
        error: { data: { code: 'workspace_draining' } },
      });
    }
  });

  it('rejects a raw WS upgrade whose selector is a dot-segment (%2e%2e)', async () => {
    // `ws` normalizes the client URL (/workspaces/%2e%2e/acp -> /acp), so the
    // real attack surface — a raw, non-normalized request-target — must be
    // exercised with a bare socket. The daemon parses the raw request-target
    // (not `new URL().pathname`) and destroys the socket before any mount.
    //
    // 日本語
    // `ws` クライアントは URL を正規化してしまう（/workspaces/%2e%2e/acp → /acp）ため、本当の攻撃面である
    // 「正規化されていない生のリクエストターゲット」は素のソケットで試す必要がある。デーモンは
    // `new URL().pathname` ではなく生のリクエストターゲットを解析し、どのマウントにも渡す前にソケットを破棄する。
    // 【補足】%2e%2e は「..」のエンコード。パストラバーサルで別ルートへ到達するのを防げているかの確認。
    // HTTP/1.1 の upgrade リクエストを手書きで送り、101（Switching Protocols）が返らないことを見る。
    const { createConnection } = await import('node:net');
    const outcome = await new Promise<'closed' | 'upgraded'>(
      (resolve, reject) => {
        const socket = createConnection(port, '127.0.0.1', () => {
          socket.write(
            'GET /workspaces/%2e%2e/acp HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${port}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
              'Sec-WebSocket-Version: 13\r\n\r\n',
          );
        });
        let buf = '';
        socket.setTimeout(2000, () => {
          socket.destroy();
          reject(new Error('timeout waiting for raw upgrade outcome'));
        });
        socket.on('data', (d) => {
          buf += d.toString();
        });
        socket.on('close', () =>
          resolve(buf.includes('101') ? 'upgraded' : 'closed'),
        );
        socket.on('error', () => resolve('closed'));
      },
    );
    expect(outcome).toBe('closed');
  });

  // 【補足】デバイスフロー認証（_qwen/workspace/auth/device_flow/start）が secondary でも動くこと。
  it('serves device-flow on a trusted secondary workspace via the shared registry', async () => {
    // Regression for the reviewer Critical: an earlier per-runtime device-flow
    // registry left secondary mounts unauthenticated ("Device flow not
    // configured"). With the daemon-global registry shared into every mount, the
    // request reaches provider resolution instead — an unsupported-provider
    // error here — which proves the registry is wired (never "not configured").
    //
    // 日本語
    // レビューで Critical 指摘された不具合の回帰テスト: 以前はランタイムごとにデバイスフローのレジストリを
    // 持っていたため、secondary マウントは認証できなかった（"Device flow not configured"）。デーモン全体で
    // 1 つのレジストリを全マウントに共有した現在は、リクエストがプロバイダー解決まで到達する。ここでは
    // 未対応プロバイダーのエラー（unsupported_provider）になることが、レジストリが繋がっている証拠になる
    // （"not configured" には決してならない）。
    const reply = await new Promise<{
      error?: { message?: string; data?: { errorKind?: string } };
    }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('open', () => ws.send(INITIALIZE));
      ws.on('message', (data: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(data.toString()) as { id?: number };
          if (msg.id === 1) {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: '_qwen/workspace/auth/device_flow/start',
                params: { providerId: 'qwen' },
              }),
            );
            return;
          }
          if (msg.id === 2) {
            ws.close();
            resolve(
              msg as {
                error?: { message?: string; data?: { errorKind?: string } };
              },
            );
          }
        } catch (err) {
          reject(err as Error);
        }
      });
      ws.on('error', reject);
    });
    expect(reply.error?.message ?? '').not.toContain('not configured');
    expect(reply.error?.data?.errorKind).toBe('unsupported_provider');
  });

  // 【補足】secondary で受けた記憶（memory/remember）タスクが secondary の bridge で実行され、primary の bridge は
  // 使われないこと。タスクは非同期レーンで実行されるため vi.waitFor で完了を待つ。
  it('runs secondary workspace remember tasks on the secondary bridge', async () => {
    await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/memory/remember',
      params: { content: 'shared memory', scope: 'user' },
    });

    await vi.waitFor(() => {
      expect(secondaryBridge.runWorkspaceMemoryRemember).toHaveBeenCalledWith({
        content: 'shared memory',
        contextMode: 'workspace',
        scope: 'user',
      });
    });
    expect(primaryBridge.runWorkspaceMemoryRemember).not.toHaveBeenCalled();
  });

  // 【補足】未対応の scope（'global'）は bridge に渡す前に -32602（無効なパラメータ）で弾くこと。
  it('rejects an unsupported workspace remember scope before the bridge', async () => {
    const reply = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: '_qwen/workspace/memory/remember',
      params: { content: 'wrong scope', scope: 'global' },
    });

    expect(reply).toMatchObject({
      error: {
        code: -32602,
        message: '`scope` must be "project", "user", or omitted',
      },
    });
    expect(secondaryBridge.runWorkspaceMemoryRemember).not.toHaveBeenCalled();
  });

  // 【補足】忘却（memory/forget）タスクも secondary の bridge で scope 付きで実行されること。
  // remember が利用不可（isWorkspaceMemoryRememberAvailable=false）でも forget は動くことを兼ねて確認している【推測】。
  it('runs secondary workspace forget tasks on the secondary bridge with scope', async () => {
    vi.mocked(
      secondaryBridge.isWorkspaceMemoryRememberAvailable,
    ).mockResolvedValue(false);
    await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 2,
      method: '_qwen/workspace/memory/forget',
      params: { query: 'old preference', scope: 'user' },
    });

    await vi.waitFor(() => {
      expect(secondaryBridge.runWorkspaceMemoryForget).toHaveBeenCalledWith({
        query: 'old preference',
        scope: 'user',
      });
    });
    expect(primaryBridge.runWorkspaceMemoryForget).not.toHaveBeenCalled();
  });

  // 【補足】forget でも未対応 scope は bridge 到達前に拒否すること。
  it('rejects an unsupported workspace forget scope before the bridge', async () => {
    const reply = await sendWsRequest('/workspaces/secondary-id/acp', {
      jsonrpc: '2.0',
      id: 3,
      method: '_qwen/workspace/memory/forget',
      params: { query: 'wrong scope', scope: 'global' },
    });

    expect(reply).toMatchObject({
      error: {
        code: -32602,
        message: '`scope` must be "project", "user", or omitted',
      },
    });
    expect(secondaryBridge.runWorkspaceMemoryForget).not.toHaveBeenCalled();
  });

  // 【補足】存在しないワークスペースへの WS upgrade は 400 で拒否されること。
  it('rejects a WS upgrade to an unknown workspace selector', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/does-not-exist/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('unknown-selector WS upgrade should not open'));
      });
      ws.on('error', () => resolve(400));
    });
    expect(status).toBe(400);
  });

  // 【補足】ログインジェクション対策: セレクタに改行（%0A）を含めて偽のログ行を作ろうとしても、
  // ログ出力前に改行・CR・ESC（ANSI エスケープ）が除去（空白に置換）されること。
  it('sanitizes decoded selectors before logging WS rejection', async () => {
    vi.mocked(writeStderrLine).mockClear();
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/evil%0AFORGED/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('unexpected-response', () => {
        ws.terminate();
        resolve();
      });
      ws.on('open', () => {
        ws.close();
        reject(new Error('unknown workspace selector should not upgrade'));
      });
      ws.on('error', () => resolve());
    });

    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('workspace-mismatch evil FORGED'),
    );
    // 【補足】記録された全ログに制御文字が含まれないことを確認する。
    for (const [message] of vi.mocked(writeStderrLine).mock.calls) {
      // eslint-disable-next-line no-control-regex
      expect(message).not.toMatch(/[\r\n\u001b]/u);
    }
  });

  // 【補足】CDP トンネル（Chrome DevTools Protocol 経由のブラウザ自動操作の中継）を secondary が奪えないこと。
  it('does not let a secondary workspace claim the CDP tunnel', async () => {
    // The CDP-bridge claim is gated on activeMount.primary, so a secondary
    // workspace sending the CDP client name must NOT register the process-wide
    // tunnel (which would hijack browser automation from the primary).
    //
    // 日本語
    // CDP ブリッジの登録は activeMount.primary の場合に限られる。そのため secondary ワークスペースが CDP クライアント名
    // （'qwen-cdp-bridge'）を名乗っても、プロセス全体で 1 つのトンネルを登録してはならない
    // （登録できると primary のブラウザ自動操作を乗っ取れてしまう）。
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/workspaces/secondary-id/acp`,
        { handshakeTimeout: 2000 },
      );
      ws.on('open', () =>
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { clientInfo: { name: 'qwen-cdp-bridge' } },
          }),
        ),
      );
      ws.on('message', () => {
        ws.close();
        resolve();
      });
      ws.on('error', reject);
    });
    expect(cdpRegistry.hasActive()).toBe(false);
  });
});

// 【補足】SSE 同時接続上限（admission）が満杯のときの追加 WS ルートの扱いを検証するスイート（issue #17554）。
// maxSseConnections: 1 に設定し、countSseStream() で疑似ストリームを 1 本数えて満杯状態を作る。
describe('extra WS routes under SSE admission saturation (issue #17554)', () => {
  let server: Server;
  let handle: AcpHttpHandle | undefined;
  let port: number;

  beforeEach(async () => {
    const bridge = makeBridge();
    const app = express();
    app.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    handle = mountAcpHttp(app, bridge, {
      boundWorkspace: '/ws',
      workspace: {} as unknown as DaemonWorkspaceService,
      enabled: true,
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => [bridge],
        getPersistenceTargets: () => [],
        getBridgeWorkspaceId: () => 'ws',
      }),
      workspaceRememberLane: new WorkspaceRememberTaskLane(bridge),
      sseAdmissionCaps: resolveSseAdmissionCaps({
        maxConnections: 10,
        maxSseConnections: 1,
      }),
      extraWsRoutes: [
        {
          path: '/test-extra',
          onConnection: (ws) => {
            ws.send('extra-ready');
            ws.close(1000, 'done');
          },
        },
      ],
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        handle?.attachServer(server);
        resolve();
      });
    });
  });

  afterEach(async () => {
    handle?.dispose();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('admits extra WS upgrades at saturation while ACP upgrades are refused', async () => {
    // Extra WS surfaces (voice etc.) keep their own gates — the shared SSE
    // cap must neither refuse nor count them (design non-goal, review R1-7).
    //
    // 日本語
    // 追加の WS 機能（Voice 等）は独自のゲートを持つ。共有の SSE 上限で拒否も計上もしてはならない
    // （設計上の非目標。レビュー R1-7）。
    // 【補足】countSseStream は疑似ストリームを 1 本数え、戻り値の release() で解放する。finally で必ず解放する。
    const before = getSseOccupancy();
    const release = countSseStream('restEvents', { socket: {} } as never);
    try {
      // Positive control: the ACP upgrade gate is live in this mount.
      // 対照実験（positive control）: このマウントでは ACP の upgrade ゲートが有効である（満杯なので 503 になる）。
      // 【補足】settled フラグで、複数のイベント（unexpected-response/open/error）のうち最初の 1 つだけを結果にする。
      const acpStatus = await new Promise<number>((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, {
          handshakeTimeout: 2000,
        });
        ws.on('unexpected-response', (_req, res) => {
          if (settled) return;
          settled = true;
          ws.terminate();
          resolve(res.statusCode ?? 0);
        });
        ws.on('open', () => {
          if (settled) return;
          settled = true;
          ws.terminate();
          reject(new Error('ACP upgrade admitted at saturation'));
        });
        ws.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });
      expect(acpStatus).toBe(503);

      // The extra route upgrades (101) and speaks its own protocol.
      // 追加ルートは upgrade（101）され、独自のプロトコルで通信する。
      const extraMessage = await new Promise<string>((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(`ws://127.0.0.1:${port}/test-extra`, {
          handshakeTimeout: 2000,
        });
        ws.on('message', (data) => {
          if (settled) return;
          settled = true;
          ws.close();
          resolve(String(data));
        });
        ws.on('unexpected-response', (_req, res) => {
          if (settled) return;
          settled = true;
          ws.terminate();
          reject(new Error(`extra route refused: ${res.statusCode}`));
        });
        ws.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });
      expect(extraMessage).toBe('extra-ready');
      // Only the synthetic stream counts; the extra upgrade added nothing.
      // 数えられているのは疑似ストリームだけで、追加ルートの upgrade は何も加算していない。
      expect(getSseOccupancy().total).toBe(before.total + 1);
    } finally {
      release();
    }
  });
});

// 【補足】ワークスペース指定（plural）の ACP マウントが、primary と同じ SSE 上限のゲート・計上を受けることを
// 検証するスイート（issue #17554、レビュー R1-3/R1-4）。primary と secondary の 2 ワークスペース構成。
describe('plural ACP mounts under SSE admission (issue #17554, review R1-3/R1-4)', () => {
  let server: Server;
  let handle: AcpHttpHandle | undefined;
  let base: string;

  beforeEach(async () => {
    const primaryBridge = makeBridge();
    const secondaryBridge = makeBridge();
    const registry = createWorkspaceRegistry([
      makeRuntime({
        id: 'primary-id',
        cwd: '/ws',
        primary: true,
        trusted: true,
        bridge: primaryBridge,
        env: PARENT_ENV,
      }),
      makeRuntime({
        id: 'secondary-id',
        cwd: '/ws-b',
        primary: false,
        trusted: true,
        bridge: secondaryBridge,
        env: PARENT_ENV,
      }),
    ]);
    const app = express();
    app.use(express.json());
    const archiveCoordinator = new SessionArchiveCoordinator();
    handle = mountAcpHttp(app, primaryBridge, {
      boundWorkspace: '/ws',
      workspace: {} as unknown as DaemonWorkspaceService,
      enabled: true,
      archiveCoordinator,
      requestedSessionIdAdmission: createRequestedSessionIdAdmission({
        archiveCoordinator,
        getBridges: () => registry.listManaged().map((r) => r.bridge),
        getPersistenceTargets: () =>
          registry.listManaged().map((r) => ({
            workspaceCwd: r.workspaceCwd,
            runtimeBaseDir: r.sessionRuntimeBaseDir,
          })),
        getBridgeWorkspaceId: (bridge) =>
          registry
            .listEntries()
            .find((e) => e.current?.runtime.bridge === bridge)?.workspaceId,
      }),
      workspaceRegistry: registry,
      workspaceRememberLane: new WorkspaceRememberTaskLane(primaryBridge),
      sseAdmissionCaps: resolveSseAdmissionCaps({
        maxConnections: 10,
        maxSseConnections: 1,
      }),
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        handle?.attachServer(server);
        resolve();
      });
    });
  });

  afterEach(async () => {
    handle?.dispose();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  // 【補足】HTTP で initialize し、接続 ID を返すヘルパー。
  async function initialize(pathname: string): Promise<string> {
    const res = await fetch(`${base}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(res.status).toBe(200);
    const connId = res.headers.get('acp-connection-id');
    expect(connId).toBeTruthy();
    await res.json();
    return connId!;
  }

  it('gates and counts the plural SSE mount like the primary', async () => {
    // The issue's motivating shape: secondary workspace mounts must not
    // bypass the shared gate/count just because they funnel through
    // resolvePluralMount into the same handler.
    //
    // 日本語
    // この issue の発端となった形: secondary ワークスペースのマウントは、resolvePluralMount を通って同じ
    // ハンドラに集約されるからといって、共有のゲート・計上をすり抜けてはならない。
    // 【補足】手順: 1 本目の SSE を開いて acpSse の計上が +1 されるのを待つ → 上限（1）に達したので 2 本目は
    // 503 sse_connection_limit_exceeded → 1 本目を cancel すると計上が元に戻る。
    const before = getSseOccupancy();
    const connId = await initialize('/workspaces/secondary-id/acp');
    const stream = await fetch(`${base}/workspaces/secondary-id/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId,
      },
    });
    expect(stream.status).toBe(200);
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().bySurface.acpSse).toBe(
          before.bySurface.acpSse + 1,
        );
      },
      { timeout: 5_000 },
    );
    // The cap is now full: a second plural stream is refused explicitly.
    // 日本語: これで上限が満杯になった。2 本目の plural ストリームは明示的に拒否される。
    const connId2 = await initialize('/workspaces/secondary-id/acp');
    const refused = await fetch(`${base}/workspaces/secondary-id/acp`, {
      headers: {
        accept: 'text/event-stream',
        'acp-connection-id': connId2,
      },
    });
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { code: string }).code).toBe(
      'sse_connection_limit_exceeded',
    );
    await stream.body!.cancel();
    await vi.waitFor(
      () => {
        expect(getSseOccupancy().total).toBe(before.total);
      },
      { timeout: 5_000 },
    );
  });

  // 【補足】上限が満杯のとき、plural の WS upgrade は upgrade する前（HTTP 段階）に 503 で拒否されること。
  it('refuses plural WS upgrades at the cap before the upgrade', async () => {
    const release = countSseStream('restEvents', { socket: {} } as never);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(
          `${base.replace('http', 'ws')}/workspaces/secondary-id/acp`,
          { handshakeTimeout: 2000 },
        );
        ws.on('unexpected-response', (_req, res) => {
          if (settled) return;
          settled = true;
          ws.terminate();
          resolve(res.statusCode ?? 0);
        });
        ws.on('open', () => {
          if (settled) return;
          settled = true;
          ws.terminate();
          reject(new Error('plural WS upgraded at saturation'));
        });
        ws.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });
      expect(status).toBe(503);
    } finally {
      release();
    }
  });

  it('keeps the session-ownership 403 terminal at saturation', async () => {
    // Authorization precedes resource admission: a foreign session id must
    // get its terminal 403 even when the cap is full — a retryable 503
    // would loop the client forever against a request that can never
    // succeed (review R1-3).
    //
    // 日本語
    // 認可はリソースの受付判定より先に行う: 他人のセッション ID を指定したリクエストは、上限が満杯でも
    // 終端的な 403 を受け取らなければならない。再試行可能な 503 を返すと、決して成功しないリクエストを
    // クライアントが永遠に再試行し続けてしまう（レビュー R1-3）。
    const connB = await initialize('/workspaces/secondary-id/acp');
    const release = countSseStream('restEvents', { socket: {} } as never);
    try {
      const foreign = await fetch(`${base}/workspaces/secondary-id/acp`, {
        headers: {
          accept: 'text/event-stream',
          'acp-connection-id': connB,
          'acp-session-id': 'secondary-session',
        },
      });
      expect(foreign.status).toBe(403);
      expect(((await foreign.json()) as { error: string }).error).toBe(
        'Session not owned by this connection',
      );
    } finally {
      release();
    }
  });
});
