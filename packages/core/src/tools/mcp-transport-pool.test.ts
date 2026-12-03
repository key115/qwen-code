/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as ClientLib from '@modelcontextprotocol/client';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import * as GenAiLib from '@google/genai';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { MCPServerConfig, type Config } from '../config/config.js';
import type { PoolEntry, PooledConnection } from './mcp-pool-entry.js';
import { connectionIdOf, type McpTransportKind } from './mcp-pool-key.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { MCPServerStatus, updateMCPServerStatus } from './mcp-client.js';
import { WorkspaceMcpBudget } from './mcp-workspace-budget.js';
import { listDescendantPids, sigtermPids } from './pid-descendants.js';
import {
  McpTransportPool,
  type McpTransportPoolOptions,
} from './mcp-transport-pool.js';
import { SessionMcpView } from './session-mcp-view.js';
import { ToolRegistry } from './tool-registry.js';

// 【補足】このファイルの役割: mcp-transport-pool.ts の McpTransportPool（デーモンモードで、同じワークスペースの
// 複数セッションが MCP サーバーへの接続・子プロセスを共有するためのプール）の単体テスト。
// 主な検証対象:
//   - acquire/release による参照カウントと drain タイマー（参照 0 になってから猶予後に閉じる）
//   - 同一設定（フィンガープリント）なら 1 接続を共有し、設定や資格情報が違えば別接続になること
//   - セッションごとのツールメタデータ（includeTools/excludeTools/trust）が他セッションに漏れないこと
//   - 接続が黙って切れた（silent drop）エントリを 'failed' にして除去し、自己修復すること
//   - 進行中の spawn と releaseSession が競合（race）したときに参照や予算スロットがリークしないこと
//   - restartByName / getSnapshot / drainAll / WorkspaceMcpBudget との連携
// コメント中の W120・R22 などはレビューでの指摘番号で、「修正前（Pre-fix）にどんなバグがあったか」を
// 説明している。テストはそのバグが再発しないことを守る回帰テスト（regression test）になっている。
// 実際の MCP サーバーは起動せず、SDK（@modelcontextprotocol/client）をモックして接続を模倣する。

// 【補足】MCP SDK の Client クラスだけを vi.fn() に差し替え（他の export は本物のまま）、
// stdio トランスポートと @google/genai は自動モック化する。各テストで mockMcpSuccess() が具体的な挙動を設定する。

vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@google/genai');

// F2 (#4175 follow-up — W134): mocked so per-test overrides can make
// `listDescendantPids` throw or return partial signaling. Defaults to
// empty descendants so existing tests behave unchanged.
// F2（#4175 のフォローアップ W134）: テストごとに listDescendantPids を例外にしたり、
// 一部のプロセスにしかシグナルを送れなかった状態を再現したりできるようにモック化している。
// デフォルトは「子孫プロセスなし」なので、既存のテストの挙動は変わらない。
vi.mock('./pid-descendants.js', () => ({
  listDescendantPids: vi.fn().mockResolvedValue([]),
  sigtermPids: vi.fn().mockReturnValue(0),
}));

// F2 (#4175 follow-up — W134): mocked so tests can assert debugLogger.warn
// got the silent-drop sweep observability payload (the production logger is
// session-gated, a no-op without an AsyncLocalStorage session). Singleton
// stub: the factory runs once and `() => stub` returns the same object on
// every `createDebugLogger(...)` call, so the module-load call in
// `mcp-pool-entry.ts` and the test's later retrieval share the same vi.fn
// instances. A per-call object would break that link.
// F2（#4175 のフォローアップ W134）: silent drop（トランスポートが黙って切れたこと）検出後の
// プロセス掃除（sweep）で debugLogger.warn に観測用の情報が渡ることを検証するためのモック。
// 本番のロガーはセッションに紐づいており、AsyncLocalStorage のセッションが無いと何も出力しない。
// スタブはシングルトン: ファクトリは 1 回だけ実行され、`() => stub` は createDebugLogger(...) を
// 何度呼んでも同じオブジェクトを返す。そのため mcp-pool-entry.ts がモジュール読み込み時に取得した
// ロガーと、テストが後から取り出すロガーが同じ vi.fn インスタンスを共有できる。
// 呼び出しごとに別オブジェクトを返すと、このつながりが切れてしまう。
vi.mock('../utils/debugLogger.js', () => {
  const stub = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return { createDebugLogger: () => stub };
});

// 【補足】プールが参照する最小限の Config。as Config は TypeScript の型アサーション（Java のキャストに近いが
// 実行時チェックは無い）で、必要なメソッドだけを持つ偽オブジェクトを Config として扱っている。
const cliConfig = { getMcpToolIdleTimeoutMs: () => 300000 } as Config;

function mkPoolOptions(
  overrides: Partial<McpTransportPoolOptions> = {},
): McpTransportPoolOptions {
  return {
    workspaceContext: {} as WorkspaceContext,
    debugMode: false,
    drainDelayMs: 1_000, // tight default for fast tests （テストを速くするため短めにしたデフォルト値）
    ...overrides,
  };
}
const mkPool = (overrides: Partial<McpTransportPoolOptions> = {}) =>
  new McpTransportPool(cliConfig, mkPoolOptions(overrides));
const pooled = (...kinds: McpTransportKind[]) =>
  new Set<McpTransportKind>(kinds);

/** Session registries; `spies` holds their six vi.fn methods. */
// セッション側のレジストリ一式を作る。`spies` には 6 つの vi.fn メソッドが入る。
// 【補足】プールは各セッションの ToolRegistry / PromptRegistry / ResourceRegistry に登録・削除を行う。
// 本物の代わりに登録/削除メソッドだけを持つ偽オブジェクトを作り、呼ばれ方を検証できるようにしている。
function mkSessionRegistries() {
  const spies = {
    registerTool: vi.fn(),
    removeMcpToolsByServer: vi.fn(),
    registerPrompt: vi.fn(),
    removePromptsByServer: vi.fn(),
    registerResource: vi.fn(),
    removeResourcesByServer: vi.fn(),
  };
  const { registerTool, removeMcpToolsByServer } = spies;
  const { registerPrompt, removePromptsByServer } = spies;
  const { registerResource, removeResourcesByServer } = spies;
  return {
    spies,
    tools: { registerTool, removeMcpToolsByServer } as unknown as ToolRegistry,
    prompts: {
      registerPrompt,
      removePromptsByServer,
    } as unknown as PromptRegistry,
    resources: {
      registerResource,
      removeResourcesByServer,
    } as unknown as ResourceRegistry,
  };
}
type Registries = ReturnType<typeof mkSessionRegistries>;
const clearSpies = (r: Registries) => {
  for (const spy of Object.values(r.spies)) spy.mockClear();
};

/**
 * Set up the MCP SDK mocks to simulate a successfully-connecting
 * stdio server with the given tool, prompt and resource names.
 * Returns the SDK client mock so tests can introspect connect calls.
 *
 * 日本語
 * MCP SDK のモックを設定し、指定したツール名・プロンプト名・リソース名を持つ stdio サーバーへ
 * 正常に接続できる状態をシミュレートする。
 * 戻り値は SDK クライアントのモックで、テストから connect の呼び出し回数などを確認できる。
 * 【補足】@modelcontextprotocol/client の Client と StdioClientTransport、@google/genai の mcpToTool を
 * 差し替えるので、実際の子プロセスは起動しない。
 */
function mockMcpSuccess(
  opts: {
    toolNames?: string[];
    promptNames?: string[];
    resourceNames?: string[];
  } = {},
) {
  const tools = opts.toolNames ?? ['t1'];
  const prompts = opts.promptNames ?? [];
  const resources = opts.resourceNames ?? [];
  const mockedClient = {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    registerCapabilities: vi.fn(),
    setRequestHandler: vi.fn(),
    getServerCapabilities: vi
      .fn()
      .mockReturnValue(prompts.length > 0 ? { prompts: {} } : {}),
    // Method-aware so `prompts/list` and `resources/list` each get a
    // correctly-shaped payload (discoverAndReturn issues both).
    // メソッド名を見て応答を変えることで、`prompts/list` と `resources/list` のそれぞれに
    // 正しい形のレスポンスを返す（discoverAndReturn は両方を呼ぶため）。
    request: vi.fn().mockImplementation((req: { method?: string }) => {
      if (req?.method === 'resources/list') {
        return Promise.resolve({
          resources: resources.map((uri) => ({ uri, name: uri })),
        });
      }
      return Promise.resolve({
        prompts: prompts.map((name) => ({ name, description: 'p' })),
      });
    }),
    listTools: vi.fn().mockResolvedValue({ tools: [] }),
    getInstructions: vi.fn(),
  };
  vi.mocked(ClientLib.Client).mockReturnValue(
    mockedClient as unknown as ClientLib.Client,
  );
  vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
    // Provide `close` so McpClient.disconnect()'s `await this.transport.close()`
    // doesn't throw, allowing the test to assert on the SDK Client's close.
    // `close` を用意しておくことで、McpClient.disconnect() 内の `await this.transport.close()` が
    // 例外にならず、テスト側で SDK Client の close 呼び出しを検証できるようにする。
    {
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as SdkClientStdioLib.StdioClientTransport,
  );
  vi.mocked(GenAiLib.mcpToTool).mockReturnValue({
    tool: () =>
      Promise.resolve({
        functionDeclarations: tools.map((name) => ({
          name,
          parametersJsonSchema: { type: 'object' },
        })),
      }),
  } as unknown as GenAiLib.CallableTool);
  return mockedClient;
}
type McpMock = ReturnType<typeof mockMcpSuccess>;

/** Not async, so the caller keeps `pool.acquire`'s own microtask timing. */
// async にしていないのは、呼び出し側が `pool.acquire` 自身のマイクロタスクのタイミングを
// そのまま扱えるようにするため。
// 【補足】async 関数で包むと await 1 回分タイミングがずれ、競合（race）を再現するテストが崩れる。
const acquire = (
  pool: McpTransportPool,
  name: string,
  cfg: MCPServerConfig,
  sessionId: string,
  r: Registries = mkSessionRegistries(),
) => pool.acquire(name, cfg, sessionId, r.tools, r.prompts, r.resources);

/**
 * mockMcpSuccess, a pool, and session 's1' acquiring `node` as `name`.
 * `beforePool` runs after mockMcpSuccess installs the SDK mocks, so it can
 * override them.
 *
 * 日本語
 * mockMcpSuccess を設定し、プールを作り、セッション 's1' が `node` コマンドのサーバーを
 * `name` として acquire するところまでを一括で行うヘルパー。
 * `beforePool` は mockMcpSuccess が SDK モックを入れた後に実行されるので、そのモックを上書きできる。
 */
