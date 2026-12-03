/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProgressNotificationSchema,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { McpClientContext } from '../mcpClientContext.js';
import type { McpElicitationHandler } from '../elicitation.js';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import type { McpConnector } from '../connector/types.js';
import { mcpServerKey } from '../server-key.js';
import { McpClient } from './mcpClient.js';
import { mcpClientRequiresOAuth } from '../oauthState.js';
import { mcpServerKeyId } from '../server-key.js';
import { McpAuthorizationRequiredError } from '../authorization.js';
import { UnauthorizedError } from '../../utils/errors.js';
import type { McpClientEvent } from './types.js';

// 【補足】このファイルの役割: mcp/client/mcpClient.ts の McpClient（MCP サーバー 1 台との接続を管理する
// クラス。mcpManager.ts から生成される）の単体テスト。
// MCP（Model Context Protocol）は、外部サーバーが提供するツール・プロンプト・リソースを
// AI エージェントから使えるようにするプロトコル。McpClient は接続の状態遷移
// （DISCONNECTED → CONNECTING → CONNECTED / AUTH_REQUIRED）、カタログ（ツール等の一覧）の取得とキャッシュ、
// ツール呼び出し、切断時の再接続、サーバーからの変更通知への対応を担う。
// テスト方針: 実際の接続処理（connectToMcpServer）と一覧取得（discoverTools 等）をモックにし、
// MCP SDK の Client も偽物（createFakeClient）を返すことで、McpClient 自身の制御ロジックだけを検証する。

// 【補足】vi.mock のファクトリから参照するモック関数を、巻き上げ（hoist）より前に用意する。
const mocks = vi.hoisted(() => ({
  connectToMcpServer: vi.fn(),
  discoverTools: vi.fn(),
  discoverPrompts: vi.fn(),
  discoverResources: vi.fn(),
  invokeMcpPrompt: vi.fn(),
}));

// 【補足】importOriginal で本物のモジュールを読み込み、対象の関数だけをモックに差し替える
// （部分モック）。他の export（型や定数など）は本物のまま使える。
vi.mock('../connector/connectMcpServer.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    connectToMcpServer: mocks.connectToMcpServer,
  };
});

vi.mock('../tools/mcp-tool.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, discoverTools: mocks.discoverTools };
});

vi.mock('../tools/mcp-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    discoverPrompts: mocks.discoverPrompts,
    invokeMcpPrompt: mocks.invokeMcpPrompt,
  };
});

vi.mock('../tools/mcp-resource.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, discoverResources: mocks.discoverResources };
});

// Imported after the mock so MCPServerStatus is the real enum (spread above).
// モック設定の後で import するので、MCPServerStatus は（上でスプレッドした）本物の enum になる。
// 【補足】トップレベル await による動的 import（ESM ではモジュール直下で await が使える）。
const { MCPServerStatus } = await import('./mcpClient.js');

