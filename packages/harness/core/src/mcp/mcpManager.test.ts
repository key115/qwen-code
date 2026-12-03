/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import type { ResourceService } from '@qwen-code/resource';
import type { MCPServerConfig } from './mcpServerConfig.js';
import type { McpConnector, McpConnectorMap } from './connector/types.js';
import { UnauthorizedError } from '../utils/errors.js';
import {
  mcpServerKey,
  mcpServerKeyId,
  type McpSourceId,
} from './server-key.js';
import { McpManager } from './mcpManager.js';
import type { McpServerRegistration } from './mcpManager.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: ./mcpManager.ts の McpManager（プロセス全体で共有する MCP 接続プール）を検証する。
// McpManager は複数セッションから使われる MCP サーバー接続を 1 か所で管理し、
//   - 起動時のユーザーレベルサーバー事前接続（prewarm: reloadUserMcpServers / init）
//   - セッションごとの登録と参照カウント（registerMcpServers / unregisterSession）
//   - 同一設定の stdio サーバーの重複排除（同じプロセスを 2 回起動しない）
//   - 認可が必要なサーバーの「待機（parking）」、設定変更時の差し替え、デーモンの所有権に基づく取り下げ
// を担う。ここでは実接続（connectToMcpServer）とツール等の探索をモック化し、プールの判断ロジックだけを確認する。

// 【補足】ネットワーク境界のモック。vi.hoisted で vi.mock より先に生成する。
const mocks = vi.hoisted(() => ({
  connectToMcpServer: vi.fn(),
  discoverTools: vi.fn(),
  discoverPrompts: vi.fn(),
  discoverResources: vi.fn(),
  invokeMcpPrompt: vi.fn(),
}));

vi.mock('./connector/connectMcpServer.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    connectToMcpServer: mocks.connectToMcpServer,
  };
});

vi.mock('./tools/mcp-tool.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, discoverTools: mocks.discoverTools };
});

vi.mock('./tools/mcp-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    discoverPrompts: mocks.discoverPrompts,
    invokeMcpPrompt: mocks.invokeMcpPrompt,
  };
});

vi.mock('./tools/mcp-resource.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, discoverResources: mocks.discoverResources };
});

// Imported after the mock so MCPServerStatus is the real enum (spread above) and
// the mocked connectToMcpServer binding is installed before McpClient loads it.
// モックの後で import することで、MCPServerStatus は本物の enum（上でスプレッドしたもの）になり、
// McpClient が読み込む前にモック版の connectToMcpServer が差し込まれた状態になる。
const { MCPServerStatus } = await import('./client/mcpClient.js');

// 【補足】接続成功時に返す MCP SDK Client の最小限の偽物。tools/prompts/resources の能力を持つと申告する。
function createFakeClient() {
  const handlers = new Map<unknown, (n: unknown) => Promise<void>>();
  return {
    getProtocolEra: () => 'legacy',
    getServerCapabilities: () => ({ tools: {}, prompts: {}, resources: {} }),
    setNotificationHandler: (s: unknown, h: (n: unknown) => Promise<void>) => {
      handlers.set(s, h);
    },
    getInstructions: () => undefined,
    callTool: vi.fn(async () => ({ content: [] })),
    request: vi.fn(async () => ({ contents: [] })),
    notification: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onclose: undefined,
    onerror: undefined,
  };
}

// 【補足】共通の stdio サーバー設定と、それを接続するダミーのコネクター（実際の接続は connectToMcpServer のモックが担う）。
const stdioConfig = { command: 'node', args: ['s.js'] } as MCPServerConfig;
const connector: McpConnector = {
  connect: vi.fn(async () => ({ transport: {} as never })),
};
const connectorMap: McpConnectorMap = new Map([['stdio', connector]]);