async function acquireOne(
  opts: {
    mcp?: Parameters<typeof mockMcpSuccess>[0];
    pool?: Partial<McpTransportPoolOptions>;
    name?: string;
    beforePool?: (mocked: McpMock) => void;
  } = {},
) {
  const mocked = mockMcpSuccess(opts.mcp);
  opts.beforePool?.(mocked);
  const pool = mkPool(opts.pool);
  const cfg = new MCPServerConfig('node');
  const r = mkSessionRegistries();
  const conn = await acquire(pool, opts.name ?? 'srv', cfg, 's1', r);
  return { mocked, pool, cfg, r, conn };
}

const argCfg = (arg: string) => new MCPServerConfig('node', [arg]);
const httpCfg = (url: string, authorization: string) =>
  new MCPServerConfig(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    url,
    { Authorization: authorization },
  );
/** `node` config carrying per-session tool metadata. （セッションごとのツールメタデータ（includeTools・trust など）を持つ `node` 用の設定を作る。） */
const metaCfg = (
  includeTools: string[],
  trusted: boolean,
  extra: Partial<MCPServerConfig> = {},
) =>
  ({
    command: 'node',
    includeTools,
    trust: trusted,
    alwaysLoadTools: trusted,
    ...extra,
  }) as MCPServerConfig;
const toolMeta = (serverToolName: string, trusted: boolean) => ({
  serverToolName,
  trust: trusted,
  alwaysLoad: trusted,
});
// 【補足】上限 clientBudget・'enforce' モード（超過時は拒否）の予算オブジェクトを作る。
const enforceBudget = (clientBudget: number) =>
  new WorkspaceMcpBudget({ clientBudget, mode: 'enforce' });

// 【補足】プールの private フィールド entries（ConnectionId → PoolEntry の Map）を
// unknown 経由のキャストで覗き見るテスト用ヘルパー。TypeScript の private はコンパイル時の制約に過ぎないため可能。
const entriesOf = (pool: McpTransportPool) =>
  (pool as unknown as { entries: Map<string, PoolEntry> }).entries;
const entryOf = (pool: McpTransportPool, cfg: MCPServerConfig) =>
  entriesOf(pool).get(connectionIdOf('srv', cfg))!;
/**
 * Silent transport drop on 'srv': flip the entry's client and the global
 * status map to DISCONNECTED, which fires PoolEntry's statusChangeListener
 * (McpClient.onerror does the same in production).
 *
 * 日本語
 * 'srv' のトランスポートが黙って切れた（silent drop）状態を再現する: エントリのクライアントと
 * グローバルなステータス表の両方を DISCONNECTED にし、PoolEntry の statusChangeListener を発火させる
 * （本番では McpClient.onerror が同じことを行う）。
 */
function silentDrop(entry: PoolEntry) {
  (entry as unknown as { client: { status: unknown } }).client.status =
    MCPServerStatus.DISCONNECTED;
  updateMCPServerStatus('srv', MCPServerStatus.DISCONNECTED);
}
/** Invoke the SDK client's `onerror`, assigned by McpClient.connect(). （McpClient.connect() が SDK クライアントに設定した `onerror` を直接呼び出す。） */
const sdkOnError = (mocked: McpMock, error: Error) =>
  (mocked as { onerror?: (e: Error) => void }).onerror?.(error);