// 【補足】偽の MCP SDK Client と、テストから操作・検査するための部品の組。
// handlers には McpClient が登録した通知ハンドラーが入り、テストから直接呼んで「サーバーから通知が来た」状況を再現する。
interface FakeClient {
  client: Client;
  handlers: Map<unknown, (n: unknown) => Promise<void>>;
  callTool: ReturnType<typeof vi.fn>;
  request: ReturnType<typeof vi.fn>;
  notification: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

// 【補足】MCP SDK の Client を模した偽オブジェクトを作る。capabilities はサーバーが対応する機能
// （tools / prompts / resources / extensions）で、McpClient はこれを見て通知ハンドラーの登録などを決める。
// callTool は常に 'ok' を、request（resources/read 等）は 'body' を返す。
// 【注意: 実装との差異】mcpClient.ts の registerNotificationHandlers() はメソッド名の文字列
// （'notifications/tools/list_changed' など）をキーにハンドラーを登録するが、下の一部のテストは
// SDK のスキーマオブジェクト（ToolListChangedNotificationSchema など）をキーに handlers.get() している。
// そのため「McpClient change refresh」の 4 件は handler が見つからず失敗する（本作業時点で確認）。
function createFakeClient(
  capabilities: Record<string, unknown> = {
    tools: {},
    prompts: {},
    resources: {},
  },
): FakeClient {
  const handlers = new Map<unknown, (n: unknown) => Promise<void>>();
  const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  const request = vi.fn(async () => ({ contents: [{ uri: 'u', text: 'body' }] }));
  const notification = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const client = {
    getServerCapabilities: () => capabilities,
    getProtocolEra: () => 'legacy',
    setNotificationHandler: (schema: unknown, handler: (n: unknown) => Promise<void>) => {
      handlers.set(schema, handler);
    },
    getInstructions: () => 'server-instructions',
    callTool,
    request,
    notification,
    close,
    onclose: undefined,
    onerror: undefined,
  } as unknown as Client;
  return { client, handlers, callTool, request, notification, close };
}

// 【補足】serverConfig は stdio（子プロセス起動）型、httpConfig はネットワーク（HTTP）型の設定。
// 切断時に自動で再接続するのはネットワーク型だけなので、両者でテストを分けている。
const serverConfig = { command: 'node', args: ['server.js'] } as MCPServerConfig;
const httpConfig: MCPServerConfig = {
  type: 'http',
  url: 'https://example.test/mcp',
};

/** Fires the wrapped onclose as the SDK does when the socket drops. （ソケットが切れたときに SDK が行うのと同じように、McpClient がラップした onclose を発火させる） */
function dropConnection(fake: FakeClient): void {
  (fake.client as unknown as { onclose?: () => void }).onclose?.();
}

// 【補足】McpClient が組み込み先（ホスト）から受け取る環境情報の最小構成。
// 環境変数のマスキング無効・診断ログはモック・フォルダは信頼済み。
function createHostContext(): McpClientContext {
  return {
    sanitizationConfig: {
      enableEnvironmentVariableRedaction: false,
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
    },
    emitMcpDiagnostic: vi.fn(),
    isTrustedFolder: () => true,
  } as unknown as McpClientContext;
}

// 【補足】接続方法（トランスポートの作り方）を提供するコネクターの偽物。connectToMcpServer がモックなので中身は使われない。
const connector: McpConnector = {
  connect: vi.fn(async () => ({ transport: {} as never })),
};

// 【補足】テスト対象の McpClient を作るヘルパー。listener を省略すると、届いたイベント
// （status / tools / resources など）を events 配列に記録する。overrides で個別の設定を差し替えられる。
function createClient(overrides: {
  listener?: (e: McpClientEvent) => void | Promise<void>;
  callMetadataProvider?: (c: McpClient) => Record<string, unknown> | undefined;
  elicitationHandler?: McpElicitationHandler;
  serverConfig?: MCPServerConfig;
} = {}) {
  const events: McpClientEvent[] = [];
  const listener =
    overrides.listener ??
    ((e: McpClientEvent) => {
      events.push(e);
    });
  const client = new McpClient({
    serverKey: mcpServerKey('sdk', 'test-server'),
    serverName: 'test-server',
    serverConfig: overrides.serverConfig ?? serverConfig,
    clientVersion: '1.0.0',
    debugMode: false,
    hostContext: createHostContext(),
    listener,
    elicitationHandler: overrides.elicitationHandler,
    callMetadataProvider: overrides.callMetadataProvider,
  });
  return { client, events };
}

// 【補足】既定では各カタログの取得結果を空にしておく。
beforeEach(() => {
  vi.clearAllMocks();
  mocks.discoverTools.mockResolvedValue([]);
  mocks.discoverPrompts.mockResolvedValue([]);
  mocks.discoverResources.mockResolvedValue([]);
});

describe('McpClient connect lifecycle', () => {
  // 【補足】接続処理中に connect() が同時に 2 回呼ばれても、実際の接続は 1 回だけ行い、
  // 両方の呼び出しが同じ結果を待つことを確認する（多重接続によるプロセスやソケットの重複を防ぐ）。
  // release() を後から呼ぶことで、接続処理を「進行中」のまま止めておいている。
  it('shares one in-flight connect across concurrent callers', async () => {
    const fake = createFakeClient();
    let release!: () => void;
    mocks.connectToMcpServer.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(fake.client);
        }),
    );
    const { client } = createClient();

    const first = client.connect(connector);
    const second = client.connect(connector);
    await vi.waitFor(() =>
      expect(mocks.connectToMcpServer).toHaveBeenCalledOnce(),
    );
    release();
    await Promise.all([first, second]);

    expect(mocks.connectToMcpServer).toHaveBeenCalledOnce();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
  });

  // 【補足】OAuth が必要と記録されたサーバー（mcpClientRequiresOAuth）で、型付きでない汎用エラーにより
  // 接続が失敗した場合、例外を投げずに AUTH_REQUIRED（認証待ち）状態で待機することを確認する。
  // ユーザーが後から認証すれば接続できるようにするため。グローバル状態なので最後に削除して後始末する。
  it('parks in AUTH_REQUIRED when an auth attempt fails without a typed error', async () => {
    mocks.connectToMcpServer.mockRejectedValueOnce(
      new Error('Failed to handle automatic OAuth'),
    );
    const oauthStateKey = mcpServerKeyId(mcpServerKey('sdk', 'test-server'));
    mcpClientRequiresOAuth.set(oauthStateKey, true);
    const { client } = createClient();

    await client.connect(connector);

    expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
    mcpClientRequiresOAuth.delete(oauthStateKey);
  });

  // 【補足】1 回目の接続で得た認可要求（ブラウザで開く URL など）が、新しい接続試行の開始時に
  // 破棄されることを確認する。古い（期限切れかもしれない）認可 URL をユーザーに見せ続けないため。
  it('drops a previous attempt action when a new connection attempt starts', async () => {
    const authorizationError = new McpAuthorizationRequiredError({
      type: 'open_url',
      serverId: 'user:apphub',
      connectionId: 'conn-1',
      authorizationRequestId: 'auth-1',
      url: new URL('https://auth.example.test/start'),
      expiresAtMs: Date.now() + 60_000,
    });
    mocks.connectToMcpServer.mockRejectedValueOnce(authorizationError);
    const { client } = createClient();
    await client.connect(connector);
    expect(client.getAuthorizationRequiredError()).toBe(authorizationError);

    mocks.connectToMcpServer.mockRejectedValueOnce(
      new UnauthorizedError('MCP server requires authentication'),
    );
    await client.disconnect();
    await client.connect(connector);

    expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
    expect(client.getAuthorizationRequiredError()).toBeUndefined();
  });

  // 【補足】汎用の UnauthorizedError の cause（原因）に McpAuthorizationRequiredError が包まれている場合でも、
  // それを取り出して認可要求として保持することを確認する（仲介者経由の認可フローに対応するため）。
  it('keeps a brokered action wrapped by a generic auth failure', async () => {
    const authorizationError = new McpAuthorizationRequiredError({
      type: 'open_url',
      serverId: 'user:apphub',
      connectionId: 'conn-1',
      authorizationRequestId: 'auth-1',
      url: new URL('https://auth.example.test/start'),
      expiresAtMs: Date.now() + 60_000,
    });
    const wrapped = new UnauthorizedError('MCP server requires authentication');
    (wrapped as Error & { cause?: unknown }).cause = authorizationError;
    mocks.connectToMcpServer.mockRejectedValueOnce(wrapped);
    const { client } = createClient();

    await client.connect(connector);

    expect(client.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
    expect(client.getAuthorizationRequiredError()).toBe(authorizationError);
  });

  // 【補足】リスナーが非同期で時間のかかる処理をしても、状態イベントが発生順
  // （CONNECTING → CONNECTED）に 1 つずつ配送されることを確認する。
  // CONNECTING の処理を gate で止めている間に CONNECTED が先に届くと、UI の状態表示が逆転してしまう。
  it('serializes status events for each listener', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = createClient({
      listener: async (event) => {
        if (
          event.type === 'status' &&
          event.status === MCPServerStatus.CONNECTING
        ) {
          await gate;
        }
        if (event.type === 'status') seen.push(event.status);
      },
    });

    await client.connect(connector);
    release();

    await vi.waitFor(() =>
      expect(seen).toEqual([
        MCPServerStatus.CONNECTING,
        MCPServerStatus.CONNECTED,
      ]),
    );
  });

  // 【補足】正常な接続: 渡したコネクターが接続処理に渡り、CONNECTED になり、
  // CONNECTING → CONNECTED の状態イベントが通知されることを確認する。
  it('connects through the supplied connector and reports status transitions', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client, events } = createClient();

    await client.connect(connector);

    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(client.isConnected()).toBe(true);
    expect(mocks.connectToMcpServer).toHaveBeenCalledOnce();
    const options = mocks.connectToMcpServer.mock.calls[0][0];
    expect(options.connector).toBe(connector);
    await vi.waitFor(() =>
      expect(
        events.filter((e) => e.type === 'status').map((e) => e.status),
      ).toEqual([
        MCPServerStatus.CONNECTING,
        MCPServerStatus.CONNECTED,
      ]),
    );
  });

  // 【補足】コネクターが初期化ハンドシェイク時に宣言する拡張機能（clientExtensions）を提供でき、
  // それが接続処理まで届くことを確認する。
  it('lets the connector contribute handshake extensions', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const extendedConnector: McpConnector = {
      ...connector,
      clientExtensions: () => ['ext-a'],
    };
    const { client } = createClient();

    await client.connect(extendedConnector);

    const options = mocks.connectToMcpServer.mock.calls[0][0];
    expect(
      options.connector.clientExtensions?.({
        serverName: 'test-server',
        config: serverConfig,
      }),
    ).toEqual(['ext-a']);
  });

  // 【補足】elicitation（MCP サーバーがユーザーに追加入力を求める仕組み）のハンドラーが、
  // 指定しない場合は undefined、指定した場合はそのまま接続処理へ渡ることを確認する。
  it('passes the session elicitation handler through to the connection', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client: withoutHandler } = createClient();
    await withoutHandler.connect(connector);
    expect(
      mocks.connectToMcpServer.mock.calls[0][0].elicitationHandler,
    ).toBeUndefined();

    vi.clearAllMocks();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const handler: McpElicitationHandler = {
      request: async () => ({ action: 'cancel' }),
    };
    const { client: withHandler } = createClient({
      elicitationHandler: handler,
    });
    await withHandler.connect(connector);
    expect(mocks.connectToMcpServer.mock.calls[0][0].elicitationHandler).toBe(
      handler,
    );
  });

  // 【補足】接続済みの状態で再度 connect() するとエラーになる（先に切断が必要）ことを確認する。
  it('refuses to connect twice', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    await expect(client.connect(connector)).rejects.toThrow(/disconnected/);
  });

  // 【補足】接続失敗時はエラーを投げつつ DISCONNECTED に戻り、理由 'connect_failed' の状態イベントを出すことを確認する。
  it('returns to DISCONNECTED and clears the client when connect fails', async () => {
    mocks.connectToMcpServer.mockRejectedValue(new Error('handshake failed'));
    const { client, events } = createClient();

    await expect(client.connect(connector)).rejects.toThrow('handshake failed');
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() =>
      expect(
        events.some(
          (e) =>
            e.type === 'status' &&
            e.status === MCPServerStatus.DISCONNECTED &&
            e.reason === 'connect_failed',
        ),
      ).toBe(true),
    );
  });

  // 【補足】disconnect() で SDK の Client を close し、DISCONNECTED になることを確認する。
  // 意図的な切断として記録され、後で自動再接続されない（下の tool calls のテスト参照）。
  it('disconnect closes the client and marks an intentional disconnect', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    await client.disconnect();

    expect(fake.close).toHaveBeenCalledOnce();
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(client.isConnected()).toBe(false);
  });

  // 【補足】McpClient が知らないうちに下位の通信が切れた（onclose 発火）場合、
  // DISCONNECTED になり理由 'network' の状態イベントを出すことを確認する。
  it('drops to DISCONNECTED when the transport closes underneath it', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client, events } = createClient();
    await client.connect(connector);

    // The client wrapped onclose; fire it as the SDK would on a socket drop.
    // McpClient は onclose をラップしているので、ソケット切断時の SDK と同じようにそれを発火させる。
    dropConnection(fake);

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    await vi.waitFor(() =>
      expect(
        events.some(
          (e) =>
            e.type === 'status' &&
            e.status === MCPServerStatus.DISCONNECTED &&
            e.reason === 'network',
        ),
      ).toBe(true),
    );
  });

  // 【補足】HTTP 接続が切れた後に ensureConnected() が同時に 2 回呼ばれても、再接続は 1 回
  // （初回接続と合わせて合計 2 回）にまとめられ、カタログ（ツール・プロンプト・リソース）の再取得も 1 回だけで済むことを確認する。
  it('coalesces concurrent network recovery and refreshes the catalog once', async () => {
    const initial = createFakeClient();
    const recovered = createFakeClient();
    let resolveRecovery: ((client: Client) => void) | undefined;
    const recovery = new Promise<Client>((resolve) => {
      resolveRecovery = resolve;
    });
    mocks.connectToMcpServer
      .mockResolvedValueOnce(initial.client)
      .mockReturnValueOnce(recovery);
    const { client } = createClient({
      serverConfig: httpConfig,
    });
    await client.connect(connector);
    dropConnection(initial);

    const first = client.ensureConnected();
    const second = client.ensureConnected();
    resolveRecovery?.(recovered.client);
    await Promise.all([first, second]);

    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
    expect(mocks.discoverTools).toHaveBeenCalledOnce();
    expect(mocks.discoverPrompts).toHaveBeenCalledOnce();
    expect(mocks.discoverResources).toHaveBeenCalledOnce();
  });

  // 【補足】stdio（子プロセス）の接続が切れた場合は自動再接続せずエラーにすることを確認する。
  // 子プロセスが落ちた原因（クラッシュ等）が解消されないまま再起動を繰り返さないため。
  it('does not lazily recover a dropped stdio connection', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);
    dropConnection(fake);

    await expect(client.ensureConnected()).rejects.toThrow(/not connected/);
  });
});