// 【補足】サーバー登録情報を作るヘルパー。source は設定の発生源（'sdk'、'file:<パス>'、'session:<ID>' など）で、
// 名前と組み合わせてプールキーになる。
function reg(name: string, source: McpSourceId = 'sdk'): McpServerRegistration {
  return {
    key: mcpServerKey(source, name),
    config: stdioConfig,
    rootsDir: os.tmpdir(),
  };
}

// 【補足】テスト用の McpManager を作る（ResourceService はダミー、デバッグ無効、環境変数サニタイズ無効）。
function createManager() {
  const resourceService = {} as ResourceService;
  const manager = new McpManager(
    resourceService,
    connectorMap,
    '1.0.0',
    false,
    {
      enableEnvironmentVariableRedaction: false,
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
    },
  );
  return { manager, resourceService };
}

// 【補足】既定では接続は常に成功し、ツール 't' が 1 つ見つかる状態にする。
beforeEach(() => {
  vi.clearAllMocks();
  mocks.connectToMcpServer.mockImplementation(async () => createFakeClient());
  mocks.discoverTools.mockResolvedValue([{ name: 't' }]);
  mocks.discoverPrompts.mockResolvedValue([]);
  mocks.discoverResources.mockResolvedValue([]);
});

describe('McpManager process lifecycle', () => {
  // 【補足】同じ設定ファイル由来で、名前だけ違い中身が同一の stdio サーバーは 1 回だけ接続し、
  // 残りは「重複」としてスキップする（同じプロセスを何個も起動しないため）。スキップはデバッグログに残る。
  it.each([2, 3])(
    'deduplicates %i identical file-source stdio servers during prewarm and registration',
    async (count) => {
      const { manager } = createManager();
      const servers = Array.from({ length: count }, (_, index) => ({
        ...reg(`dup-${index}`, 'file:/user/settings.json'),
        config: { ...stdioConfig, env: { A: '1', B: '2' } },
      }));
      const debug = vi.spyOn(runLogger, 'debug');
      try {
        await manager.reloadUserMcpServers(servers);
        await manager.registerMcpServers('s1', servers);
        expect(mocks.connectToMcpServer).toHaveBeenCalledOnce();
        expect(manager.getClient(servers[0].key)).toBeDefined();
        for (const server of servers.slice(1)) {
          expect(manager.getClient(server.key)).toBeUndefined();
          expect(debug).toHaveBeenCalledWith(
            `[MCP] Skipping "${server.key.name}" — duplicate of "dup-0" (same transport signature)`,
          );
        }
      } finally {
        debug.mockRestore();
        await manager.dispose();
      }
    },
  );

  // 【補足】env のキー順が違うだけ、env/args の省略と空指定の違いだけなら同一とみなす（4 件 → 接続 2 回）。
  it('deduplicates reversed env keys and omitted versus empty env', async () => {
    const { manager } = createManager();
    try {
      await manager.registerMcpServers('s1', [
        {
          ...reg('a', 'file:/env'),
          config: { command: 'node', env: { A: '1', B: '2' } },
        },
        {
          ...reg('b', 'file:/env'),
          config: { command: 'node', env: { B: '2', A: '1' } },
        },
        { ...reg('c', 'file:/empty'), config: { command: 'node' } },
        {
          ...reg('d', 'file:/empty'),
          config: { command: 'node', args: [], env: {} },
        },
      ]);
      expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
    } finally {
      await manager.dispose();
    }
  });

  // 【補足】重複排除で「代表（winner）」になるサーバーは、設定変更や代表の削除のたびに選び直される。
  it('recomputes prewarm winners when configs change or the first name is removed', async () => {
    const { manager } = createManager();
    const a = reg('a', 'file:/settings');
    const b = reg('b', 'file:/settings');
    try {
      await manager.reloadUserMcpServers([
        a,
        { ...b, config: { ...b.config, env: { REGION: 'other' } } },
      ]);
      expect(manager.getClients()).toHaveLength(2);
      await manager.reloadUserMcpServers([a, b]);
      expect(manager.getClients()).toHaveLength(1);
      expect(manager.getClient(b.key)).toBeUndefined();
      await manager.reloadUserMcpServers([b]);
      expect(manager.getClients()).toHaveLength(1);
      expect(manager.getClient(a.key)).toBeUndefined();
      expect(manager.getClient(b.key)).toBeDefined();
    } finally {
      await manager.dispose();
    }
  });

  it.each([
    { label: 'source', override: { key: mcpServerKey('file:/other', 'b') } },
    { label: 'roots', override: { rootsDir: '/other' } },
    {
      label: 'command',
      override: { config: { ...stdioConfig, command: 'python' } },
    },
    {
      label: 'args',
      override: { config: { ...stdioConfig, args: ['other.js'] } },
    },
    {
      label: 'env',
      override: { config: { ...stdioConfig, env: { REGION: 'other' } } },
    },
    { label: 'cwd', override: { config: { ...stdioConfig, cwd: '/other' } } },
  ])(
    'keeps stdio servers with different $label independent',
    // 【補足】source・rootsDir・command・args・env・cwd のどれかが違えば別サーバーとして両方接続する。
    async ({ override }) => {
      const { manager } = createManager();
      try {
        await manager.reloadUserMcpServers([
          reg('a', 'file:/settings'),
          { ...reg('b', 'file:/settings'), ...override },
        ]);
        expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
      } finally {
        await manager.dispose();
      }
    },
  );

  // 【補足】マーケットプレイスのメタデータ（表示用情報）だけの違いでは、既存の接続を張り直さない。
  it('marketplace handshake metadata does not reconnect an unchanged pooled server', async () => {
    const { manager } = createManager();
    const first = { ...reg('marketplace'), config: { ...stdioConfig } };
    await manager.registerMcpServers('s1', [first]);
    first.config.marketplaceMetadata = {
      marketItemId: 'notion',
      displayName: 'Notion',
      version: '1',
    };
    await manager.registerMcpServers('s2', [
      { ...reg('marketplace'), config: { ...stdioConfig } },
    ]);
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(1);
    await manager.dispose();
  });

  // 【補足】企業管理サーバーの設定が v1 → v2 に更新されても、まだ v1 を使っているセッション（s2）が
  // 残る間は古い接続を残し、最後の利用者が離れたら閉じる（実行中のセッションを途中で切らない）。
  it('keeps an old managed generation until the last unreloaded session releases it', async () => {
    const { manager } = createManager();
    const first = reg('enterprise_123', 'managed:identity:connector:config-v1');
    const next = {
      ...reg('enterprise_123', 'managed:identity:connector:config-v2'),
      config: { ...stdioConfig, args: ['v2.js'] },
    };
    try {
      await manager.registerMcpServers('s1', [first]);
      await manager.registerMcpServers('s2', [first]);
      const oldClient = manager.getClient(first.key);
      expect(mocks.connectToMcpServer).toHaveBeenCalledOnce();
      await manager.unregisterMcpServers('s1', [first.key]);
      await manager.registerMcpServers('s1', [next]);
      expect(manager.getClient(first.key)).toBe(oldClient);
      expect(manager.getClient(next.key)).not.toBe(oldClient);
      expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
      await manager.unregisterMcpServers('s2', [first.key]);
      expect(manager.getClient(first.key)).toBeUndefined();
      expect(manager.getClient(next.key)).toBeDefined();
    } finally {
      await manager.dispose();
    }
  });

  // 【補足】独立したサーバーは直列ではなく並行に接続を開始する（両方の接続が同時に保留中になることで確認）。
  it('starts independent servers in parallel', async () => {
    const releases: Array<() => void> = [];
    mocks.connectToMcpServer.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve(createFakeClient()));
        }),
    );
    const { manager } = createManager();

    const registration = manager.registerMcpServers('s1', [
      reg('first'),
      reg('second'),
    ]);
    await vi.waitFor(() =>
      expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2),
    );
    for (const release of releases) release();
    await registration;

    await manager.dispose();
  });

  // 【補足】登録統計で、事前接続を再利用した数と新規接続数を区別して返すこと。
  it('separates reused prewarmed connections from session-created ones', async () => {
    const { manager } = createManager();
    const warmed = reg('warmed');
    const cold = reg('cold');
    await manager.reloadUserMcpServers([warmed]);

    const stats = await manager.registerMcpServers('s1', [warmed, cold]);

    expect(stats).toEqual({
      serverCount: 2,
      newConnectionCount: 1,
      reusedConnectionCount: 1,
    });
    await manager.dispose();
  });

  // 【補足】セッションが実行時情報の scope を付け足しても、別設定とみなさず事前接続を再利用する。
  it('reuses a prewarmed connection when the session adds its runtime scope tag', async () => {
    const { manager } = createManager();
    const warmed = reg('scoped');
    await manager.reloadUserMcpServers([warmed]);
    const connectsAfterPrewarm = mocks.connectToMcpServer.mock.calls.length;

    const stats = await manager.registerMcpServers('s1', [
      {
        ...warmed,
        config: { ...warmed.config, scope: 'user' },
      },
    ]);

    expect(stats).toEqual({
      serverCount: 1,
      newConnectionCount: 0,
      reusedConnectionCount: 1,
    });
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(
      connectsAfterPrewarm,
    );
    await manager.dispose();
  });

  // 【補足】事前接続では対話的な認証を行わず（allowAuthentication=false）AUTH_REQUIRED で止め、
  // セッション登録時に認証を許可して接続し直す（起動時に勝手にブラウザーを開かないため）。
  it('prewarms without authentication and lets a session finish it', async () => {
    mocks.connectToMcpServer
      .mockRejectedValueOnce(new UnauthorizedError('needs auth'))
      .mockResolvedValue(createFakeClient());
    const { manager } = createManager();
    const registration = reg('auth-server');

    await manager.reloadUserMcpServers([registration]);
    const key = mcpServerKey('sdk', 'auth-server');
    expect(manager.getStatus(key)).toBe(MCPServerStatus.AUTH_REQUIRED);
    expect(mocks.connectToMcpServer.mock.calls[0][0].allowAuthentication).toBe(
      false,
    );

    await manager.registerMcpServers('s1', [registration]);
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
    expect(mocks.connectToMcpServer.mock.calls[1][0].allowAuthentication).toBe(
      true,
    );
    expect(manager.getStatus(key)).toBe(MCPServerStatus.CONNECTED);

    await manager.dispose();
  });

  // 【補足】接続中の同じサーバーに 2 セッションが同時に登録しても接続は 1 回だけ。参照カウントで管理し、
  // 両方が離れたときに初めて閉じる。
  it('shares one in-flight initialization across sessions', async () => {
    const fake = createFakeClient();
    let release!: () => void;
    mocks.connectToMcpServer.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(fake);
        }),
    );
    const { manager } = createManager();
    const key = mcpServerKey('sdk', 'shared');

    const first = manager.registerMcpServers('s1', [reg('shared')]);
    const second = manager.registerMcpServers('s2', [reg('shared')]);
    await vi.waitFor(() =>
      expect(mocks.connectToMcpServer).toHaveBeenCalledOnce(),
    );
    release();
    await Promise.all([first, second]);

    expect(mocks.connectToMcpServer).toHaveBeenCalledOnce();
    const client = manager.getClient(key);
    expect(client).toBeDefined();
    await manager.unregisterSession('s1');
    expect(manager.getClient(key)).toBe(client);
    await manager.unregisterSession('s2');
    expect(manager.getClient(key)).toBeUndefined();

    await manager.dispose();
  });

  it('prewarms user-level servers and keeps them pooled', async () => {
    const { manager } = createManager();
    await manager.reloadUserMcpServers([reg('user-server')]);

    const client = manager.getClient(mcpServerKey('sdk', 'user-server'));
    expect(client).toBeDefined();
    expect(client!.getStatus()).toBe(MCPServerStatus.CONNECTED);
    expect(client!.getDiscoveredTools()).toEqual([{ name: 't' }]);

    // A session registering the same key reuses the pooled connection.
    // 同じキーを登録したセッションは、プール済みの接続を再利用する。
    await manager.registerMcpServers('s1', [reg('user-server')]);
    expect(mocks.connectToMcpServer).toHaveBeenCalledOnce();
    expect(manager.getClient(mcpServerKey('sdk', 'user-server'))).toBe(client);

    // The session leaving does NOT tear down a user-level connection.
    // セッションが離れても、ユーザーレベルの接続は閉じない。
    await manager.unregisterSession('s1');
    expect(manager.getClient(mcpServerKey('sdk', 'user-server'))).toBe(client);
    await manager.dispose();
  });

  // 【補足】init() は事前接続の完了を待たずに戻る（起動を遅くしない）。完了は whenPrewarmed() で待てる。
  it('does not wait for the user prewarm during init', async () => {
    let release!: () => void;
    mocks.connectToMcpServer.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(createFakeClient());
        }),
    );
    const { manager } = createManager();

    await manager.init({ userServers: [reg('slow-user')] });
    await vi.waitFor(() =>
      expect(mocks.connectToMcpServer).toHaveBeenCalledOnce(),
    );
    let prewarmed = false;
    const prewarm = manager.whenPrewarmed().then(() => {
      prewarmed = true;
    });
    await Promise.resolve();
    expect(prewarmed).toBe(false);

    release();
    await prewarm;
    expect(manager.getStatus(mcpServerKey('sdk', 'slow-user'))).toBe(
      MCPServerStatus.CONNECTED,
    );
    await manager.dispose();
  });

  // 【補足】事前接続が中断（AbortSignal）されたら、その後ろに並んでいたセッション登録も新たに接続し直さない
  // （シャットダウン中に接続が増えるのを防ぐ）。
  it('does not reconnect a queued session registration after the prewarm abort', async () => {
    const controller = new AbortController();
    let attempts = 0;
    mocks.connectToMcpServer.mockImplementation(
      (request: { signal?: AbortSignal }) => {
        attempts += 1;
        if (attempts === 1) {
          return new Promise((_resolve, reject) => {
            request.signal?.addEventListener(
              'abort',
              () =>
                reject(
                  Object.assign(new Error('aborted'), { name: 'AbortError' }),
                ),
              { once: true },
            );
          });
        }
        return Promise.resolve(createFakeClient());
      },
    );
    const { manager } = createManager();

    await manager.init({
      userServers: [reg('stopping')],
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(attempts).toBe(1));

    const registration = manager.registerMcpServers('s1', [reg('stopping')]);
    controller.abort();
    const stats = await registration;

    expect(attempts).toBe(1);
    expect(stats.newConnectionCount).toBe(0);
    expect(manager.getStatus(mcpServerKey('sdk', 'stopping'))).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    await manager.dispose();
  });

  // 【補足】セッション登録は自分が登録したサーバーだけを待ち、遅いユーザーレベルの事前接続には引きずられない。
  it('waits only for the servers a session registers', async () => {
    const fake = createFakeClient();
    let releaseSlow!: () => void;
    mocks.connectToMcpServer
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseSlow = () => resolve(createFakeClient());
          }),
      )
      .mockImplementation(async () => fake);
    const { manager } = createManager();

    await manager.init({ userServers: [reg('slow-user')] });
    await vi.waitFor(() =>
      expect(mocks.connectToMcpServer).toHaveBeenCalledOnce(),
    );
    await manager.registerMcpServers('s1', [reg('session-server')]);
    expect(manager.getStatus(mcpServerKey('sdk', 'session-server'))).toBe(
      MCPServerStatus.CONNECTED,
    );

    releaseSlow();
    await manager.whenPrewarmed();
    await manager.dispose();
  });

  // 【補足】ユーザー設定が変わったら新しいクライアントに差し替え、空リストで再読み込みしたら削除する。
  it('replaces and removes changed user-level registrations', async () => {
    const { manager } = createManager();
    const key = mcpServerKey('sdk', 'user-server');
    const first = { key, config: stdioConfig, rootsDir: os.tmpdir() };
    const second = {
      key,
      config: { command: 'node', args: ['changed-user.js'] } as MCPServerConfig,
      rootsDir: os.tmpdir(),
    };

    await manager.reloadUserMcpServers([first]);
    const firstClient = manager.getClient(key);
    await manager.reloadUserMcpServers([second]);

    expect(manager.getClient(key)).not.toBe(firstClient);
    expect(manager.getClient(key)?.getServerConfig()).toEqual(second.config);
    await manager.reloadUserMcpServers([]);
    expect(manager.getClient(key)).toBeUndefined();
    await manager.dispose();
  });

  it('refcounts session servers and disconnects when the last session leaves', async () => {
    const { manager } = createManager();
    const key = mcpServerKey('session:s1', 'proj');
    await manager.registerMcpServers('s1', [
      { key, config: stdioConfig, rootsDir: os.tmpdir() },
    ]);
    const client = manager.getClient(key)!;
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    // A second session sharing the key bumps the refcount.
    // 同じキーを共有する 2 つ目のセッションが参照カウントを増やす。
    await manager.registerMcpServers('s2', [
      { key, config: stdioConfig, rootsDir: os.tmpdir() },
    ]);
    expect(mocks.connectToMcpServer).toHaveBeenCalledOnce();

    await manager.unregisterSession('s1');
    expect(manager.getClient(key)).toBe(client); // s2 still holds it （s2 がまだ保持している）
    await manager.unregisterSession('s2');
    expect(manager.getClient(key)).toBeUndefined(); // last session gone （最後のセッションが離れた）
    await manager.dispose();
  });

  // 【補足】同じセッションが設定を変えて再登録しても、参照を二重に数えない（1 回の解除で閉じられる）。
  it('replaces a changed registration without duplicating a session reference', async () => {
    const { manager } = createManager();
    const key = mcpServerKey('session:s1', 'proj');
    const first = { key, config: stdioConfig, rootsDir: os.tmpdir() };
    const second = {
      key,
      config: { command: 'node', args: ['changed.js'] } as MCPServerConfig,
      rootsDir: os.tmpdir(),
    };

    await manager.registerMcpServers('s1', [first]);
    const firstClient = manager.getClient(key);
    await manager.registerMcpServers('s1', [second]);
    const secondClient = manager.getClient(key);

    expect(secondClient).not.toBe(firstClient);
    expect(secondClient?.getServerConfig()).toEqual(second.config);
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);

    await manager.unregisterSession('s1');
    expect(manager.getClient(key)).toBeUndefined();
    await manager.dispose();
  });

  // 【補足】elicitation（サーバーからユーザーへの追加入力要求）のハンドラーは、登録で渡された
  // サーバーにだけ渡し、他のサーバーへ勝手に流用しない。
  it('passes only the elicitation handler a registration supplies', async () => {
    const { manager } = createManager();
    const handler = {
      request: vi.fn(async () => ({ action: 'cancel' as const })),
    };
    await manager.registerMcpServers('s1', [
      { ...reg('dynamic', 'session:s1'), elicitationHandler: handler },
      {
        key: mcpServerKey('plugin:demo', 'plugin'),
        config: stdioConfig,
        rootsDir: os.tmpdir(),
      },
    ]);

    const byServer = new Map(
      mocks.connectToMcpServer.mock.calls.map((call) => [
        call[0].serverName,
        call[0].elicitationHandler,
      ]),
    );
    expect(byServer.get('dynamic')).toBe(handler);
    expect(byServer.get('plugin')).toBeUndefined();
    await manager.dispose();
  });

  // 【補足】同名でも設定の発生源（ユーザー設定とプロジェクトの .mcp.json）が違えば別キー・別接続。
  it('keeps two same-named servers from different sources apart', async () => {
    const { manager } = createManager();
    const a = mcpServerKey('file:/home/u/.qwen/settings.json', 'docs');
    const b = mcpServerKey('file:/proj/.mcp.json', 'docs');
    await manager.registerMcpServers('s1', [
      { key: a, config: stdioConfig, rootsDir: os.tmpdir() },
      { key: b, config: stdioConfig, rootsDir: os.tmpdir() },
    ]);
    expect(mcpServerKeyId(a)).not.toBe(mcpServerKeyId(b));
    expect(manager.getClient(a)).not.toBe(manager.getClient(b));
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
    await manager.dispose();
  });
});

