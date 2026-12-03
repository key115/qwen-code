/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Simulates the daemon-side MCP authorization path with the real pool and
 * session managers: startup prewarm → first-session attach → prepare → host
 * authorization → reconnect. Only the network boundary is mocked.
 *
 * 日本語
 * 本物のプール（McpManager）とセッション管理（SessionMcpManager）を使って、デーモン側の
 * MCP 認可（authorization）経路を再現する: 起動時の事前接続（prewarm）→ 最初のセッションの
 * アタッチ → 認可の準備（prepare）→ ホスト側での認可 → 再接続。モックするのはネットワーク境界だけ。
 *
 * 【補足】このファイルの役割: OAuth が必要な MCP サーバー（例: ゲートウェイ経由の figma）について、
 * 「未認可で接続 → AUTH_REQUIRED で待機（parked）→ 複数セッションが同じ認可アクション（URL を開く）
 * を共有 → 認可完了後に共有クライアントが再接続して CONNECTED になる」という一連の流れを
 * 結合テストとして確認する。個々の単体テストでは見えない、プールとセッション間の連携不具合を防ぐ目的。
 */

import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ResourceService } from '@qwen-code/resource';
import type { MCPServerConfig } from './mcpServerConfig.js';
import {
  McpAuthorizationRequiredError,
  type McpAuthorizationAction,
} from './authorization.js';
import { Storage } from '../config/storage.js';
import type { McpConnectorMap } from './connector/types.js';
import type { McpServerRegistration } from './mcpManager.js';
import { McpManager } from './mcpManager.js';
import { McpSettingsGate } from './gate.js';
import { fileMcpSourceId, mcpServerKey } from './server-key.js';
import { SessionMcpManager } from './sessionMcpManager/sessionMcpManager.js';
import type { McpSessionContext } from './sessionMcpManager/types.js';

// 【補足】ネットワーク境界のモック。connectToMcpServer（実際の接続）と、接続後の
// ツール／プロンプト／リソース探索を差し替える。vi.hoisted で vi.mock より先に生成する。
const mocks = vi.hoisted(() => ({
  connectToMcpServer: vi.fn(),
  discoverTools: vi.fn(),
  discoverPrompts: vi.fn(),
  discoverResources: vi.fn(),
}));

// 【補足】importOriginal で本物のモジュールを読み込み、対象の関数だけ差し替える（部分モック）。
vi.mock('./connector/connectMcpServer.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, connectToMcpServer: mocks.connectToMcpServer };
});
vi.mock('./tools/mcp-tool.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, discoverTools: mocks.discoverTools };
});
vi.mock('./tools/mcp-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, discoverPrompts: mocks.discoverPrompts };
});
vi.mock('./tools/mcp-resource.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, discoverResources: mocks.discoverResources };
});

// 【補足】トップレベル await による動的 import。上の vi.mock が適用された後にモジュールを読み込む。
const { MCPServerStatus } = await import('./client/mcpClient.js');

// 【補足】認可アクションの雛形。type: 'open_url' は「ユーザーにこの URL をブラウザーで開かせる」
// という指示で、authorizationRequestId で認可リクエストを識別する。
const ACTION: McpAuthorizationAction = {
  type: 'open_url',
  serverId: 'user:apphub',
  connectionId: 'conn-1',
  authorizationRequestId: 'auth-1',
  url: new URL('https://auth.example.test/start'),
  expiresAtMs: Date.now() + 60_000,
};

// 【補足】セッションごとの認可コーディネーター（認可アクションの保持・実行役）のテスト用実装。
// registerAction() でアクションと成功時コールバックを受け取り、authorize() で「ホストが認可を
// 完了した」ことを模してコールバック（＝再接続処理）を呼ぶ。本物は UI やホストとの通信を伴う。
class TestAuthorizationCoordinator {
  action: McpAuthorizationAction | undefined;
  state: 'awaiting_confirmation' | undefined;
  private onSucceeded: (() => Promise<void> | void) | undefined;