describe('McpClient discovery and cache', () => {
  // 【補足】discover() でツール・プロンプト・リソースの 3 種類の一覧を取得し、保持することを確認する。
  it('discover() populates and caches all three catalogs', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const tool = { name: 'mcp__test-server__t' } as never;
    const prompt = { name: 'p', originalName: 'p', serverName: 'test-server' } as never;
    const resource = { uri: 'r://x' } as never;
    mocks.discoverTools.mockResolvedValue([tool]);
    mocks.discoverPrompts.mockResolvedValue([prompt]);
    mocks.discoverResources.mockResolvedValue([resource]);
    const { client } = createClient();
    await client.connect(connector);

    await client.discover();

    expect(client.getDiscoveredTools()).toEqual([tool]);
    expect(client.getDiscoveredPrompts()).toEqual([prompt]);
    expect(client.getDiscoveredResources()).toEqual([resource]);
  });

  // 【補足】プロンプト取得結果を「名前 + 引数」の組でキャッシュすることを確認する。
  // 同じ引数なら 2 回目はサーバーに問い合わせず、引数が違えば再取得する。
  // 【注意: 実装との差異】テスト名にある「一覧変更時の無効化」はこのテストでは検証しておらず、
  // 下の 'McpClient change refresh' 側のテストで扱っている。
  it('getPrompt caches by name+args and invalidates on prompt list change', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    mocks.invokeMcpPrompt.mockResolvedValue({ messages: [] });
    const { client } = createClient();
    await client.connect(connector);

    await client.getPrompt('p', { a: '1' });
    await client.getPrompt('p', { a: '1' });
    expect(mocks.invokeMcpPrompt).toHaveBeenCalledOnce();

    await client.getPrompt('p', { a: '2' });
    expect(mocks.invokeMcpPrompt).toHaveBeenCalledTimes(2);
  });

  // 【補足】リソースの読み取り結果を URI 単位でキャッシュし、同じ URI の 2 回目はサーバーに問い合わせないことを確認する。
  it('getResource caches by uri', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    await client.getResource('r://x');
    await client.getResource('r://x');
    expect(fake.request).toHaveBeenCalledOnce();
  });
});