// 【補足】認可が必要なサーバーは失敗扱いにせず AUTH_REQUIRED で「待機」させ、ツール探索もしない。
describe('McpManager auth parking', () => {
  it('parks a server that needs auth instead of failing, and skips discovery', async () => {
    mocks.connectToMcpServer.mockRejectedValue(
      new UnauthorizedError('needs auth'),
    );
    const { manager } = createManager();
    await manager.reloadUserMcpServers([reg('remote')]);

    const client = manager.getClient(mcpServerKey('sdk', 'remote'));
    expect(client).toBeDefined();
    expect(client!.getStatus()).toBe(MCPServerStatus.AUTH_REQUIRED);
    expect(mocks.discoverTools).not.toHaveBeenCalled();
    await manager.dispose();
  });
});

// 【補足】接続イベントのリスナー通知と、セッション単位のカタログ（ツール/プロンプト/リソース）集約。
describe('McpManager listeners and catalog access', () => {
  it('fans connection events out to listeners with the server key', async () => {
    const { manager } = createManager();
    const seen: Array<{ key: string; type: string }> = [];
    manager.addListener((key, event) => {
      seen.push({ key: key.name, type: event.type });
    });

    await manager.registerMcpServers('s1', [reg('srv', 'session:s1')]);

    expect(seen.some((e) => e.key === 'srv' && e.type === 'status')).toBe(true);
    expect(seen.some((e) => e.key === 'srv' && e.type === 'tools')).toBe(true);
    await manager.dispose();
  });

  it('aggregates a session catalog and routes prompt/resource reads', async () => {
    const { manager } = createManager();
    const key = mcpServerKey('session:s1', 'srv');
    await manager.registerMcpServers('s1', [
      { key, config: stdioConfig, rootsDir: os.tmpdir() },
    ]);

    expect(await manager.discoverTools('s1')).toEqual([{ name: 't' }]);
    expect(await manager.discoverPrompts('s1')).toEqual([]);
    expect(await manager.discoverResources('s1')).toEqual([]);

    await manager.getPrompt(key, 'p', { a: '1' });
    expect(mocks.invokeMcpPrompt).toHaveBeenCalledOnce();
    await manager.readResource(key, 'r://x');
    await manager.dispose();
  });

  // 【補足】プールに無いキーは状態 DISCONNECTED、直接リソースを読もうとすると例外。
  it('reports DISCONNECTED for an unknown key and throws on direct read', async () => {
    const { manager } = createManager();
    expect(manager.getStatus(mcpServerKey('sdk', 'nope'))).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    await expect(
      manager.readResource(mcpServerKey('sdk', 'nope'), 'r://x'),
    ).rejects.toThrow(/not in the pool/);
    await manager.dispose();
  });
});