  canHandle(): boolean {
    return true;
  }
  getAction(): McpAuthorizationAction | undefined {
    return this.action;
  }
  getState(): 'awaiting_confirmation' | undefined {
    return this.state;
  }
  registerAction(
    _name: string,
    action: McpAuthorizationAction,
    onSucceeded: () => Promise<void> | void,
  ): void {
    this.action = action;
    this.state = 'awaiting_confirmation';
    this.onSucceeded = onSucceeded;
  }
  async authorize(): Promise<{ state: 'completed' }> {
    const onSucceeded = this.onSucceeded;
    this.action = undefined;
    this.state = undefined;
    await onSucceeded?.();
    return { state: 'completed' };
  }
  cancelServer(): void {
    this.action = undefined;
    this.state = undefined;
    this.onSucceeded = undefined;
  }
  cancelAll(): void {
    this.cancelServer();
  }
}

// 【補足】認可済みになった後の接続で返す、MCP SDK Client の最小限の偽物。
function createFakeClient() {
  return {
    getProtocolEra: () => 'legacy',
    getServerCapabilities: () => ({}),
    getServerVersion: () => ({ name: 'fake', version: '1.0.0' }),
    getInstructions: () => undefined,
    setNotificationHandler: vi.fn(),
    callTool: vi.fn(async () => ({ content: [] })),
    request: vi.fn(async () => ({ contents: [] })),
    notification: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onclose: undefined,
    onerror: undefined,
  };
}