describe('McpClient tool calls', () => {
  // 【補足】ツール呼び出しの _meta（MCP のメタデータ欄）について、callMetadataProvider が提供する値が
  // 呼び出し元の値より優先されることを確認する。'qwen/session' のような認証用の値を、
  // 呼び出し元（＝モデルが生成した引数など）が偽装（spoofed）できないようにするためのセキュリティ上の要件。
  // 衝突しないキー（other / keep）は両方とも残る。
  it('merges contributed _meta over caller-supplied keys', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient({
      callMetadataProvider: () => ({ 'qwen/session': { token: 'sec' }, keep: 1 }),
    });
    await client.connect(connector);

    await client.callMcpTool({
      name: 't',
      arguments: { x: 1 },
      _meta: { 'qwen/session': { token: 'spoofed' }, other: 2 },
    });

    const sent = fake.callTool.mock.calls[0][0];
    expect(sent._meta['qwen/session']).toEqual({ token: 'sec' });
    expect(sent._meta.other).toBe(2);
    expect(sent._meta.keep).toBe(1);
  });

  // 【補足】一度も接続していない状態でのツール呼び出しはエラーになることを確認する。
  it('rejects a tool call when not connected', async () => {
    const { client } = createClient();
    await expect(client.callMcpTool({ name: 't' })).rejects.toThrow(/not connected/);
  });

  // 【補足】HTTP 接続が切れた状態で 3 件のツール呼び出しが同時に来たケース。確認内容:
  //   1. 再接続は 1 回だけ（接続処理は合計 2 回）
  //   2. 1 件をキャンセル（AbortController.abort）しても、そのツール呼び出しだけが失敗し、
  //      他の 2 件の待機や再接続自体は止まらない
  //   3. 切断済みの古い Client ではなく、再接続後の Client でツールが 2 回実行される
  it('recovers a dropped network connection once for concurrent tool calls; a cancelled call only stops its own wait', async () => {
    const initial = createFakeClient();
    const recovered = createFakeClient();
    let resolveRecovery: ((client: Client) => void) | undefined;
    const recovery = new Promise<Client>((resolve) => {
      resolveRecovery = resolve;
    });
    mocks.connectToMcpServer
      .mockResolvedValueOnce(initial.client)
      .mockReturnValueOnce(recovery);
    const { client } = createClient({
      serverConfig: httpConfig,
    });
    await client.connect(connector);
    dropConnection(initial);

    const controller = new AbortController();
    const cancelled = client.callMcpTool(
      { name: 't' },
      { signal: controller.signal },
    );
    const waiting = [
      client.callMcpTool({ name: 't' }),
      client.callMcpTool({ name: 't' }),
    ];
    controller.abort(new Error('cancelled by caller'));
    await expect(cancelled).rejects.toThrow('cancelled by caller');

    resolveRecovery?.(recovered.client);
    await Promise.all(waiting);
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
    expect(initial.callTool).not.toHaveBeenCalled();
    expect(recovered.callTool).toHaveBeenCalledTimes(2);
  });

  // 【補足】ツール呼び出し時に自動再接続しない 2 つのケースを確認する:
  //   - stdio 接続が切れた場合 → 'not connected'
  //   - HTTP でもユーザーが意図的に切断（無効化）した場合 → 'was disconnected'
  // 接続処理の呼び出しは各クライアントの初回接続分の 2 回だけで、再接続は起きない。
  it('does not recover a dropped stdio connection or an intentional disconnect for a tool call', async () => {
    const stdio = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(stdio.client);
    const dropped = createClient().client;
    await dropped.connect(connector);
    dropConnection(stdio);
    await expect(dropped.callMcpTool({ name: 't' })).rejects.toThrow(
      /not connected/,
    );

    const disabled = createClient({
      serverConfig: httpConfig,
    }).client;
    await disabled.connect(connector);
    await disabled.disconnect();
    await expect(disabled.callMcpTool({ name: 't' })).rejects.toThrow(
      /was disconnected/,
    );
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
  });
});