/** Records the connection's 'failed' event. （接続の 'failed' イベントを記録する。） */
function captureFailed(conn: PooledConnection) {
  const seen: { event?: { lastError?: string } } = {};
  conn.on('event', (e) => {
    if (e.kind === 'failed') seen.event = e;
  });
  return seen;
}
// 【補足】外から resolve できる Promise を作るヘルパー（Java の CompletableFuture を手動で complete するイメージ）。
// connect などを任意のタイミングまで保留させ、競合状態を再現するのに使う。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// 【補足】vi.useFakeTimers() で setTimeout 等を偽のタイマーにし、vi.advanceTimersByTimeAsync などで
// drain タイマーの経過を即座に再現できるようにする（実時間を待たずにテストできる）。
describe('McpTransportPool', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】MCP App（UI 付きツール）呼び出しで MCP サーバーが「Session not found」（-32001）を返したときの修復テスト。
  // 1. bootstrap セッションが 'srv' を発見し、プールに 1 つ目のエントリを作る。
  // 2. target セッションは引数が異なる（= フィンガープリントが違う）設定で 'srv' を発見し、2 つ目のエントリになる。
  // 3. target のツール呼び出しが失敗すると、target 自身の接続だけを再接続（connect 2 回目）して修復し、
  //    失敗した呼び出しは再実行（replay）しない（received が呼ばれない）。
  // 4. bootstrap 側の接続・ツール・リソースは一切影響を受けない。
  // 修復後の 2 回目の呼び出しは成功する。
  it('repairs only the calling App session pooled fingerprint without replay', async () => {
    vi.useRealTimers();
    function serverClient() {
      const client = mockMcpSuccess({
        toolNames: ['app-only'],
        resourceNames: ['ui://srv/app'],
      });
      client.listTools.mockResolvedValue({
        tools: [
          {
            name: 'app-only',
            inputSchema: { type: 'object' },
            _meta: { ui: { visibility: ['app'] } },
          },
        ],
      });
      const callTool = vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Session not found'), { code: -32001 }),
        );
      Object.assign(client, { callTool });
      return { client, callTool };
    }
    const bootstrapClient = serverClient();
    const prompts = new PromptRegistry();
    const resources = new ResourceRegistry();
    const bootstrapConfig = {
      isTrustedFolder: () => true,
      getMcpServers: () => ({ srv: { command: 'node' } }),
      getMcpServerCommand: () => undefined,
      getTargetDir: () => process.cwd(),
      getResourceRegistry: () => resources,
      getPromptRegistry: () => prompts,
      getWorkspaceContext: () => ({}),
      getDebugMode: () => false,
      getSessionId: () => 'bootstrap',
      isMcpServerDisabled: () => false,
      getMcpToolIdleTimeoutMs: () => 0,
      getDisabledTools: () => new Set<string>(),
      getMcpTransportPool: () => pool,
      getToolRegistry: () => bootstrapRegistry,
    } as unknown as Config;
    const pool = new McpTransportPool(
      bootstrapConfig,
      mkPoolOptions({ drainDelayMs: 0 }),
    );
    const bootstrapRegistry = new ToolRegistry(bootstrapConfig);
    const targetResources = new ResourceRegistry();
    let targetRegistry: ToolRegistry | undefined;
    try {
      const bootstrapManager = bootstrapRegistry.getMcpClientManager();
      await bootstrapManager.discoverAllMcpTools(bootstrapConfig);
      await bootstrapManager.discoverAllMcpTools(bootstrapConfig);
      expect(bootstrapClient.client.connect).toHaveBeenCalledOnce();
      expect(bootstrapRegistry.getMcpAppTool('srv', 'app-only')).toBeDefined();
      const targetClient = serverClient();
      const targetConfig = {
        ...bootstrapConfig,
        getSessionId: () => 'target',
        getToolInvocationGuard: () => vi.fn(),
        getMcpServers: () => ({
          srv: { command: 'node', args: ['different-fingerprint'] },
        }),
        getPromptRegistry: () => new PromptRegistry(),
        getResourceRegistry: () => targetResources,
        getToolRegistry: () => targetRegistry!,
      } as unknown as Config;
      targetRegistry = new ToolRegistry(targetConfig);
      await targetRegistry
        .getMcpClientManager()
        .discoverAllMcpTools(targetConfig);
      expect(pool.getSnapshot().byName['srv'].entryCount).toBe(2);
      const tool = targetRegistry.getMcpAppTool('srv', 'app-only');
      expect(tool).toBeDefined();
      const received = vi.fn();
      await expect(
        tool!
          .buildForApp({}, received, targetConfig)
          .execute(new AbortController().signal),
      ).rejects.toThrow('MCP App tool call failed.');
      expect(targetClient.callTool).toHaveBeenCalledOnce();
      expect(received).not.toHaveBeenCalled();
      expect(targetClient.client.connect).toHaveBeenCalledTimes(2);
      expect(bootstrapClient.client.connect).toHaveBeenCalledOnce();
      expect(bootstrapClient.client.close).not.toHaveBeenCalled();
      expect(bootstrapRegistry.getMcpAppTool('srv', 'app-only')).toBeDefined();
      expect(resources.getAllResources()).toHaveLength(1);
      expect(targetResources.getAllResources()).toHaveLength(1);
      const repaired = targetRegistry.getMcpAppTool('srv', 'app-only');
      expect(repaired).toBeDefined();
      targetClient.callTool.mockResolvedValue({
        content: [{ type: 'text', text: 'repaired' }],
      });
      await repaired!
        .buildForApp({}, received, targetConfig)
        .execute(new AbortController().signal);
      expect(targetClient.callTool).toHaveBeenCalledTimes(2);
      expect(received).toHaveBeenCalledOnce();
    } finally {
      await targetRegistry?.getMcpClientManager().stop();
      await bootstrapRegistry.getMcpClientManager().stop();
      await pool.drainAll({ timeoutMs: 1000 });
    }
  });

  // 【補足】接続の取得（acquire）〜解放（release）の基本ライフサイクルと、セッションごとのメタデータ分離を検証する。
  describe('acquire / release lifecycle', () => {
    it('3 sessions acquiring same key share 1 entry (1 connect call)', async () => {
      const { mocked, pool, cfg, conn } = await acquireOne({
        mcp: { toolNames: ['greet'] },
      });
      const c2 = await acquire(pool, 'srv', cfg, 's2');
      const c3 = await acquire(pool, 'srv', cfg, 's3');

      expect(mocked.connect).toHaveBeenCalledTimes(1);
      expect(conn.id).toBe(c2.id);
      expect(c2.id).toBe(c3.id);
      // All three sessions appear in the pool snapshot for the entry.
      // 3 つのセッションすべてが、このエントリの参照としてプールのスナップショットに現れる。
      const snap = pool.getSnapshot();
      expect(snap.byName['srv'].entryCount).toBe(1);
      expect(snap.byName['srv'].entrySummary[0].refs).toBe(3);
    });

    it('refreshes one session metadata in place without mutating the shared snapshot', async () => {
      const mocked = mockMcpSuccess({
        toolNames: ['alpha', 'beta'],
        promptNames: ['alpha', 'beta'],
        resourceNames: ['file:///metadata'],
      });
      const pool = mkPool();
      const r = mkSessionRegistries();
      const cfg = metaCfg(['alpha'], false);
      const connection = await acquire(pool, 'srv', cfg, 's1', r);
      const s = r.spies;
      expect(s.registerTool).toHaveBeenCalledOnce();
      expect(s.registerTool.mock.calls[0][0]).toMatchObject(
        toolMeta('alpha', false),
      );
      expect(connection.toolsSnapshot).toHaveLength(2);
      expect(connection.toolsSnapshot.every((tool) => !tool.alwaysLoad)).toBe(
        true,
      );
      expect(s.registerPrompt).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'alpha' }),
      );
      expect(s.registerResource).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'file:///metadata' }),
      );

      clearSpies(r);
      connection.updateConfig(metaCfg(['beta'], true));

      expect(mocked.connect).toHaveBeenCalledOnce();
      expect(s.removeMcpToolsByServer).toHaveBeenCalledOnce();
      expect(s.registerTool).toHaveBeenCalledOnce();
      expect(s.registerTool.mock.calls[0][0]).toMatchObject(
        toolMeta('beta', true),
      );
      expect(s.removePromptsByServer).toHaveBeenCalledOnce();
      expect(s.registerPrompt).toHaveBeenCalledOnce();
      expect(s.registerPrompt).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'beta' }),
      );
      expect(s.removeResourcesByServer).toHaveBeenCalledOnce();
      expect(s.registerResource).toHaveBeenCalledOnce();
      expect(connection.toolsSnapshot.every((tool) => !tool.alwaysLoad)).toBe(
        true,
      );

      clearSpies(r);
      connection.updateConfig(
        metaCfg(['beta(args)', 'beta'], true, { excludeTools: [] }),
      );
      for (const spy of Object.values(s)) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('projects different metadata for sessions sharing one transport', async () => {
      const mocked = mockMcpSuccess({ toolNames: ['alpha', 'beta'] });
      const pool = mkPool();
      const r1 = mkSessionRegistries();
      const r2 = mkSessionRegistries();
      const [cfg1, cfg2] = [metaCfg(['alpha'], false), metaCfg(['beta'], true)];
      const first = await acquire(pool, 'srv', cfg1, 's1', r1);
      const second = await acquire(pool, 'srv', cfg2, 's2', r2);

      expect(mocked.connect).toHaveBeenCalledOnce();
      expect(first.id).toBe(second.id);
      expect(r1.spies.registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('alpha', false)),
      );
      expect(r2.spies.registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('beta', true)),
      );
      expect(first.toolsSnapshot).toBe(second.toolsSnapshot);
      expect(first.toolsSnapshot.every((tool) => !tool.alwaysLoad)).toBe(true);
    });

    it('refreshes only the targeted session on a shared transport', async () => {
      mockMcpSuccess({ toolNames: ['alpha', 'beta'] });
      const pool = mkPool();
      const r1 = mkSessionRegistries();
      const r2 = mkSessionRegistries();
      const cfg = metaCfg(['alpha'], false);
      const first = await acquire(pool, 'srv', cfg, 's1', r1);
      await acquire(pool, 'srv', metaCfg(['beta'], false), 's2', r2);
      clearSpies(r1);
      clearSpies(r2);

      first.updateConfig(metaCfg(['beta'], true));

      // Session 1 reprojects with its new metadata.
      // セッション 1 は新しいメタデータで再投影（reproject）される。
      expect(r1.spies.registerTool).toHaveBeenCalledOnce();
      expect(r1.spies.registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('beta', true)),
      );

      // Session 2 must see zero registry traffic: a refresh for one
      // subscriber must not broadcast to siblings (tool loss + trust bleed).
      // セッション 2 のレジストリには一切変更が起きてはならない: あるサブスクライバー向けの更新を
      // 他のセッションへ一斉配信すると、ツールが消えたり trust 設定が漏れたりするため。
      for (const spy of Object.values(r2.spies)) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('rejects updateConfig on terminated entries and detached sessions', async () => {
      const { pool, cfg, conn } = await acquireOne();
      const entry = entryOf(pool, cfg);

      // Detached-session guard: no subscriber is attached under this id.
      // 切り離し済みセッションのガード: この ID で接続しているサブスクライバーはいない。
      expect(() => entry.updateSessionConfig('never-attached', cfg)).toThrow(
        /detached session/,
      );

      // Terminated-entry guard: a silent transport drop flips the active
      // entry to 'failed' (W120), after which refreshes must fail closed.
      // 終了済みエントリのガード: トランスポートの silent drop でアクティブなエントリが 'failed' になると
      // （W120）、その後の更新は安全側に倒して失敗（fail closed）しなければならない。
      silentDrop(entry);
      expect(entry.currentState).toBe('failed');
      expect(() => conn.updateConfig(cfg)).toThrow(/in state failed/);
    });

    it('refreshes unpooled metadata while keeping transport identity stable', async () => {
      const mocked = mockMcpSuccess({ toolNames: ['alpha', 'beta'] });
      const pool = mkPool({ pooledTransports: pooled() });
      const cfg = metaCfg(['alpha'], false);
      const r = mkSessionRegistries();
      const connection = await acquire(pool, 'srv', cfg, 's1', r);

      expect(connection.id).toBe('srv::unpooled-0');
      expect(connection.transportId).toBe(connectionIdOf('srv', cfg));
      const capturedTransportId = connection.transportId;
      const { registerTool, removeMcpToolsByServer } = r.spies;
      expect(registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('alpha', false)),
      );

      clearSpies(r);
      connection.updateConfig(metaCfg(['beta'], true));

      expect(mocked.connect).toHaveBeenCalledOnce();
      expect(removeMcpToolsByServer).toHaveBeenCalledOnce();
      expect(registerTool).toHaveBeenCalledOnce();
      expect(registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('beta', true)),
      );

      (cfg as { command?: string }).command = 'different-command';
      expect(connection.transportId).toBe(capturedTransportId);

      connection.release();
      expect(() =>
        connection.updateConfig({ command: 'node' } as MCPServerConfig),
      ).toThrow(/released MCP connection/);
    });

    it('resources discovered via the pool reach the session resource registry', async () => {
      const { r } = await acquireOne({
        mcp: { toolNames: ['t1'], resourceNames: ['file:///doc.txt'] },
      });

      // discoverAndReturn → markActive → attach replay → applyResources
      // registers the snapshot into THIS session's resource registry,
      // tagged with the originating serverName.
      // discoverAndReturn → markActive → attach 時のリプレイ → applyResources の流れで、
      // スナップショットが「このセッション」のリソースレジストリに、元のサーバー名付きで登録される。
      expect(r.resources.registerResource).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'file:///doc.txt', serverName: 'srv' }),
      );
    });

    it('different env between two sessions creates 2 distinct entries (credential isolation)', async () => {
      const mocked = mockMcpSuccess();
      // Default pooledTransports excludes http (V21 C8 opt-in); enable
      // it so the credential-isolation invariant can be tested in pool
      // mode (otherwise both sessions take the unpooled bypass path,
      // which is trivially isolated by construction).
      // デフォルトの pooledTransports には http が含まれない（V21 C8 でオプトイン方式）。
      // プールモードで資格情報の分離（credential isolation）という不変条件を検証するため、ここで有効にする
      // （有効にしないと両セッションとも非プール経路を通り、構造上当然に分離されてしまい検証にならない）。
      const pool = mkPool({
        pooledTransports: pooled('stdio', 'websocket', 'http'),
      });
      const cfgA = httpCfg('https://api.x', 'tokenA');
      const cfgB = httpCfg('https://api.x', 'tokenB');
      const cA = await acquire(pool, 'srv', cfgA, 's1');
      const cB = await acquire(pool, 'srv', cfgB, 's2');
      expect(cA.id).not.toBe(cB.id);
      expect(mocked.connect).toHaveBeenCalledTimes(2);
      expect(pool.getSnapshot().byName['srv'].entryCount).toBe(2);
    });

    it('release brings refs to 0 → starts drain timer; new acquire within drain cancels', async () => {
      const { pool, cfg } = await acquireOne();
      pool.release(`srv::${'a'.repeat(16)}` as never, 'unknown'); // unknown id no-op （存在しない ID の解放は何もしない）
      pool.releaseSession('s1');
      // Drain timer started; reacquire within 1s cancels.
      // drain タイマーが開始された。1 秒以内に再 acquire すればキャンセルされる。
      await vi.advanceTimersByTimeAsync(500);
      const c2 = await acquire(pool, 'srv', cfg, 's2');
      expect(c2).toBeDefined();
      expect(pool.getSnapshot().byName['srv'].entrySummary[0].refs).toBe(1);
    });

    it('release brings refs to 0 + drain timer expires → entry closed', async () => {
      const { pool } = await acquireOne({ pool: { drainDelayMs: 100 } });
      pool.releaseSession('s1');
      await vi.advanceTimersByTimeAsync(150);
      // Entry removed via onClosed callback.
      // onClosed コールバック経由でエントリが削除されている。
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
    });

    it('tracks unpooled entries so releaseSession closes them immediately', async () => {
      const { mocked, pool } = await acquireOne({
        pool: { pooledTransports: pooled() },
      });
      expect(pool.getSnapshot().byName['srv'].entryCount).toBe(1);

      pool.releaseSession('s1');
      expect(pool.getSnapshot().total).toBe(0);
      await Promise.resolve();
      await Promise.resolve();
      expect(mocked.close).toHaveBeenCalledTimes(1);
    });

    it('applies session-level includeTools/excludeTools to unpooled tools (W81/W87)', async () => {
      mockMcpSuccess({ toolNames: ['allowed', 'denied'] });
      const pool = mkPool({ pooledTransports: pooled() });
      // MCPServerConfig positional: 9=trust, 11=includeTools, 12=excludeTools
      // MCPServerConfig のコンストラクタ引数の位置: 9=trust, 11=includeTools, 12=excludeTools
      const cfg = new MCPServerConfig(
        'node',
        undefined, // args
        undefined, // env
        undefined, // cwd
        undefined, // url
        undefined, // httpUrl （HTTP の接続先 URL）
        undefined, // headers （HTTP ヘッダー）
        undefined, // tcp
        undefined, // timeout （タイムアウト）
        true, // trust
        undefined, // description （サーバーの説明）
        undefined, // includeTools （許可するツール一覧）
        ['denied'], // excludeTools （excludeTools（除外するツール））
      );
      const r = mkSessionRegistries();
      await acquire(pool, 'srv', cfg, 's1', r);
      const { registerTool } = r.spies;
      // Pre-fix (legacy `discover()` + `attach(skipReplay: true)`) registered
      // BOTH tools, ignoring the session-level excludeTools and dropping
      // trust. The W81 fix routes through `discoverAndReturn` →
      // `markActive(snap)` → `attach` (no skipReplay), so `view.applyTools`
      // filters `denied` out and propagates cfg.trust to the registered tool.
      // 修正前（旧来の `discover()` + `attach(skipReplay: true)`）は、セッション単位の excludeTools を無視して
      // 両方のツールを登録し、trust も失っていた。W81 の修正で `discoverAndReturn` → `markActive(snap)` →
      // `attach`（skipReplay なし）を通すようになり、`view.applyTools` が `denied` を除外し、
      // cfg.trust を登録ツールに伝えるようになった。
      const registeredNames = registerTool.mock.calls.map(
        (args) => (args[0] as { name: string }).name,
      );
      expect(registeredNames).toEqual(['mcp__srv__allowed']);
      expect(registerTool).toHaveBeenCalledTimes(1);
      const registeredTool = registerTool.mock.calls[0]?.[0] as {
        trust?: boolean;
      };
      expect(registeredTool?.trust).toBe(true);
    });

    it('cancels in-flight unpooled acquire when releaseSession races the connect/discover window (W77)', async () => {
      // Hold the unpooled connect() inside the runWithTimeout window so
      // releaseSession fires before the entry turns active. Without the W77
      // fix the early sessionToEntries index is empty, releaseSession is a
      // no-op, and the post-await flow registers tools/prompts into a
      // session that has already been closed.
      // 非プール接続の connect() を runWithTimeout の待ち時間内に止めておき、エントリが active になる前に
      // releaseSession を発火させる。W77 の修正が無いと、早期に作るはずの sessionToEntries 索引が空のため
      // releaseSession が何もせず、await 後の処理がすでに閉じたセッションにツールやプロンプトを登録してしまう。
      const connectGate = deferred();
      const mocked = mockMcpSuccess();
      mocked.connect.mockImplementation(() => connectGate.promise);
      const pool = mkPool({ pooledTransports: pooled() });
      const r = mkSessionRegistries();
      const cfg = new MCPServerConfig('node');
      const acquirePromise = acquire(pool, 'srv', cfg, 's1', r);

      // Yield so `createUnpooledConnection` enters the await on connect.
      // 制御を一度譲り、`createUnpooledConnection` が connect の await に入るのを待つ。
      await Promise.resolve();
      await Promise.resolve();

      // Race: tear down the session while connect is still pending.
      // Pre-fix this returned silently (sessionToEntries empty). Post-fix
      // the early `indexAttach` lets releaseSession find the entry and fire
      // forceShutdown('manual'), which flips state to 'closed' synchronously.
      // 競合: connect がまだ保留中のうちにセッションを破棄する。
      // 修正前はここで何もせずに戻っていた（sessionToEntries が空のため）。修正後は早期の `indexAttach` により
      // releaseSession がエントリを見つけて forceShutdown('manual') を呼び、状態が同期的に 'closed' になる。
      pool.releaseSession('s1');

      // Now let the connect resolve so the post-await flow runs.
      // ここで connect を完了させ、await 後の処理を走らせる。
      connectGate.resolve();

      await expect(acquirePromise).rejects.toThrow(
        /draining or unpooled.*was cancelled/,
      );

      // Entry is gone from both the forward and reverse indices.
      // エントリは順方向・逆方向の両方の索引から消えている。
      expect(pool.getSnapshot().total).toBe(0);
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
      // The legacy unpooled discover() registers tools into the session
      // registry inside the await window, before cancellation is detectable,
      // so the W77 fix rolls them back via `view.teardown()` →
      // `removeMcpToolsByServer`; otherwise they would remain in the closed
      // session's registry.
      // 旧来の非プール discover() は、キャンセルを検出できる前の await 中にセッションのレジストリへ
      // ツールを登録してしまう。そこで W77 の修正では `view.teardown()` → `removeMcpToolsByServer` で
      // それらを巻き戻す。巻き戻さないと閉じたセッションのレジストリにツールが残ったままになる。
      expect(r.spies.removeMcpToolsByServer).toHaveBeenCalledWith('srv');
    });
  });

  // 【補足】接続処理が進行中（in-flight）の acquire と、エントリの異常終了（silent drop 等）が絡む競合を検証する。
  // いずれも「死んだ接続に新セッションがつながる」「参照や予算スロットがリークする」といった実際のバグの回帰テスト。
  describe('pooled in-flight acquire (W90)', () => {
    it('transitions zombie entry to failed when transport silently drops, evicting from pool (W120)', async () => {
      // Pre-W120: McpClient.onerror / a silent transport drop writes
      // DISCONNECTED to the global serverStatuses; statusChangeListener
      // mirrored it into localStatus but state stayed 'active', so the pool
      // fast-path attached new sessions to the zombie entry, replayed stale
      // tools, and every tool call failed on the dead transport. Post-W120
      // the listener sets state='failed' synchronously when localStatus
      // flips to DISCONNECTED on an active entry (gated by
      // !restartInProgress so intentional restart-mid-disconnect doesn't
      // trip it), and emits 'failed'.
      // W120 以前: McpClient.onerror やトランスポートの silent drop がグローバルな serverStatuses に
      // DISCONNECTED を書き込むと、statusChangeListener はそれを localStatus に反映するだけで state は 'active' のままだった。
      // そのためプールの高速経路（fast-path）が新しいセッションをこの「ゾンビ」エントリにつなぎ、古いツールを
      // リプレイし、死んだトランスポート上でツール呼び出しがすべて失敗していた。
      // W120 以降は、active なエントリの localStatus が DISCONNECTED に変わった時点でリスナーが同期的に
      // state='failed' にし（意図的な再起動中の切断で誤発火しないよう !restartInProgress で制限）、'failed' を通知する。
      const { pool, cfg, conn } = await acquireOne();
      const failed = captureFailed(conn);
      const entry = entryOf(pool, cfg);
      silentDrop(entry);

      expect(failed.event).toBeDefined();

      // W127: pre-W122 the entry stayed in `pool.entries` (the listener
      // didn't call `onClosed`) and the fast-path `attach()` rejected with
      // "Cannot attach to PoolEntry in state failed". W122 evicts it
      // synchronously via `onClosed`, and W125 adds a defense-in-depth
      // isTerminated() pre-check + try/catch fall-through, so a fresh
      // acquire for the same (name, cfg) misses the fast-path entirely and
      // spawns a new entry: the pool self-heals.
      // W127: W122 以前はエントリが `pool.entries` に残り（リスナーが `onClosed` を呼ばなかった）、
      // 高速経路の `attach()` が "Cannot attach to PoolEntry in state failed" で失敗していた。
      // W122 で `onClosed` により同期的に除去（evict）するようにし、さらに W125 で多重防御として
      // isTerminated() の事前チェックと try/catch による素通りを追加した。そのため同じ (name, cfg) の新たな acquire は
      // 高速経路を通らず新しいエントリを生成する。つまりプールが自己修復する。
      const conn2 = await acquire(pool, 'srv', cfg, 's2');
      // entryIndex 1 confirms a NEW entry, not the zombie (entryIndex 0).
      // entryIndex が 1 であることは、ゾンビ（entryIndex 0）ではなく新しいエントリであることを示す。
      expect(conn2.entryIndex).toBe(1);
      // pool.entries holds the fresh entry under the same id; the failed
      // one was evicted via the W122 onClosed call.
      // pool.entries には同じ ID で新しいエントリが入っており、失敗したエントリは W122 の onClosed 呼び出しで除去済み。
      expect(entryOf(pool, cfg)).not.toBe(entry);
    });

    it('catches silent transport drop during drain window (W131)', async () => {
      // Pre-W131 the W120 gate only fired on state 'active'. During the 30s
      // drain window (refs=0, state 'draining') a silent drop did NOT flip
      // state to 'failed'; a new acquire in that window hit the fast-path,
      // attach() accepted 'draining' (flipping to 'active') and replayed the
      // stale snapshot: the same zombie attach, shifted into drain. Post-W131
      // the gate covers 'active' || 'draining' and cancels the drain timer
      // in the same step.
      // W131 以前は、W120 のゲートが state 'active' のときにしか働かなかった。30 秒の drain 期間中
      // （refs=0、state 'draining'）に silent drop が起きても 'failed' にならず、その期間に来た acquire が
      // 高速経路に入り、attach() が 'draining' を受け入れて（'active' に戻して）古いスナップショットをリプレイしていた。
      // つまり同じゾンビ接続問題が drain 期間にずれて起きていた。
      // W131 以降はゲートが 'active' || 'draining' を対象にし、同じ処理の中で drain タイマーもキャンセルする。
      const { pool, cfg } = await acquireOne({ pool: { drainDelayMs: 1_000 } });
      // Detach: refs=0 → state='draining', drain timer running.
      // 切り離し: refs=0 → state='draining'、drain タイマーが動いている。
      pool.releaseSession('s1');

      const entry = entryOf(pool, cfg);
      // Re-acquire briefly just to get a PooledConnection handle for the
      // event subscription, then immediately release (back to 'draining').
      // イベント購読用の PooledConnection ハンドルを得るためだけに一瞬 acquire し、すぐ release する
      // （state は 'draining' に戻る）。
      const failed = captureFailed(await acquire(pool, 'srv', cfg, 's-listen'));
      pool.releaseSession('s-listen');
      silentDrop(entry);

      expect(failed.event).toBeDefined();
      // W131 invariant: 'draining' → 'failed' (not left in 'draining' or
      // transitioned to 'closed').
      // W131 の不変条件: 'draining' → 'failed' に遷移する（'draining' のまま残ったり 'closed' になったりしない）。
      expect(entry.currentState).toBe('failed');

      // The listener also cancels the drain timer: advancing past the drain
      // window must leave the entry 'failed', not moved to 'closed' by a
      // stale forceShutdown('drain_timer'), which would silently happen if
      // `cancelDrainTimer()` in the wasDraining branch regressed, since
      // `forceShutdown` no-ops idempotently on `state === 'failed'`.
      // リスナーは drain タイマーもキャンセルする: drain 期間を過ぎるまで時間を進めても、エントリは 'failed' のまま。
      // 古い forceShutdown('drain_timer') によって 'closed' に変わってはいけない。wasDraining 分岐内の
      // `cancelDrainTimer()` が壊れるとこれが気付かれずに起きる（`forceShutdown` は `state === 'failed'` だと
      // 冪等に何もしないため、例外にもならない）。
      await vi.advanceTimersByTimeAsync(1_500);
      expect(entry.currentState).toBe('failed');
    });

    it('W125 else-if path: stale terminal entry evicted with budget released (R22 W125-followup A)', async () => {
      // Race: `forceShutdown` has run its sync part (state='closed' +
      // listener detach + emit + subscriber detach) but its async tail
      // (`await sweepAndDisconnect` → `updateGlobalStatus` → `onClosed`) is
      // pending, so pool.entries still holds the terminal entry and a
      // concurrent `pool.acquire` for the same id hits W125's else-if path.
      // Pre-R22 its bare `entries.delete(id)` leaked the budget slot for
      // good: the entry's own onClosed (firing once the sweep finished) saw
      // `entries.get(id) === undefined` and skipped the release. Post-R22
      // eviction routes through `evictEntry`, which releases the slot
      // inline, and `onClosed`'s identity check makes its later eviction a
      // safe no-op.
      // 競合: `forceShutdown` の同期部分（state='closed' + リスナー解除 + イベント通知 + サブスクライバー切り離し）は
      // 実行済みだが、非同期の後半（`await sweepAndDisconnect` → `updateGlobalStatus` → `onClosed`）はまだ保留中。
      // そのため pool.entries には終了状態のエントリが残っており、同じ ID への並行 `pool.acquire` は
      // W125 の else-if 経路に入る。
      // R22 以前は、そこでの単純な `entries.delete(id)` によって予算スロットが永久にリーク（漏れ）していた:
      // sweep 完了後に呼ばれるエントリ自身の onClosed が `entries.get(id) === undefined` を見て解放を飛ばしたため。
      // R22 以降は `evictEntry` を通して除去し、その場でスロットを解放する。後から来る `onClosed` の除去は
      // 同一性チェック（identity check）により安全に何もしない。
      const budget = enforceBudget(1);
      const { pool, cfg } = await acquireOne({ pool: { budget } });
      expect(budget.getReservedSlots()).toEqual(['srv']);
      const targetId = connectionIdOf('srv', cfg);
      const entries = entriesOf(pool);
      const oldEntry = entries.get(targetId)!;
      // Fire-and-forget: the sync part runs now, while
      // `await sweepAndDisconnect` and `onClosed` stay queued as microtasks.
      // 完了を待たずに実行（fire-and-forget）: 同期部分は今すぐ走り、`await sweepAndDisconnect` と `onClosed` は
      // マイクロタスクとして待ち行列に残る。
      void oldEntry.forceShutdown('manual');
      expect(oldEntry.currentState).toBe('closed');
      // Critical precondition: pool.entries STILL has the terminal entry
      // (onClosed hasn't run). Without this the else-if path is unreachable.
      // 重要な前提条件: pool.entries にまだ終了状態のエントリが残っている（onClosed が未実行）。
      // これが無いと else-if 経路には到達できない。
      expect(entries.get(targetId)).toBe(oldEntry);

      // Concurrent acquire for the same fingerprint: existing &&
      // existing.isTerminated() → evictEntry → spawn → fresh entry.
      // 同じフィンガープリントへの並行 acquire: existing && existing.isTerminated() → evictEntry → spawn → 新エントリ。
      const conn2 = await acquire(pool, 'srv', cfg, 's2');
      // Fresh entry: different object, different entryIndex.
      // 新しいエントリ: 別のオブジェクトで、entryIndex も異なる。
      const newEntry = entries.get(targetId)!;
      expect(newEntry).not.toBe(oldEntry);
      expect(conn2.entryIndex).toBe(1);
      // Released by evictEntry, re-reserved by the spawn: net 1 slot, not
      // the 0 (leak) of pre-R22 nor the 2 of a double-reserve regression.
      // evictEntry で解放され、spawn で再予約される: 結果は 1 スロット。
      // R22 以前の 0（リーク）でも、二重予約の退行（regression）による 2 でもない。
      expect(budget.getReservedSlots()).toEqual(['srv']);

      // Drain the pending forceShutdown microtasks: the OLD entry's onClosed
      // hits `evictEntry`'s identity check (current === newEntry, not
      // oldEntry) and no-ops. The new entry must survive intact.
      // 保留中の forceShutdown のマイクロタスクを消化する: 古いエントリの onClosed は `evictEntry` の同一性チェック
      // （current === newEntry であって oldEntry ではない）に引っかかり何もしない。新しいエントリは無傷で残るべき。
      await vi.runAllTimersAsync();
      expect(entries.get(targetId)).toBe(newEntry);
      expect(budget.getReservedSlots()).toEqual(['srv']);
    });

    it('PoolEntry.attach rejects on terminal-state entry (W90 contract — direct probe; W125 made the pool fast-path self-heal so we exercise the guard at the entry level)', async () => {
      // The W90 guard catches a `forceShutdown` landing on the spawned entry
      // between `spawnEntry.entries.set` and our post-await `attach`. That
      // production window is essentially zero microtasks (markActive →
      // return → inFlight resolution are all sync), so we test the GUARD
      // directly rather than reconstructing the race. Pre-W125 the contract
      // also surfaced through the pool fast-path ("Cannot attach to
      // PoolEntry in state closed" out of `pool.acquire`); W125 wraps that
      // call in try/catch + falls through to spawn, so a session-level
      // acquire NEVER sees it (see the W120 test above). `PoolEntry.attach`
      // still throws on `closed`/`failed`, which the W90 post-await guard's
      // `entry.isTerminated()` branch relies on, so probe it directly.
      // W90 のガードは、`spawnEntry.entries.set` から await 後の `attach` までの間に、生成したエントリへ
      // `forceShutdown` が割り込むケースを捕まえる。本番でのこの隙間は実質 0 マイクロタスク
      // （markActive → return → inFlight の解決はすべて同期）なので、競合を再現するのではなく
      // ガードそのものを直接テストする。
      // W125 以前は、この契約がプールの高速経路からも表に出ていた（`pool.acquire` から
      // "Cannot attach to PoolEntry in state closed"）。W125 でその呼び出しを try/catch で包み spawn へ素通りさせたため、
      // セッション単位の acquire はこのエラーを決して見ない（上の W120 のテストを参照）。
      // それでも `PoolEntry.attach` は `closed`/`failed` で例外を投げ、W90 の await 後ガードの
      // `entry.isTerminated()` 分岐はそれに依存しているので、直接確認する。
      const { pool, cfg } = await acquireOne();
      const entry = entryOf(pool, cfg);
      // forceShutdown sets state='closed' synchronously before any await:
      // the same precondition the W90 post-await guard depends on.
      // forceShutdown はどの await よりも前に同期的に state='closed' にする。
      // W90 の await 後ガードが依存しているのと同じ前提条件。
      void entry.forceShutdown('manual');
      expect(entry.isTerminated()).toBe(true);
      const view = new SessionMcpView(
        mkSessionRegistries().tools,
        mkSessionRegistries().prompts,
        mkSessionRegistries().resources,
        's2',
        'srv',
        cfg,
      );
      expect(() => entry.attach('s2', view)).toThrow(
        /Cannot attach to PoolEntry/,
      );
    });

    it("re-indexes after attach so concurrent releaseSession during await doesn't leak the ref (W111)", async () => {
      // Pre-W111: releaseSession during the in-flight `await` on the POOLED
      // path called `sessionToEntries.delete(sid)`. The state went to
      // 'draining' (not terminal) so the `isTerminated()` guard didn't
      // fire, attach succeeded and added the ref, BUT
      // `sessionToEntries[sid]` stayed empty, so later releaseSession calls
      // returned early and the ref leaked for the entry's lifetime.
      // Post-fix: re-index AFTER attach succeeds, so a SECOND
      // releaseSession(sid) finds the id again and drains the entry.
      // W111 以前: プール経路の進行中 `await` の間に releaseSession が呼ばれると `sessionToEntries.delete(sid)` が
      // 実行されていた。状態は（終了ではなく）'draining' になるので `isTerminated()` ガードは発火せず、
      // attach が成功して参照（ref）が追加されるのに、`sessionToEntries[sid]` は空のまま。
      // その結果、以後の releaseSession は早期 return し、参照がエントリの寿命が尽きるまでリークしていた。
      // 修正後: attach 成功後に索引を作り直すので、2 回目の releaseSession(sid) で ID が見つかり、エントリを drain できる。
      const connectGate = deferred();
      const mocked = mockMcpSuccess({ toolNames: ['t1'] });
      mocked.connect.mockImplementationOnce(() => connectGate.promise);

      const pool = mkPool({ drainDelayMs: 100 });
      const cfg = new MCPServerConfig('node');
      const acquirePromise = acquire(pool, 'srv', cfg, 's1');
      // Yield so s1 enters await inFlight (after the W90 early index).
      // 制御を一度譲り、s1 が await inFlight に入るのを待つ（W90 の早期索引の後）。
      await Promise.resolve();
      // Release during the await window. Pre-W111 this wiped
      // sessionToEntries['s1'] (pooled + non-terminal: drain timer, not
      // forceShutdown); the attach below then re-activated the entry and
      // added the ref WITHOUT restoring the reverse-index entry.
      // await 中に解放する。W111 以前はこれで sessionToEntries['s1'] が消えていた
      // （プール経路かつ終了状態ではないので forceShutdown ではなく drain タイマー）。
      // その後の attach がエントリを再び active にし、逆方向索引を戻さないまま参照を追加していた。
      pool.releaseSession('s1');
      connectGate.resolve();
      await acquirePromise;

      // Sanity: after release-race-then-attach the entry is active with
      // refs=1 (we re-attached).
      // 健全性チェック: 解放の競合 → attach の後、エントリは active で refs=1（再 attach したため）。
      expect(pool.getSnapshot().byName['srv'].entrySummary[0].refs).toBe(1);

      // THE critical assertion: a SECOND releaseSession('s1') must drop the
      // ref (pre-W111 a no-op with an empty reverse index).
      // 最も重要な検証: 2 回目の releaseSession('s1') で参照が外れること
      // （W111 以前は逆方向索引が空のため何もしなかった）。
      pool.releaseSession('s1');
      expect(pool.getSnapshot().byName['srv'].entrySummary[0].refs).toBe(0);
      // Drain timer fires within the 100ms grace; entry tears down.
      // drain タイマーが 100ms の猶予内に発火し、エントリが破棄される。
      await vi.advanceTimersByTimeAsync(150);
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
    });

    it('rolls back early reverse-index insertion when spawnInFlight rejects', async () => {
      // Pre-W90 the in-flight branch indexed sessionToEntries only AFTER
      // attach succeeded. Post-fix it indexes BEFORE the await so a
      // concurrent releaseSession during the spawn window can find the
      // eventual entry; the failure path must indexDetach in the catch so a
      // stale id doesn't outlive a rejected spawn.
      // W90 以前は、進行中（in-flight）分岐が attach 成功後にしか sessionToEntries に索引を作らなかった。
      // 修正後は await の前に索引を作るので、spawn 中に並行して呼ばれた releaseSession も将来のエントリを見つけられる。
      // その代わり失敗時は catch で indexDetach し、spawn が失敗した後に古い ID が残らないようにする必要がある。
      const mocked = mockMcpSuccess();
      mocked.connect.mockRejectedValueOnce(new Error('boom-connect'));
      const pool = mkPool();
      const cfg = new MCPServerConfig('node');
      const first = acquire(pool, 'srv', cfg, 's1');
      // Yield so 's1' enters spawnInFlight; 's2' joins via in-flight.
      // 制御を譲り、's1' が spawnInFlight に入り、's2' が進行中の spawn に合流するのを待つ。
      await Promise.resolve();
      const second = acquire(pool, 'srv', cfg, 's2');

      await expect(first).rejects.toThrow(/boom-connect/);
      await expect(second).rejects.toThrow(/boom-connect/);

      // Reverse index must be empty for both sessions: releasing either is
      // a no-op (no stale id pointing at the never-spawned entry).
      // 逆方向索引は両セッションとも空であること: どちらを解放しても何も起きない
      // （生成されなかったエントリを指す古い ID が残っていない）。
      pool.releaseSession('s1');
      pool.releaseSession('s2');
      expect(pool.getSnapshot().total).toBe(0);

      // Sanity: a fresh acquire on the same name now succeeds via a
      // brand-new spawn (no leftover state).
      // 健全性チェック: 同じ名前で新たに acquire すると、まったく新しい spawn で成功する（残骸の状態がない）。
      mocked.connect.mockResolvedValueOnce(undefined);
      const c = await acquire(pool, 'srv', cfg, 's3');
      expect(c).toBeDefined();
    });

    // F2 (#4175 follow-up — W133-a / W134 PR B): self-heal observability.
    // W133-a threads the upstream `McpClient.onerror` cause into the
    // silent-drop 'failed' event's `lastError`; W134 surfaces orphan-process
    // pressure to operators via a structured warn log when the silent-drop's
    // `sweepAndDisconnect` throws on pid discovery or partially signals
    // descendants.
    // F2（#4175 のフォローアップ W133-a / W134 PR B）: 自己修復の観測性（observability）。
    // W133-a は上流の `McpClient.onerror` の原因を、silent drop 時の 'failed' イベントの `lastError` に渡す。
    // W134 は、silent drop 時の `sweepAndDisconnect` が pid の列挙で例外を出したり、子孫プロセスの一部にしか
    // シグナルを送れなかったりしたとき、構造化された warn ログで孤児プロセス（orphan process）の増加を運用者に知らせる。

    it('threads upstream onerror cause into failed event lastError (W133-a)', async () => {
      // Pre-fix the silent-drop 'failed' event's `lastError` carried only
      // the synthetic marker 'transport disconnected (silent transport
      // drop)', so operators triaging it had to grep daemon `--debug` logs
      // for the matching `MCP ERROR (...)` line. Post-fix McpClient.onerror
      // stores the error in `lastTransportError` and the W120 silent-drop
      // block reads it via `getLastTransportError()` to append `: <message>`.
      // 修正前は silent drop の 'failed' イベントの `lastError` に固定文字列
      // 'transport disconnected (silent transport drop)' しか入らず、運用者は原因を調べるのに
      // デーモンの `--debug` ログから対応する `MCP ERROR (...)` 行を grep する必要があった。
      // 修正後は McpClient.onerror がエラーを `lastTransportError` に保存し、W120 の silent drop 処理が
      // `getLastTransportError()` で読んで `: <message>` を付け足す。
      const { mocked, conn } = await acquireOne();
      const failed = captureFailed(conn);

      // Production path: the `onerror` arrow McpClient.connect() assigned
      // during acquire sets `this.lastTransportError = error` AND
      // `updateStatus(DISCONNECTED)` synchronously, so the error is in place
      // by the time the W120 listener fires.
      // 本番経路: acquire 中に McpClient.connect() が設定した `onerror` アロー関数が、
      // `this.lastTransportError = error` と `updateStatus(DISCONNECTED)` を同期的に行うので、
      // W120 のリスナーが発火する時点ではエラーがすでに保存されている。
      sdkOnError(mocked, new Error('EPIPE: connection lost'));

      expect(failed.event).toBeDefined();
      expect(failed.event?.lastError).toContain('EPIPE: connection lost');
      // Keep the literal pre-fix marker so operator log-grep tooling that
      // targets `silent transport drop` keeps matching.
      // 修正前の固定文字列も残しておくことで、`silent transport drop` を検索する運用者のログ grep ツールが引き続き一致する。
      expect(failed.event?.lastError).toContain('silent transport drop');
    });

    it('falls back to synthetic-only marker when no upstream onerror was captured (W133-a fallback)', async () => {
      // Guards the narrow race where the W120 listener fires from an
      // external `updateMCPServerStatus(name, DISCONNECTED)` write that did
      // NOT come from McpClient.onerror (e.g. a sibling fingerprint's
      // `client.disconnect()` writing the shared map):
      // `getLastTransportError()` returns undefined and the caller falls
      // back to the synthetic-only string existing W120/W131 tests relied on.
      // 狭い競合ケースを守る: W120 のリスナーが McpClient.onerror 由来ではない外部からの
      // `updateMCPServerStatus(name, DISCONNECTED)` 書き込み（例: 別フィンガープリントの兄弟エントリの
      // `client.disconnect()` が共有ステータス表に書き込む）で発火した場合、`getLastTransportError()` は
      // undefined を返し、既存の W120/W131 テストが前提にしていた固定文字列だけにフォールバックする。
      const { pool, cfg, conn } = await acquireOne();
      const failed = captureFailed(conn);

      // Bypass McpClient.onerror — write directly to the shared map.
      // McpClient.onerror を経由せず、共有ステータス表に直接書き込む。
      silentDrop(entryOf(pool, cfg));

      expect(failed.event).toBeDefined();
      // Synthetic-only string (no `: <message>` suffix).
      // 固定文字列のみ（`: <message>` の付け足しなし）。
      expect(failed.event?.lastError).toBe(
        'transport disconnected (silent transport drop)',
      );
    });

    const OBSERVABILITY = 'silent-drop sweep observability';
    const findObservability = (warn: Mock) =>
      warn.mock.calls.find(
        (c) => typeof c[0] === 'string' && c[0].includes(OBSERVABILITY),
      );
    /**
     * Silent drop via the production onerror flow on an entry whose
     * transport has a pid; resolves to the observability warn message.
     * `configureSweep` sets the pid-descendants mocks.
     *
     * 日本語
     * 本番の onerror の流れで、pid を持つトランスポートのエントリに silent drop を起こし、
     * 観測用の warn メッセージを返すヘルパー。
     * `configureSweep` で pid-descendants モジュールのモックの挙動を設定する。
     */
    const sweepWarn = async (configureSweep: () => void) => {
      // Singleton stub (see the vi.mock above): this is the warn vi.fn that
      // mcp-pool-entry.ts captured at module load. Clear earlier tests' calls.
      // シングルトンのスタブ（上の vi.mock を参照）: これは mcp-pool-entry.ts がモジュール読み込み時に取得した
      // warn の vi.fn。以前のテストの呼び出し記録を消しておく。
      const warn = createDebugLogger('McpPool:Entry').warn as Mock;
      warn.mockClear();
      const { mocked } = await acquireOne({
        beforePool: () => {
          // The default transport mock has no `pid`; a numeric one passes
          // the helper's `t.pid > 0` guard so sweepAndDisconnect actually
          // invokes listDescendantPids.
          // デフォルトのトランスポートモックには `pid` が無い。数値の pid を与えると、ヘルパーの `t.pid > 0` の
          // ガードを通過し、sweepAndDisconnect が実際に listDescendantPids を呼ぶようになる。
          vi.mocked(SdkClientStdioLib.StdioClientTransport).mockReturnValue({
            close: vi.fn().mockResolvedValue(undefined),
            pid: 99999,
          } as unknown as SdkClientStdioLib.StdioClientTransport);
          configureSweep();
        },
      });
      sdkOnError(mocked, new Error('upstream EPIPE'));
      // sweepAndDisconnect runs asynchronously off the silent-drop chain;
      // wait for the chain's `.then(...)` (which decides on the warn).
      // sweepAndDisconnect は silent drop の処理チェーンから非同期に走る。
      // チェーンの `.then(...)`（warn を出すか判断する部分）が終わるまで待つ。
      await vi.waitFor(() => {
        expect(findObservability(warn)).toBeDefined();
      });
      return findObservability(warn)![0] as string;
    };

    it('emits structured warn log when silent-drop sweep throws on pid discovery (W134)', async () => {
      // Pre-fix `void this.sweepAndDisconnect('silent_drop')` swallowed the
      // pid-sweep failure entirely: operators detecting orphan-process
      // pressure had no signal beyond tailing `--debug warn+` for the inner
      // sweep log line. Post-fix the silent-drop chain captures the
      // SweepResult and emits a structured outer warn when `pidSweepError`
      // is set. The sweep throws as when pgrep is blocked by a sandbox or a
      // similar enumeration failure.
      // 修正前は `void this.sweepAndDisconnect('silent_drop')` が pid sweep の失敗を完全に握りつぶしていた:
      // 孤児プロセスの増加を検知したい運用者には、内部の sweep ログ行を `--debug warn+` で追うしか手段がなかった。
      // 修正後は silent drop のチェーンが SweepResult を受け取り、`pidSweepError` があれば外側で構造化 warn を出す。
      // ここでは sandbox によって pgrep が使えないなど、列挙に失敗したときのように sweep に例外を投げさせる。
      const message = await sweepWarn(() => {
        vi.mocked(listDescendantPids).mockRejectedValueOnce(
          new Error('pgrep blocked by sandbox'),
        );
      });

      // The payload carries the orphan-process-pressure hint and the
      // underlying pid-sweep error message.
      // ペイロードには孤児プロセス増加のヒントと、元になった pid sweep のエラーメッセージが含まれる。
      expect(message).toContain('orphan-process pressure');
      expect(message).toContain('pgrep blocked by sandbox');
      // F2 (#4175 follow-up — copilot review T2 on #4460): when the pid
      // sweep itself throws, the counts are genuinely unmeasured; an
      // explicit sentinel distinguishes "not measured" from "0 found".
      // F2（#4175 のフォローアップ、#4460 に対する copilot レビュー T2）: pid sweep 自体が例外を出したときは
      // 件数が本当に計測できていない。明示的な番兵値（sentinel）を使い、「計測していない」と「0 件見つかった」を区別する。
      expect(message).toContain('descendantsFound=unknown');
      expect(message).toContain('descendantsSignaled=unknown');
    });

    it('emits structured warn log when silent-drop sweep partially signals descendants (W134 partial-signal)', async () => {
      // Pre-fix a partial signal (sigtermPids killed fewer than
      // listDescendantPids found: child exited mid-loop, EPERM on a child
      // the daemon doesn't own, etc.) had no operator-facing signal
      // (sweepAndDisconnect logged the success-with-partial path at
      // `debug`). Post-fix the silent-drop chain compares
      // descendantsSignaled with descendantsFound and emits the same outer
      // warn even though sweepAndDisconnect itself didn't throw.
      // 修正前は、一部だけシグナルを送れた場合（sigtermPids が listDescendantPids の見つけた数より少なく kill した:
      // ループ中に子プロセスが終了した、デーモンが所有していない子で EPERM になった等）に、運用者向けの通知が無かった
      // （sweepAndDisconnect は部分成功を `debug` レベルでしか記録しなかった）。
      // 修正後は silent drop のチェーンが descendantsSignaled と descendantsFound を比較し、
      // sweepAndDisconnect 自体が例外を出さなくても同じ外側の warn を出す。
      const message = await sweepWarn(() => {
        // Discovered 3 descendants; only signaled 1.
        // 子孫プロセスを 3 つ発見したが、シグナルを送れたのは 1 つだけ。
        vi.mocked(listDescendantPids).mockResolvedValueOnce([1001, 1002, 1003]);
        vi.mocked(sigtermPids).mockReturnValueOnce(1);
      });

      // descendantsFound=3 / descendantsSignaled=1; pidSweepError=none.
      // 発見数 descendantsFound=3 / シグナル送信数 descendantsSignaled=1、pidSweepError はなし。
      expect(message).toContain('descendantsFound=3');
      expect(message).toContain('descendantsSignaled=1');
      expect(message).toContain('pidSweepError=none');
      expect(message).toContain('orphan-process pressure');
    });
  });

  // 【補足】同じキーへの同時 acquire は、進行中の spawn（spawnInFlight）を共有して 1 回だけ接続することを検証する。
  describe('spawnInFlight dedupe', () => {
    it('5 concurrent acquires for same key → 1 spawn', async () => {
      const mocked = mockMcpSuccess();
      const pool = mkPool();
      const cfg = new MCPServerConfig('node');
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) => acquire(pool, 'srv', cfg, `s${i}`)),
      );
      expect(mocked.connect).toHaveBeenCalledTimes(1);
      // All 5 handles share the same id.
      // 5 つのハンドルはすべて同じ ID を共有する。
      const ids = new Set(results.map((c) => c.id));
      expect(ids.size).toBe(1);
    });
  });

  /** One session 's1' holding srvA (`node`) and srvB (`node -v`). （セッション 's1' が srvA（`node`）と srvB（`node -v`）を保持している状態を作る。） */
  const acquireTwoNames = async (pool: McpTransportPool) => {
    const r = mkSessionRegistries();
    await acquire(pool, 'srvA', new MCPServerConfig('node'), 's1', r);
    await acquire(pool, 'srvB', argCfg('-v'), 's1', r);
  };

  // 【補足】セッション → エントリの逆方向索引により、releaseSession 1 回でそのセッションが持つ全接続を解放できること。
  describe('releaseSession reverse index (V21-2)', () => {
    it('drops all entries the session holds in a single call', async () => {
      mockMcpSuccess();
      const pool = mkPool();
      await acquireTwoNames(pool);
      const beforeSnap = pool.getSnapshot();
      expect(beforeSnap.byName['srvA'].entrySummary[0].refs).toBe(1);
      expect(beforeSnap.byName['srvB'].entrySummary[0].refs).toBe(1);

      pool.releaseSession('s1');
      const afterSnap = pool.getSnapshot();
      expect(afterSnap.byName['srvA'].entrySummary[0].refs).toBe(0);
      expect(afterSnap.byName['srvB'].entrySummary[0].refs).toBe(0);
    });
  });

  // 【補足】サーバー名を指定した再起動（/workspace/mcp/<srv>/restart から使われる）の結果と、
  // 再起動後のタイマー再設定・接続中セッションへの新スナップショット配信を検証する。
  describe('restartByName (§13)', () => {
    it('restart returns per-entry results when 1 entry matches', async () => {
      const { pool } = await acquireOne();
      const results = await pool.restartByName('srv');
      expect(results).toHaveLength(1);
      expect(results[0].restarted).toBe(true);
      expect(results[0].entryIndex).toBe(0);
    });

    it('re-arms drain timer when restarting an idle entry (W85/W106)', async () => {
      // Pre-W85/W106: doRestart cancels both drainTimer and maxIdleTimer at
      // the top and never re-armed them on success. Restarting
      // (/workspace/mcp/<srv>/restart) an entry with refs=0 (detached,
      // draining) moved it 'draining' → 'active' with both timers off, so
      // it sat active until the next acquire/restart/drainAll. Post-fix the
      // success path re-arms the drain timer because refs.size === 0.
      // W85/W106 以前: doRestart は冒頭で drainTimer と maxIdleTimer の両方をキャンセルし、成功しても再設定しなかった。
      // そのため refs=0（切り離し済み、draining）のエントリを再起動（/workspace/mcp/<srv>/restart）すると、
      // 'draining' → 'active' になったまま両タイマーが止まり、次の acquire/restart/drainAll まで active のまま居座っていた。
      // 修正後は refs.size === 0 なら成功経路で drain タイマーを再設定する。
      const { pool } = await acquireOne({ pool: { drainDelayMs: 100 } });
      // Detach: drain timer starts (refs=0).
      // 切り離し: drain タイマーが開始される（refs=0）。
      pool.releaseSession('s1');
      expect(pool.getSnapshot().byName['srv'].entryCount).toBe(1);

      const results = await pool.restartByName('srv');
      expect(results[0].restarted).toBe(true);

      // The re-armed drain timer should fire after the grace period
      // and close the entry — same lifecycle as a normal idle detach.
      // 再設定された drain タイマーが猶予時間後に発火し、エントリを閉じるはず。通常のアイドル切り離しと同じライフサイクル。
      await vi.advanceTimersByTimeAsync(150);
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
    });

    it('restartByName with entryIndex filters to a single entry', async () => {
      mockMcpSuccess();
      const pool = mkPool({ pooledTransports: pooled('stdio', 'http') });
      await acquire(pool, 'srv', httpCfg('https://x', 'A'), 'sA');
      await acquire(pool, 'srv', httpCfg('https://x', 'B'), 'sB');

      const onlyOne = await pool.restartByName('srv', { entryIndex: 0 });
      expect(onlyOne).toHaveLength(1);
      expect(onlyOne[0].entryIndex).toBe(0);

      const all = await pool.restartByName('srv');
      expect(all).toHaveLength(2);
    });

    it('restartByName returns [] when no entries match', async () => {
      mockMcpSuccess();
      const results = await mkPool().restartByName('nonexistent');
      expect(results).toEqual([]);
    });

    it('restart fans out updated tool snapshot to attached subscribers (F2 commit 5 R3 / W40)', async () => {
      // Wenshao W40 review fold-in: the R3 fix (commit 5) added a
      // post-restart fan-out over `entry.subscribers` calling
      // `view.applyTools(this.toolsSnapshot)` / `view.applyPrompts(...)` so
      // attached sessions pick up the new snapshot. Nothing verified it; a
      // regression dropping the loop would leave sessions with stale
      // pre-restart tool registrations, exactly the bug R3 fixed. Count
      // `removeMcpToolsByServer` calls on the session registry
      // (SessionMcpView's `applyTools` removes existing tools, then
      // re-registers).
      // Wenshao の W40 レビュー指摘の取り込み: R3 の修正（commit 5）で、再起動後に `entry.subscribers` を
      // 走査して `view.applyTools(this.toolsSnapshot)` / `view.applyPrompts(...)` を呼ぶ処理が追加され、
      // 接続中のセッションが新しいスナップショットを受け取れるようになった。しかしそれを検証するテストが無く、
      // このループが消える退行が起きると、各セッションに再起動前の古いツール登録が残る（まさに R3 で直したバグ）。
      // そこでセッションのレジストリでの `removeMcpToolsByServer` 呼び出し回数を数える
      // （SessionMcpView の `applyTools` は既存のツールを削除してから再登録するため）。
      const { pool, r } = await acquireOne({
        mcp: { toolNames: ['original'], resourceNames: ['res://r'] },
      });
      const { removeMcpToolsByServer, removeResourcesByServer } = r.spies;
      // Initial attach calls applyTools / applyResources once each → one
      // removeMcpToolsByServer + one removeResourcesByServer.
      // 最初の attach で applyTools / applyResources がそれぞれ 1 回呼ばれる → removeMcpToolsByServer と
      // removeResourcesByServer が 1 回ずつ。
      const initialRemoveCalls = removeMcpToolsByServer.mock.calls.length;
      const initialResourceRemoveCalls =
        removeResourcesByServer.mock.calls.length;
      expect(initialRemoveCalls).toBeGreaterThanOrEqual(1);
      expect(initialResourceRemoveCalls).toBeGreaterThanOrEqual(1);
      const results = await pool.restartByName('srv');
      expect(results[0].restarted).toBe(true);
      // Post-restart fan-out → one more applyTools AND applyResources call,
      // so one more of each remove (R3 contract: subscribers get the new
      // snapshot via direct `view.applyTools` / `view.applyResources`, not
      // via event subscription).
      // 再起動後の一斉配信 → applyTools と applyResources がもう 1 回ずつ呼ばれ、remove も 1 回ずつ増える
      // （R3 の契約: サブスクライバーはイベント購読ではなく `view.applyTools` / `view.applyResources` の
      // 直接呼び出しで新しいスナップショットを受け取る）。
      expect(removeMcpToolsByServer.mock.calls.length).toBeGreaterThan(
        initialRemoveCalls,
      );
      expect(removeResourcesByServer.mock.calls.length).toBeGreaterThan(
        initialResourceRemoveCalls,
      );
    });

    it('a transiently-empty resources/list on restart keeps the snapshot for new sessions', async () => {
      // Initial discovery exposes a resource.
      // 最初の発見（discovery）ではリソースが 1 つ見える。
      const { pool, cfg } = await acquireOne({
        mcp: { toolNames: ['t1'], resourceNames: ['res://keep'] },
      });

      // The restart's re-read returns NO resources (a transient resources/list
      // failure swallowed to []). The next spawned client uses this mock.
      // 再起動時の再読み込みではリソースが返らない（一時的な resources/list の失敗が [] として握りつぶされたケース）。
      // 次に生成されるクライアントがこのモックを使う。
      mockMcpSuccess({ toolNames: ['t1'], resourceNames: [] });
      await pool.restartByName('srv');

      // A NEW session attaching after the restart must still receive the prior
      // resource: the entry's snapshot was preserved, not overwritten with [].
      // 再起動後に接続した新しいセッションも、以前のリソースを受け取れなければならない:
      // エントリのスナップショットは [] で上書きされず保持されている。
      const r2 = mkSessionRegistries();
      await acquire(pool, 'srv', cfg, 's2', r2);
      expect(r2.resources.registerResource).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'res://keep', serverName: 'srv' }),
      );
    });
  });

  // 【補足】プールの状態スナップショット（監視・表示用）が子プロセス数を正しく数えること。
  describe('getSnapshot', () => {
    it('reports subprocessCount as live stdio+websocket entries', async () => {
      const { pool } = await acquireOne();
      const snap = pool.getSnapshot();
      expect(snap.subprocessCount).toBe(1);
      expect(snap.total).toBe(1);
    });
  });

  // 【補足】デーモン終了時の drainAll が、プール・非プール両方の接続をすべて切断すること。
  describe('drainAll (§17 shutdown)', () => {
    it('disconnects all entries; reports drained count', async () => {
      const mocked = mockMcpSuccess();
      const pool = mkPool();
      await acquireTwoNames(pool);
      const result = await pool.drainAll({ force: true });
      expect(result.drained).toBe(2);
      expect(result.errors).toEqual([]);
      // McpClient.disconnect() (the wrapper) calls the underlying SDK
      // Client.close() (not Client.disconnect() — the SDK has no such
      // method). Asserting on .close catches the real teardown path.
      // McpClient.disconnect()（ラッパー）は内部で SDK の Client.close() を呼ぶ
      // （Client.disconnect() ではない。SDK にそのメソッドは無い）。.close を検証することで実際の破棄経路を確認できる。
      expect(mocked.close).toHaveBeenCalledTimes(2);
      // Pool state cleared.
      // プールの状態がクリアされている。
      expect(pool.getSnapshot().total).toBe(0);
    });

    it('drains unpooled entries tracked in the pool map', async () => {
      const { mocked, pool } = await acquireOne({
        pool: { pooledTransports: pooled() },
      });

      const result = await pool.drainAll({ force: true });

      expect(result.drained).toBe(1);
      expect(mocked.close).toHaveBeenCalledTimes(1);
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
    });
  });

  // 【補足】WorkspaceMcpBudget（起動できる MCP サーバー数の上限）とプールの連携。
  // 上限超過時の拒否、エントリ終了時のスロット解放、spawn 失敗・競合時にスロットが正しく扱われることを検証する。
  describe('workspace budget integration (F2 commit 6)', () => {
    it('refuses acquire past cap under enforce mode and records the refusal', async () => {
      mockMcpSuccess();
      const onEvent = vi.fn();
      const budget = new WorkspaceMcpBudget({
        clientBudget: 2,
        mode: 'enforce',
        onEvent,
      });
      const pool = mkPool({ budget });
      const r = mkSessionRegistries();
      await acquire(pool, 'srvA', argCfg('-a'), 's1', r);
      await acquire(pool, 'srvB', argCfg('-b'), 's1', r);
      // Third name exceeds the cap → BudgetExhaustedError.
      // 3 つ目の名前は上限を超える → BudgetExhaustedError。
      await expect(
        acquire(pool, 'srvC', argCfg('-c'), 's1', r),
      ).rejects.toThrow(/budget exhausted/i);
      // Pool's spawn dedup is keyed by id, so the refusal records a
      // refusal entry on the budget controller.
      // プールの spawn 重複排除は ID 単位なので、拒否は予算コントローラーに拒否エントリとして記録される。
      expect(budget.getRefusedServerNames()).toContain('srvC');
    });

    it('releases the slot when the only entry for a name closes', async () => {
      const budget = enforceBudget(1);
      const { conn } = await acquireOne({
        name: 'srvA',
        pool: { budget, drainDelayMs: 1 },
      });
      expect(budget.getReservedSlots()).toEqual(['srvA']);
      conn.release();
      // Drain timer (1ms) needs to fire to actually close the entry.
      // エントリを実際に閉じるには drain タイマー（1ms）の発火が必要。
      await vi.advanceTimersByTimeAsync(50);
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it('preserves slot when entry closes during a same-name in-flight spawn (R1 race fix)', async () => {
      // Wenshao R1 review fold-in: the close-callback's sibling check used
      // to inspect only `this.entries`. If entry A for 'srvA' closed while a
      // divergent-fingerprint entry B for the same 'srvA' was still in
      // `spawnInFlight` (not yet in `this.entries`), the close path released
      // the slot prematurely, letting a third name slip past the cap once B
      // finished. Fix: also check `spawnInFlight` keys for `${name}::*`.
      // Wenshao の R1 レビュー指摘の取り込み: クローズ時コールバックの兄弟チェックは以前 `this.entries` しか見ていなかった。
      // 'srvA' のエントリ A が閉じたとき、フィンガープリントが異なる同じ 'srvA' のエントリ B がまだ `spawnInFlight`
      // （`this.entries` に未登録）にあると、クローズ処理がスロットを早すぎるタイミングで解放し、
      // B の完了後に 3 つ目の名前が上限をすり抜けられてしまっていた。
      // 修正: `${name}::*` に一致する `spawnInFlight` のキーも確認する。
      mockMcpSuccess();
      const budget = enforceBudget(1);
      const pool = mkPool({ budget });
      const r = mkSessionRegistries();
      // Entry A spawns and is in `entries`.
      // エントリ A が生成され、`entries` に入る。
      const connA = await acquire(pool, 'srvA', argCfg('-a'), 's1', r);
      // Entry B for same name (different fingerprint): kick off the spawn
      // but DON'T await. Called synchronously, its tryReserve resolves to
      // 'already_held' because A's reservation took the slot.
      // 同じ名前（フィンガープリントは異なる）のエントリ B: spawn を開始するが await しない。
      // 同期的に呼ばれるので、A の予約がスロットを取っているため tryReserve は 'already_held' になる。
      const acquireB = acquire(pool, 'srvA', argCfg('-b'), 's1', r);
      // Force-close A while B is still in flight.
      // B がまだ進行中のうちに A を強制クローズする。
      connA.release();
      await vi.advanceTimersByTimeAsync(50);
      // B's spawn finishes — should still be the only remaining
      // entry for 'srvA', slot still held.
      // B の spawn が完了 — 'srvA' に残る唯一のエントリになり、スロットは保持されたままのはず。
      await acquireB;
      // Now a name-different acquire should be REFUSED (B holds the
      // sole slot for 'srvA' but cap is 1, so 'srvC' overflows).
      // ここで別の名前を acquire すると拒否されるはず
      // （B が 'srvA' の唯一のスロットを持ち、上限は 1 なので 'srvC' は溢れる）。
      await expect(
        acquire(pool, 'srvC', argCfg('-c'), 's1', r),
      ).rejects.toThrow(/budget exhausted/i);
    });

    it("does NOT phantom-release when 'already_held' spawn fails (R24 T17)", async () => {
      // R24 T17: pre-fix the spawn-failure catch called
      // `budget.release(serverName)` whenever `!hasNameSibling(serverName)`,
      // whether or not THIS acquire reserved a new slot. When `tryReserve`
      // returned 'already_held' (sibling A held the slot) and the sibling was
      // evicted between this acquire's `tryReserve` and its catch, the catch
      // released a slot this acquire never reserved. Set.delete idempotency
      // masked the drift, but the contract was wrong: the catch must roll
      // back THIS acquire's reservation only. Post-fix it checks
      // `reservationResult === 'reserved'` before releasing.
      // R24 T17: 修正前は spawn 失敗時の catch が、この acquire が新しいスロットを予約したかどうかに関係なく、
      // `!hasNameSibling(serverName)` なら `budget.release(serverName)` を呼んでいた。
      // `tryReserve` が 'already_held'（兄弟 A がスロットを保持）を返し、その後この acquire の catch までの間に
      // 兄弟が除去されると、catch は自分が予約していないスロットを解放してしまう。
      // Set.delete が冪等なので数値のずれは表に出なかったが、契約としては誤り: catch はこの acquire 自身の予約だけを
      // 巻き戻すべき。修正後は解放前に `reservationResult === 'reserved'` を確認する。
      const budget = enforceBudget(2);
      // Connect: first call (A's spawn) resolves; second call (B's
      // spawn) throws so B hits the catch path.
      // connect の 1 回目（A の spawn）は成功し、2 回目（B の spawn）は例外を投げて B を catch 経路に入れる。
      let connectCallCount = 0;
      const mocked = mockMcpSuccess({ toolNames: ['t1'] });
      mocked.connect = vi.fn().mockImplementation(() => {
        connectCallCount += 1;
        if (connectCallCount === 1) return Promise.resolve(undefined);
        return Promise.reject(new Error('B spawn boom'));
      });

      const pool = mkPool({ budget });
      // A: tryReserve → 'reserved', spawn succeeds.
      // A: tryReserve は 'reserved' を返し、spawn も成功する。
      await acquire(pool, 'srvA', argCfg('-a'), 's1');
      expect(budget.getReservedSlots()).toEqual(['srvA']);

      // B: same name, different fingerprint → tryReserve →
      // 'already_held'. Spawn throws.
      // B: 同じ名前・異なるフィンガープリント → tryReserve → 'already_held'。spawn は例外を投げる。
      const releaseSpy = vi.spyOn(budget, 'release');
      await expect(acquire(pool, 'srvA', argCfg('-b'), 's2')).rejects.toThrow(
        /B spawn boom/,
      );

      // Post-R24: B's catch must NOT call release because
      // `reservationResult === 'already_held'`. Pre-R24 release was
      // called (no-op via Set.delete idempotency, but the call
      // happened, indicating the wrong contract).
      // R24 以降: `reservationResult === 'already_held'` なので、B の catch は release を呼んではならない。
      // R24 以前は release が呼ばれていた（Set.delete の冪等性で実害は無いが、呼ばれたこと自体が誤った契約を示す）。
      expect(releaseSpy).not.toHaveBeenCalled();
      // A still holds the slot.
      // A はまだスロットを保持している。
      expect(budget.getReservedSlots()).toEqual(['srvA']);
    });

    it('rolls back the slot reservation on spawn failure', async () => {
      // Mock connect to throw → entry never reaches `markActive`,
      // pool's `entries.delete(id)` runs in the catch block.
      // connect が例外を投げるようモック → エントリは `markActive` に到達せず、
      // プールの catch ブロックで `entries.delete(id)` が実行される。
      const failingClient = {
        connect: vi.fn().mockRejectedValue(new Error('boom')),
        disconnect: vi.fn(),
        close: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        failingClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as SdkClientStdioLib.StdioClientTransport);
      const budget = enforceBudget(1);
      const pool = mkPool({ budget });
      await expect(
        acquire(pool, 'srvA', new MCPServerConfig('node'), 's1'),
      ).rejects.toThrow();
      // The slot was reserved pre-spawn, then released because spawn
      // failed and no other entry holds the name. A subsequent
      // acquire should succeed without hitting the cap.
      // スロットは spawn 前に予約され、spawn が失敗し他にその名前のエントリが無いので解放された。
      // その後の acquire は上限に引っかからずに成功するはず。
      expect(budget.getReservedSlots()).toEqual([]);
    });
  });
});