// 【補足】ユーザー設定ファイルのパス（シンボリックリンクは実パスに解決）。サーバーキーの
// 発生源 ID（どの設定ファイル由来か）を作るのに使う。
function userSettingsPath(): string {
  const path = Storage.getGlobalSettingsPath();
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// 【補足】ユーザー設定由来の HTTP MCP サーバー 'figma' の登録情報を作る。
function registration(): McpServerRegistration {
  const settingsPath = userSettingsPath();
  return {
    key: mcpServerKey(fileMcpSourceId(settingsPath), 'figma'),
    config: {
      scope: 'user',
      type: 'http',
      url: 'https://gateway.example.test/mcp',
      qoder_url: 'https://gateway.example.test',
    } as MCPServerConfig,
    rootsDir: dirname(settingsPath),
  };
}

// 【補足】セッション 1 つ分の SessionMcpManager を作る。McpSessionContext は必要なメソッドだけを
// 持つダミーで、認可コーディネーターだけテスト用の実装を注入する。
function createSession(
  sessionId: string,
  server: McpServerRegistration,
  manager: McpManager,
  coordinator: TestAuthorizationCoordinator,
) {
  const context = {
    getSessionId: () => sessionId,
    getMcpServers: () => ({ [server.key.name]: server.config }),
    getAllowedMcpServers: () => [server.key.name],
    getBlockedMcpServers: () => [],
    getTargetDir: () => dirname(userSettingsPath()),
    isTrustedFolder: () => true,
    isInteractive: () => false,
    getToolRegistry: () => ({
      registerTool: vi.fn(),
      unregisterTool: vi.fn(),
      getAllKnownTools: vi.fn(() => []),
      getKnownTool: vi.fn(),
      removeMcpToolsByServer: vi.fn(),
      sortTools: vi.fn(),
      invalidateSchemaCache: vi.fn(),
    }),
    elicit: vi.fn(async () => ({ action: 'cancel' as const })),
    notifyElicitationComplete: vi.fn(),
    registerLazyMetaTools: vi.fn(),
    mcpToolListChange: vi.fn(),
  } as unknown as McpSessionContext;
  return new SessionMcpManager(context, manager, new McpSettingsGate(), {
    createAuthorizationCoordinator: () => coordinator as never,
  });
}

describe('daemon MCP authorization simulation', () => {
  it('runs startup, first session attach, prepare and reconnect', async () => {
    mocks.discoverTools.mockResolvedValue([]);
    mocks.discoverPrompts.mockResolvedValue([]);
    mocks.discoverResources.mockResolvedValue([]);
    const firstAction: McpAuthorizationAction = {
      ...ACTION,
      authorizationRequestId: 'auth-1',
    };
    const freshAction: McpAuthorizationAction = {
      ...ACTION,
      authorizationRequestId: 'auth-2',
    };
    // 【補足】authorized が false の間は接続のたびに「認可が必要」エラーを投げ、true になったら
    // 偽クライアントを返す。nextAction で投げるアクション（auth-1 → auth-2）を切り替える。
    let authorized = false;
    let nextAction = firstAction;
    mocks.connectToMcpServer.mockImplementation(async () => {
      if (!authorized) throw new McpAuthorizationRequiredError(nextAction);
      return createFakeClient();
    });

    const manager = new McpManager(
      {} as ResourceService,
      new Map([['http', { connect: vi.fn() }]]) as McpConnectorMap,
      '1.0.0',
      false,
      {
        enableEnvironmentVariableRedaction: false,
        allowedEnvironmentVariables: [],
        blockedEnvironmentVariables: [],
      },
    );
    const server = registration();

    // Daemon startup: prewarm the user-level gateway server without an
    // interactive auth flow.
    // デーモン起動: 対話的な認可フローなしで、ユーザーレベルのゲートウェイサーバーを事前接続する。
    // 【補足】結果は 'auth_required' で、プール上のクライアントが認可アクション（auth-1）を保持する。
    const loaded = await manager.reloadUserMcpServers([server]);
    expect(loaded[0]?.outcome).toBe('auth_required');
    expect(manager.getStatus(server.key)).toBe(MCPServerStatus.AUTH_REQUIRED);
    expect(
      manager.getClient(server.key)?.getAuthorizationRequiredError()?.action,
    ).toEqual(firstAction);

    // Three sessions attach to the same parked pool entry. Their own
    // coordinators must see the action without waiting for another event.
    // 3 つのセッションが同じ待機中（parked）のプールエントリにアタッチする。各セッションの
    // コーディネーターは、別のイベントを待たずにアクションを見られなければならない。
    const coordinators = [
      new TestAuthorizationCoordinator(),
      new TestAuthorizationCoordinator(),
      new TestAuthorizationCoordinator(),
    ];
    const sessions = coordinators.map((coordinator, index) =>
      createSession(`sess-${index}`, server, manager, coordinator),
    );
    for (const session of sessions) await session.initialize();
    for (const coordinator of coordinators) {
      expect(coordinator.getAction()?.authorizationRequestId).toBe('auth-1');
    }

    // Explicit authorize reconnects the same parked client. Drop the cached
    // action first so the preparation exercise really starts from a reconnect.
    // 明示的な認可準備は、待機中の同じクライアントを再接続する。準備処理が本当に再接続から
    // 始まるよう、先にキャッシュ済みのアクションを捨てておく。
    // 【補足】再接続で新しいアクション（auth-2）が得られ、プール側の保持値も更新されること。
    coordinators[2].cancelServer();
    nextAction = freshAction;
    await expect(
      sessions[2].prepareMcpAuthorization('figma'),
    ).resolves.toEqual({ kind: 'action', action: freshAction });
    expect(
      manager.getClient(server.key)?.getAuthorizationRequiredError()?.action,
    ).toEqual(freshAction);

    // The host completes authorization; the coordinator callback reconnects
    // the pooled client and it reaches CONNECTED.
    // ホストが認可を完了する。コーディネーターのコールバックがプール上のクライアントを再接続し、
    // CONNECTED に到達する。【補足】全セッションで「認可待ちサーバー」が無くなることも確認する。
    authorized = true;
    await expect(coordinators[2].authorize()).resolves.toEqual({
      state: 'completed',
    });
    expect(manager.getStatus(server.key)).toBe(MCPServerStatus.CONNECTED);
    for (const session of sessions) {
      expect(session.getNeedsAuthServerNames()).toEqual([]);
    }

    for (const session of sessions) await session.dispose();
    await manager.dispose();
  });
});