describe('McpClient change refresh', () => {
  // 【補足】サーバーから「ツール一覧が変わった」通知を受けたら、ツールを再取得してリスナーへ 'tools' イベントを出すことを確認する。
  it('re-discovers tools and notifies on tools/list_changed', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client, events } = createClient();
    await client.connect(connector);
    mocks.discoverTools.mockResolvedValue([{ name: 't2' } as never]);

    const handler = fake.handlers.get(ToolListChangedNotificationSchema);
    expect(handler).toBeDefined();
    await handler!({});

    expect(client.getDiscoveredTools()).toEqual([{ name: 't2' }]);
    expect(events.some((e) => e.type === 'tools')).toBe(true);
  });

  // 【補足】「プロンプト一覧が変わった」通知を受けたら、プロンプトのキャッシュを捨てて次回は取り直すことを確認する。
  it('re-discovers prompts and clears the prompt cache on prompts/list_changed', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    mocks.invokeMcpPrompt.mockResolvedValue({ messages: [] });
    const { client } = createClient();
    await client.connect(connector);
    await client.getPrompt('p');
    expect(mocks.invokeMcpPrompt).toHaveBeenCalledOnce();

    await fake.handlers.get(PromptListChangedNotificationSchema)!({});
    await client.getPrompt('p');
    // Cache was cleared by the refresh, so the prompt is fetched again.
    // 再取得（refresh）でキャッシュが消えたので、プロンプトがもう一度取得される。
    expect(mocks.invokeMcpPrompt).toHaveBeenCalledTimes(2);
  });

  // 【補足】「リソース一覧が変わった」通知を受けたら、リソースを再取得して 'resources' イベントを出すことを確認する。
  it('re-discovers resources on resources/list_changed', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client, events } = createClient();
    await client.connect(connector);
    mocks.discoverResources.mockResolvedValue([{ uri: 'r://new' } as never]);

    await fake.handlers.get(ResourceListChangedNotificationSchema)!({});

    expect(client.getDiscoveredResources()).toEqual([{ uri: 'r://new' }]);
    expect(events.some((e) => e.type === 'resources')).toBe(true);
  });

  // 【補足】長時間かかるツール実行中の進捗通知（notifications/progress）が、コネクターの
  // progressReporter に転送されること、またツール一覧取得にも同じ progressReporter が渡ることを確認する。
  // mock.calls[0][5] は discoverTools の 6 番目の引数（オプション）を指す。
  it('routes progress through the connector reporter', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const handleProgress = vi.fn();
    const progressConnector: McpConnector = {
      ...connector,
      progressReporter: {
        registerProgressToken: vi.fn(),
        unregisterProgressToken: vi.fn(),
        handleProgress,
      },
    };
    const { client } = createClient();

    await client.connect(progressConnector);
    await client.discoverTools();

    expect(mocks.discoverTools.mock.calls[0][5].progressReporter).toBe(
      progressConnector.progressReporter,
    );
    const notification = {
      params: { progressToken: 'p', progress: 1 },
    };
    await fake.handlers.get(ProgressNotificationSchema)!(notification);
    expect(handleProgress).toHaveBeenCalledWith(notification);
  });
});