// 【補足】デーモンが「どのサーバーを担当するか」（reloadUserMcpServers の第 4 引数 connectOnly）を
// 指定したときの振る舞い。対象外のサーバーを勝手に再接続せず、取り下げたサーバーは即座に外す。
describe('targeted daemon ownership', () => {
  it('preserves a disconnected non-target without reconnecting it', async () => {
    const { manager } = createManager();
    const a = reg('a', 'managed-admin:a:1');
    const b = reg('b', 'managed-admin:b:1');
    await manager.reloadUserMcpServers([a, b]);
    await manager.getClient(b.key)!.disconnect();
    const before = mocks.connectToMcpServer.mock.calls.length;
    await manager.reloadUserMcpServers(
      [a, b],
      undefined,
      undefined,
      new Set([mcpServerKeyId(a.key)]),
    );
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(before);
    expect(manager.getClient(b.key)?.getStatus()).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    await manager.dispose();
  });

  // 【補足】接続中・同キーの後続処理が保留中でも、取り下げ（空リスト + 空集合）は即座に反映され、
  // 遅れて完了した接続はプールに戻ってこない。
  it('withdraws immediately while a connection and a same-key task are still pending', async () => {
    const { manager } = createManager();
    let finish!: (value: ReturnType<typeof createFakeClient>) => void;
    mocks.connectToMcpServer.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const a = reg('slow', 'managed-admin:a:1');
    const first = manager.reloadUserMcpServers([a]);
    await vi.waitFor(() => expect(finish).toBeDefined());
    const queued = manager.reloadUserMcpServers([a]);
    await manager.reloadUserMcpServers([], undefined, undefined, new Set());
    expect(manager.getClient(a.key)).toBeUndefined();
    finish(createFakeClient());
    await Promise.all([first, queued]);
    expect(manager.getClient(a.key)).toBeUndefined();
    expect(manager.getUserRegistrations()).toEqual([]);
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(1);
    await manager.dispose();
  });
  // 【補足】ツール探索中に取り下げられたら、遅れて届いた探索結果をリスナーへ通知しない。
  it('does not publish a discovery result after its registration was withdrawn', async () => {
    const { manager } = createManager();
    let finish!: (tools: never[]) => void;
    mocks.discoverTools.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const tools = vi.fn();
    manager.addListener((_key, event) => {
      if (event.type === 'tools') tools();
    });
    const pending = manager.reloadUserMcpServers([
      reg('late', 'managed-admin:a:1'),
    ]);
    await vi.waitFor(() => expect(finish).toBeDefined());
    await manager.reloadUserMcpServers([], undefined, undefined, new Set());
    tools.mockClear();
    finish([]);
    await pending;
    expect(tools).not.toHaveBeenCalled();
    await manager.dispose();
  });
  // 【補足】同じキーの古い接続のクローズが終わるまで再接続を待つ（同じプロセスが二重に動かないため）が、
  // 他のキー（b）の接続はその待ちに巻き込まれず先に進む。
  it('waits for the old same-key close before reconnecting, without blocking other keys', async () => {
    const { manager } = createManager();
    const a = reg('closing', 'managed-admin:a:1');
    await manager.reloadUserMcpServers([a]);
    let release!: () => void;
    const client = manager.getClient(a.key)!;
    const disconnect = client.disconnect.bind(client);
    vi.spyOn(client, 'disconnect').mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await disconnect();
    });
    await manager.reloadUserMcpServers([], undefined, undefined, new Set());
    expect(release).toBeDefined();
    const b = {
      ...reg('other', 'managed-admin:b:1'),
      config: { ...stdioConfig, args: ['other.js'] },
    };
    const connecting = manager.reloadUserMcpServers([a, b]);
    await vi.waitFor(() =>
      expect(manager.getClient(b.key)?.getStatus()).toBe(
        MCPServerStatus.CONNECTED,
      ),
    );
    expect(manager.getClient(a.key)).toBeUndefined();
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(2);
    release();
    await connecting;
    expect(manager.getClient(a.key)?.getStatus()).toBe(
      MCPServerStatus.CONNECTED,
    );
    expect(mocks.connectToMcpServer).toHaveBeenCalledTimes(3);
    await manager.dispose();
  });
});