describe('McpClient tool discovery retry', () => {
  // 【補足】初回のツール一覧取得がタイムアウトで失敗しても（onError で通知され、結果は空）、
  // 5 秒後に自動で再取得し、成功したらエラー状態を消して 'tools' イベントを出すことを確認する。
  // サーバーの起動が遅いだけでツールが永久に使えなくなるのを防ぐため。
  // vi.useFakeTimers で時間を仮想化し、advanceTimersByTimeAsync で 5 秒を一瞬で進める。
  it('re-discovers after a failed first tools/list and announces the catalog', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeClient();
      mocks.connectToMcpServer.mockResolvedValue(fake.client);
      mocks.discoverTools.mockImplementationOnce(
        async (...args: unknown[]) => {
          (args[5] as { onError?: (error: unknown) => void }).onError?.(
            new Error('MCP error -32001: Request timed out'),
          );
          return [];
        },
      );
      const { client, events } = createClient();
      await client.connect(connector);
      await client.discoverTools();
      expect(client.getDiscoveredTools()).toEqual([]);
      expect(client.getToolDiscoveryError()).toBeInstanceOf(Error);

      mocks.discoverTools.mockResolvedValue([
        { serverToolName: 'recovered' } as never,
      ]);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() =>
        expect(client.getDiscoveredTools()).toEqual([
          { serverToolName: 'recovered' },
        ]),
      );

      expect(client.getToolDiscoveryError()).toBeUndefined();
      expect(events.some((e) => e.type === 'tools')).toBe(true);
      await client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】一度取得できたツール一覧は、その後の再取得（list_changed 通知による）が失敗しても
  // 空で上書きせず保持し、'tools' イベントも出さないことを確認する（一時的な障害でツールが消えないように）。
  // エラーは getToolDiscoveryError() で参照できる。
  it('keeps the reported catalog when a refresh fails', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    mocks.discoverTools.mockResolvedValue([
      { serverToolName: 'kept' } as never,
    ]);
    const { client, events } = createClient();
    await client.connect(connector);
    await client.discoverTools();
    expect(client.getDiscoveredTools()).toEqual([{ serverToolName: 'kept' }]);

    mocks.discoverTools.mockImplementationOnce(
      async (...args: unknown[]) => {
        (args[5] as { onError?: (error: unknown) => void }).onError?.(
          new Error('MCP error -32001: Request timed out'),
        );
        return [];
      },
    );
    const handler = fake.handlers.get('notifications/tools/list_changed')!;
    await handler({});

    expect(client.getDiscoveredTools()).toEqual([{ serverToolName: 'kept' }]);
    expect(client.getToolDiscoveryError()).toBeInstanceOf(Error);
    expect(events.filter((e) => e.type === 'tools')).toHaveLength(0);
    await client.disconnect();
  });

  // 【補足】失敗が続く場合の再取得は回数に上限があることを確認する。
  // 待ち時間は 5 秒 → 20 秒 → 60 秒 → 180 秒 → 300 秒（mcpClient.ts の再試行間隔の定数）で、
  // 初回 + 5 回 = 合計 6 回で打ち切られ、その後 1 時間待っても増えない。
  it('re-discovers a bounded number of times after repeated failures', async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeClient();
      mocks.connectToMcpServer.mockResolvedValue(fake.client);
      mocks.discoverTools.mockImplementation(async (...args: unknown[]) => {
        (args[5] as { onError?: (error: unknown) => void }).onError?.(
          new Error('MCP error -32001: Request timed out'),
        );
        return [];
      });
      const { client } = createClient();
      await client.connect(connector);
      await client.discoverTools();
      expect(mocks.discoverTools).toHaveBeenCalledTimes(1);

      // The five backoff delays, then a long silence.
      // 5 回分のバックオフ待ち時間を進め、その後しばらく何も起きない時間を置く。
      await vi.advanceTimersByTimeAsync(
        5_000 + 20_000 + 60_000 + 180_000 + 300_000 + 10_000,
      );
      expect(mocks.discoverTools).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(mocks.discoverTools).toHaveBeenCalledTimes(6);
      await client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('McpClient notifications and extensions', () => {
  // 【補足】接続中の Client を通じて、qwen 独自の通知（セッション状態の変化）をサーバーへ送れることを確認する。
  it('sends a protocol notification on the live connection', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    await client.sendNotification('qwen/session-state-changed', { state: 'anonymous' });

    expect(fake.notification).toHaveBeenCalledOnce();
    expect(fake.notification.mock.calls[0][0]).toMatchObject({
      method: 'qwen/session-state-changed',
    });
  });

  // 【補足】未接続のときは通知を送らずエラーにすることを確認する。
  it('refuses to send a notification when not connected', async () => {
    const { client } = createClient();
    await expect(client.sendNotification('m', {})).rejects.toThrow(/not connected/);
  });

  // 【補足】サーバーが capabilities.extensions で宣言した拡張だけを「対応している」と判定することを確認する。
  it('reports extension support from server capabilities', async () => {
    const fake = createFakeClient({
      tools: {},
      extensions: { 'qwen/session-state-v1': {} },
    });
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    expect(client.supportsExtension('qwen/session-state-v1')).toBe(true);
    expect(client.supportsExtension('other')).toBe(false);
  });

  // 【補足】サーバーが提供する instructions（モデル向けの使い方説明）と、サーバー名・キー・設定を取得できることを確認する。
  it('exposes server instructions and identity', async () => {
    const fake = createFakeClient();
    mocks.connectToMcpServer.mockResolvedValue(fake.client);
    const { client } = createClient();
    await client.connect(connector);

    expect(client.getInstructions()).toBe('server-instructions');
    expect(client.getServerName()).toBe('test-server');
    expect(client.getServerKey()).toEqual(mcpServerKey('sdk', 'test-server'));
    expect(client.getServerConfig()).toBe(serverConfig);
  });
});
