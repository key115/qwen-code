/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-client-manager.ts の McpClientManager（全 MCP サーバーへの接続を管理するクラス）のテスト。
// 主な検証対象:
//  - ツール発見（discoverAllMcpTools / discoverAllMcpToolsIncremental / discoverMcpToolsForServer）
//  - 共有トランスポートプール（McpTransportPool）経由の接続と、プール無しの従来経路（レガシー経路）
//  - 停止（stop）・切断・設定変更時の再接続、ヘルスチェック、発見タイムアウト時の後始末
//  - クライアント数の予算（budget。off/warn/enforce）と、警告・拒否イベント（PR 14 / 14b）
//  - 実行時の MCP サーバー追加・削除（addRuntimeMcpServer / removeRuntimeMcpServer）
// 本物の McpClient は子プロセス起動やネットワーク接続を伴うため、下の vi.mock でモック化し、
// 各テストは mkClient などのヘルパーで振る舞いを差し替える。
// テスト名の「F2」「W23」「R7 #3」「wenshao」「codex review」などは、元のレビュー指摘・修正の識別子。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BudgetExhaustedError,
  MCP_BUDGET_REARM_FRACTION,
  MCP_BUDGET_WARN_FRACTION,
  McpClientManager,
  mcpTransportOf,
  type McpBudgetMode,
  type McpClientManagerOptions,
} from './mcp-client-manager.js';
import {
  McpClient,
  MCPDiscoveryState,
  MCPServerStatus,
  populateMcpServerCommand,
} from './mcp-client.js';
import {
  InvalidMcpConfigError,
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
} from './mcp-errors.js';
import type { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';
import { MCPServerConfig, type Config } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { connectionIdOf } from './mcp-pool-key.js';
import { listDescendantPids, sigtermPids } from './pid-descendants.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';

// 【補足】mcp-client.js は実物を読み込みつつ、McpClient クラスだけを vi.fn() に置き換える部分モック。
// `new McpClient(...)` が何を返すかを各テストで stubClient() 等から指定できる。
vi.mock('./mcp-client.js', async () => {
  const originalModule = await vi.importActual('./mcp-client.js');
  return {
    ...originalModule,
    McpClient: vi.fn(),
    // Return the input servers unchanged (identity function)
    // 入力のサーバー設定をそのまま返す（恒等関数）
    populateMcpServerCommand: vi.fn((servers) => servers),
  };
});

// 【補足】子孫プロセスの列挙と SIGTERM 送信もモック化（タイムアウト時に stdio サーバーの子プロセスを
// 止める処理を、実プロセスに触れずに検証するため）。
vi.mock('./pid-descendants.js', () => ({
  listDescendantPids: vi.fn().mockResolvedValue([]),
  sigtermPids: vi.fn().mockReturnValue(0),
}));

type Rec = Record<string, unknown>;
/** `getMcpServers` source: a getter, or an object returned as-is each call. （`getMcpServers` の供給元: getter 関数、または毎回そのまま返すオブジェクト） */
type Servers = Rec | (() => Rec);

/**
 * Mock Config with the accessors every manager path reads; `extra` adds or
 * overrides accessors. `isMcpServerDisabled` and `getSessionId` stay absent
 * unless given: legacy-path cases run without them.
 *
 * 日本語
 * マネージャーのすべての処理経路が読むアクセサを備えたモック Config。`extra` でアクセサを
 * 追加・上書きする。`isMcpServerDisabled` と `getSessionId` は指定しない限り存在しない
 * （レガシー経路のケースはそれらなしで動くため）。
 */
function mkConfig(servers: Servers = () => ({}), extra: Rec = {}): Config {
  return {
    isTrustedFolder: () => true,
    getMcpServers: typeof servers === 'function' ? servers : () => servers,
    getMcpServerCommand: () => undefined,
    getTargetDir: () => '/session/worktree',
    getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
    getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
    getWorkspaceContext: () => ({}),
    getDebugMode: () => false,
    ...extra,
  } as unknown as Config;
}

/** `mkConfig` plus `isMcpServerDisabled: () => false`. （`mkConfig` に `isMcpServerDisabled: () => false` を足したもの） */
function cfg(servers?: Servers, extra: Rec = {}): Config {
  return mkConfig(servers, { isMcpServerDisabled: () => false, ...extra });
}

/** Pool-path Config: `cfg` plus `getSessionId: () => 'sid-1'`. （プール経路用の Config: `cfg` に `getSessionId: () => 'sid-1'` を足したもの） */
function poolCfg(servers?: () => Rec, extra: Rec = {}): Config {
  return cfg(servers, { getSessionId: () => 'sid-1', ...extra });
}

/** `{ [name]: { command: 'node' } }` for each name, in order. （各名前について `{ [name]: { command: 'node' } }` を順に作る） */
function stdio(...names: string[]): Rec {
  return Object.fromEntries(names.map((n) => [n, { command: 'node' }]));
}

/**
 * F2 (#4175 commit 6, wenshao R9 / PR A): each construction site names only
 * the fields it overrides, instead of a 7-positional ctor call with four
 * `undefined` sentinels before the trailing `pool` arg.
 *
 * 日本語
 * F2（#4175 commit 6、wenshao R9 / PR A）: 末尾の `pool` 引数の前に `undefined` を 4 つ並べる
 * 7 引数の位置指定コンストラクタ呼び出しの代わりに、各生成箇所が上書きしたいフィールドだけを名前で指定する。
 */
function mkManager(
  overrides: {
    config?: Config;
    toolRegistry?: ToolRegistry;
    options?: McpClientManagerOptions;
  } = {},
): McpClientManager {
  return new McpClientManager(
    overrides.config ?? poolCfg(),
    overrides.toolRegistry ??
      ({ removeMcpToolsByServer: vi.fn() } as unknown as ToolRegistry),
    overrides.options ?? {},
  );
}

/** A manager over `config`, returned alongside it. （`config` 上のマネージャーを、config と一緒に返す） */
function managed(
  config: Config,
  rest: Omit<NonNullable<Parameters<typeof mkManager>[0]>, 'config'> = {},
) {
  return { config, manager: mkManager({ config, ...rest }) };
}

/** Fake pool; `getBudget()` returns `budget` (undefined: no bulk-pass scope). （偽のプール。`getBudget()` は `budget` を返す（undefined ならバルクパス（bulk pass）の範囲指定なし）） */
function mkPool(acquire: unknown = vi.fn(), budget?: unknown) {
  return {
    acquire,
    releaseSession: vi.fn(),
    getBudget: vi.fn().mockReturnValue(budget),
  } as unknown as McpTransportPool;
}

/** Pooled-connection handle for `name`; `extra` adds or overrides fields. （`name` 用のプール接続ハンドル。`extra` でフィールドを追加・上書き） */
function mkConn(name: string, extra: Rec = {}) {
  return {
    release: vi.fn(),
    on: vi.fn(),
    id: `${name}::abc`,
    serverName: name,
    entryIndex: 0,
    ...extra,
  };
}

/** Pool-mode manager over `servers` whose pool acquires via `acquire`. （`servers` を対象とし、`acquire` で接続を取得するプールモードのマネージャー） */
function poolManager(servers?: () => Rec, acquire?: unknown, extra?: Rec) {
  const config = poolCfg(servers, extra);
  const pool = mkPool(acquire);
  return { config, pool, manager: mkManager({ config, options: { pool } }) };
}

// 【補足】resolve(undefined) する vi.fn() を作る短縮ヘルパー
const resolved = () => vi.fn().mockResolvedValue(undefined);

/** McpClient stub: each method a bare `vi.fn()` unless overridden. （McpClient のスタブ。上書きしない限り各メソッドは素の `vi.fn()`） */
function mkClient<T extends Rec>(overrides = {} as T) {
  return {
    connect: vi.fn(),
    discover: vi.fn(),
    disconnect: vi.fn(),
    getStatus: vi.fn(),
    ...overrides,
  };
}

/** McpClient stub whose connect/discover/disconnect resolve. （connect/discover/disconnect が resolve する McpClient スタブ） */
function asyncClient<T extends Rec>(overrides = {} as T) {
  return mkClient({
    connect: resolved(),
    discover: resolved(),
    disconnect: resolved(),
    ...overrides,
  });
}

/** Makes every `new McpClient` return `client`. （すべての `new McpClient` が `client` を返すようにする） */
function stubClient<T>(client: T): T {
  vi.mocked(McpClient).mockReturnValue(client as unknown as McpClient);
  return client;
}

/** Every `new McpClient(name)` returns `make(name)`. （すべての `new McpClient(name)` が `make(name)` を返すようにする） */
function stubClients(make: (name: string) => unknown) {
  vi.mocked(McpClient).mockImplementation(
    (name: string) => make(name) as unknown as McpClient,
  );
}

/** `stubClient` with an async stub that reports CONNECTED. （CONNECTED を報告する非同期スタブで `stubClient` する） */
function stubLiveClient() {
  return stubClient(
    asyncClient({
      getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
    }),
  );
}

/**
 * Fresh stub McpClient that reports CONNECTED once `connect()` resolves:
 * the accounting counts a client as live only when `getStatus` is
 * CONNECTED. `getStatus` is sync like the real one; no handshake state
 * machinery is simulated.
 *
 * 日本語
 * `connect()` が resolve すると CONNECTED を報告する新しい McpClient スタブ。
 * クライアント数の集計（accounting）は `getStatus` が CONNECTED のものだけを生存とみなすため。
 * `getStatus` は本物と同じく同期関数で、ハンドシェイクの状態機械は再現していない。
 */
function makeConnectedMcpClientMock() {
  const state = { status: undefined as unknown };
  return {
    connect: vi.fn().mockImplementation(async () => {
      const mod = await import('./mcp-client.js');
      state.status = mod.MCPServerStatus.CONNECTED;
    }),
    discover: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    getStatus: vi.fn(() => state.status),
    readResource: vi.fn().mockResolvedValue({ contents: [] }),
  };
}

/** Every `new McpClient` returns a fresh connected stub; returns the names. （すべての `new McpClient` が新しい接続済みスタブを返す。生成されたサーバー名の配列を返す） */
function stubConnectedClients(): string[] {
  const created: string[] = [];
  stubClients((name) => {
    created.push(name);
    return makeConnectedMcpClientMock();
  });
  return created;
}

/**
 * Manager with `budgetConfig` (`clientBudget` absent when undefined;
 * `onBudgetEvent` pushes into `events` when given).
 *
 * 日本語
 * `budgetConfig` を持つマネージャー（undefined なら `clientBudget` は省略し、
 * `events` を渡すと `onBudgetEvent` がそこへイベントを push する）。
 */
function budgetManager(
  config: Config,
  clientBudget: number | undefined,
  budgetMode: McpBudgetMode,
  events?: unknown[],
): McpClientManager {
  return mkManager({
    config,
    options: {
      budgetConfig: {
        ...(clientBudget !== undefined ? { clientBudget } : {}),
        budgetMode,
        ...(events ? { onBudgetEvent: (e) => events.push(e) } : {}),
      },
    },
  });
}

/** `budgetManager` over `cfg(servers, extra)` after one discovery pass. （`cfg(servers, extra)` 上の `budgetManager` で、発見処理を 1 回実行した後のもの） */
async function budgetPass(
  servers: Servers,
  clientBudget: number | undefined,
  budgetMode: McpBudgetMode,
  opts: { events?: unknown[]; incremental?: boolean; extra?: Rec } = {},
) {
  const config = cfg(servers, opts.extra);
  const manager = budgetManager(config, clientBudget, budgetMode, opts.events);
  await (opts.incremental
    ? manager.discoverAllMcpToolsIncremental(config)
    : manager.discoverAllMcpTools(config));
  return { config, manager };
}

// 【補足】予約済みスロット（reservedSlots）/ 予算超過で拒否されたサーバー名を読む短縮ヘルパー
const slots = (m: McpClientManager) => m.getMcpClientAccounting().reservedSlots;
const refused = (m: McpClientManager) =>
  m.getMcpClientAccounting().refusedServerNames;

/** Reads a private manager field. （マネージャーの private フィールドを読む） */
function priv<T = Map<string, unknown>>(m: McpClientManager, field: string) {
  return (m as unknown as Record<string, T>)[field];
}

/** Single-server discovery of 'test-server' with a bare call-site config. （'test-server' の単一サーバー発見を、空の呼び出し側 Config で行う） */
const discoverTestServer = (m: McpClientManager) =>
  m.discoverMcpToolsForServer('test-server', {} as unknown as Config);

// 【補足】外から resolve できる Promise（処理を途中で止めて、その間の状態を検査するために使う）
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Removal spies wired into the Config registries and a ToolRegistry. （Config のレジストリと ToolRegistry に仕込んだ削除用スパイ） */
function removalSpies() {
  const [tools, prompts, resources] = [vi.fn(), vi.fn(), vi.fn()];
  const extra = {
    getPromptRegistry: () => ({ removePromptsByServer: prompts }),
    getResourceRegistry: () => ({ removeResourcesByServer: resources }),
  };
  const tr = { removeMcpToolsByServer: tools } as unknown as ToolRegistry;
  return { tools, prompts, resources, extra, toolRegistry: tr };
}

// 【補足】指定サーバーのツール・プロンプト・リソースがすべて削除されたことを検証する
function expectRemoved(s: ReturnType<typeof removalSpies>, name: string) {
  expect(s.tools).toHaveBeenCalledWith(name);
  expect(s.prompts).toHaveBeenCalledWith(name);
  expect(s.resources).toHaveBeenCalledWith(name);
}

/** Records numeric setTimeout delays; timers still fire after `delay(ms)`. （数値の setTimeout 遅延を記録する。タイマー自体は `delay(ms)` 後に実際に発火する） */
function spyTimeouts(delay: (ms?: number) => number) {
  const calls: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    cb: () => void,
    ms?: number,
  ) => {
    if (typeof ms === 'number') calls.push(ms);
    return realSetTimeout(cb, delay(ms));
  }) as unknown as typeof setTimeout);
  return { calls, spy };
}

// 【補足】予算イベント配列から指定種別（kind）のイベントだけを取り出す
const ofKind = (events: unknown[], kind: string) =>
  events.filter((e) => (e as { kind: string }).kind === kind);

// 【補足】McpClientManager の基本動作（発見・停止・プール経路・タイムアウト・設定変更時の再接続など）のテスト群。
// afterEach の vi.restoreAllMocks() でスパイを元に戻し、テスト間の干渉を防ぐ。
describe('McpClientManager', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】自分が保持するクライアントの状態を返し、未知のサーバーは DISCONNECTED になることを確認。
  it('reports status from its own client instance', async () => {
    const manager = mkManager();
    priv(manager, 'clients').set('docs', {
      getStatus: () => MCPServerStatus.CONNECTED,
    });

    expect(manager.getServerStatus('docs')).toBe(MCPServerStatus.CONNECTED);
    expect(manager.getServerStatus('missing')).toBe(
      MCPServerStatus.DISCONNECTED,
    );
  });

  // 【補足】プールを注入した場合、発見処理が McpClient を直接作らず pool.acquire を経由することを確認する。
  // acquire の引数は（サーバー名, 設定, セッション ID, ...）。
  it('routes discovery through the pool when one is injected (F2 commit 4)', async () => {
    // F2 contract: with a McpTransportPool wired into the ctor,
    // `discoverAllMcpTools` MUST go through `pool.acquire` instead of
    // constructing its own McpClient; catches the pool branch being silently
    // bypassed (N sessions revert to N spawns). The fake pool's `getBudget()`
    // returns undefined, disabling the `beginBulkPass`/`endBulkPass` bracket.
    //
    // 日本語
    // F2 の契約: コンストラクタに McpTransportPool を渡した場合、`discoverAllMcpTools` は自前で McpClient を
    // 作らず、必ず `pool.acquire` を経由しなければならない。プール分岐が黙って迂回される
    // （N セッションが N 回プロセスを起動する状態に戻る）のを検出する。偽プールの `getBudget()` は
    // undefined を返すので、`beginBulkPass`/`endBulkPass` の囲みは無効になる。
    const acquireSpy = vi.fn().mockResolvedValue({
      release: vi.fn(),
      id: 'srv::abc',
      serverName: 'srv',
      entryIndex: 0,
    });
    const { config, manager } = poolManager(() => ({ srv: {} }), acquireSpy);
    await manager.discoverAllMcpTools(config);
    expect(populateMcpServerCommand).toHaveBeenCalledWith(
      { srv: {} },
      undefined,
      '/session/worktree',
    );
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(acquireSpy).toHaveBeenCalledWith(
      'srv',
      {},
      'sid-1',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    // Critical inverse invariant: pool path must NOT also spawn its
    // own McpClient (would double-spawn one process per session).
    //
    // 日本語
    // 重要な逆方向の不変条件: プール経路で自前の McpClient も起動してはならない
    // （セッションごとにプロセスを二重起動してしまう）。
    expect(McpClient).not.toHaveBeenCalled();
  });

  // 【補足】予算超過（BudgetExhaustedError）による acquire 失敗は発見処理全体を失敗させないことを確認する。
  it('swallows BudgetExhaustedError from pool.acquire and logs at debug (F2 commit 6 W23)', async () => {
    // Wenshao W23: the `discoverAllMcpToolsViaPool` catch branches on
    // `instanceof BudgetExhaustedError` (deliberate refusal → debug log;
    // other errors stay error-level). Refusals are non-fatal for sibling
    // acquires, so `Promise.all` must not see the rejection. `acquire`
    // throws for `srvB`, succeeds for `srvA`; asserts discovery resolves and
    // `endBulkPass` fires once (the refused_batch contract).
    //
    // 日本語
    // Wenshao W23: `discoverAllMcpToolsViaPool` の catch は `instanceof BudgetExhaustedError` で分岐する
    // （意図的な拒否 → debug ログ、それ以外のエラーは error レベルのまま）。拒否は兄弟サーバーの acquire に
    // とって致命的ではないので、`Promise.all` に reject が伝わってはならない。`acquire` は `srvB` で例外、
    // `srvA` で成功する。発見処理が resolve し、`endBulkPass` が 1 回だけ呼ばれる（refused_batch の契約）ことを確認する。
    const acquireSpy = vi.fn().mockImplementation((name: string) => {
      if (name === 'srvB') throw new BudgetExhaustedError('srvB', 1, 1);
      return Promise.resolve(mkConn(name));
    });
    const beginBulkPass = vi.fn();
    const endBulkPass = vi.fn();
    const pool = mkPool(acquireSpy, { beginBulkPass, endBulkPass });
    const config = poolCfg(() => ({ srvA: {}, srvB: {} }));
    const manager = mkManager({ config, options: { pool } });
    // Resolves: the srvB BudgetExhaustedError is downgraded to a debug log.
    // resolve する: srvB の BudgetExhaustedError は debug ログに格下げされる。
    await manager.discoverAllMcpTools(config);
    expect(beginBulkPass).toHaveBeenCalledTimes(1);
    expect(endBulkPass).toHaveBeenCalledTimes(1);
    expect(acquireSpy).toHaveBeenCalledTimes(2);
  });

  // 【補足】承認待ちのサーバーは、プール経路でも接続（プロセス起動）されないことを確認する。
  it('pool path skips a gated server pending approval — no acquire, no spawn (#4615, sub-task 3)', async () => {
    // Trust boundary: pre-fix the pool path only checked
    // `isMcpServerDisabled`, so a hot-reload adding a pending
    // `.mcp.json`/workspace server would acquire a connection (spawning the
    // process) BEFORE the user approved it. The legacy path already skipped
    // pending servers; the pool path must match.
    //
    // 日本語
    // 信頼境界（trust boundary）: 修正前のプール経路は `isMcpServerDisabled` しか見ていなかったため、
    // ホットリロードで承認待ちの `.mcp.json`/ワークスペースのサーバーが追加されると、ユーザーが承認する前に
    // 接続を取得（=プロセスを起動）してしまっていた。レガシー経路は承認待ちを既にスキップしており、プール経路も合わせる必要がある。
    const acquireSpy = vi.fn();
    const { config, manager } = poolManager(
      () => ({ gated: {}, ok: {} }),
      acquireSpy,
      { isMcpServerPendingApproval: (name: string) => name === 'gated' },
    );
    await manager.discoverAllMcpTools(config);
    // `ok` is acquired; `gated` is NOT.
    // `ok` は acquire され、`gated` はされない。
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(acquireSpy).toHaveBeenCalledWith(
      'ok',
      {},
      'sid-1',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(McpClient).not.toHaveBeenCalled();
  });

  // 【補足】実行時に追加したサーバーを削除すると、ツールだけでなくプロンプト・リソースも消える（リーク防止）ことを確認する。
  it('removeRuntimeMcpServer drops the server prompts and resources (leak regression, sub-task 3)', async () => {
    const spies = removalSpies();
    const manager = mkManager({
      config: poolCfg(undefined, {
        ...spies.extra,
        getSettingsMcpServers: () => ({}),
        removeRuntimeMcpServer: () => true,
      }),
      toolRegistry: spies.toolRegistry,
    });

    await manager.removeRuntimeMcpServer('srv', 'client-1');

    expectRemoved(spies, 'srv');
  });

  // 【補足】設定ファイルからの削除でも、ツール・プロンプト・リソースがすべて消えることを確認する。
  it('removeServer (config-driven removal) drops the server prompts and resources (leak regression, sub-task 3)', async () => {
    const spies = removalSpies();
    const manager = mkManager({
      config: poolCfg(undefined, spies.extra),
      toolRegistry: spies.toolRegistry,
    });

    // `removeServer` is private; exercised here directly (the incremental
    // reconcile's removal branch calls it).
    //
    // 日本語
    // `removeServer` は private だが、ここでは直接呼んで検証する
    // （インクリメンタルな差分反映（reconcile）の削除分岐がこれを呼ぶ）。
    await (
      manager as unknown as { removeServer(name: string): Promise<void> }
    ).removeServer('srv');

    expectRemoved(spies, 'srv');
  });

  // 【補足】stop() は実行中のプール発見処理の完了を待ってから接続を解放することを確認する。
  // events 配列に acquire 開始/終了と release の順序を記録して比較する。
  it('stop() awaits in-flight pool discovery before releasing pool connections (W94/W108/W112)', async () => {
    // Pre-W94: stop() called releaseAllPooledConnections() while
    // discoverAllMcpToolsViaPool was mid-flight; the pass then acquired and
    // attached a fresh entry AFTER the release loop cleared the Map → leaked
    // pool ref.
    //
    // 日本語
    // W94 修正前: discoverAllMcpToolsViaPool の実行途中で stop() が releaseAllPooledConnections() を呼ぶと、
    // 解放ループが Map を空にした後で発見処理が新しいエントリを acquire して登録してしまい、プールの参照が漏れていた。
    const acquireGate = deferred();
    const events: string[] = [];
    const acquireSpy = vi.fn().mockImplementation(async (name: string) => {
      events.push(`acquire-start-${name}`);
      await acquireGate.promise;
      events.push(`acquire-end-${name}`);
      // releaseAllPooledConnections invokes this release(); tracking it
      // lets the test assert the ordering.
      //
      // 日本語
      // releaseAllPooledConnections はこの release() を呼ぶ。これを記録することで呼び出し順序を検証できる。
      return mkConn(name, {
        release: vi.fn(() => void events.push(`release-${name}`)),
      });
    });
    const { config, manager } = poolManager(() => ({ srv: {} }), acquireSpy);

    // Kick off discovery; it enters in-flight (acquire awaits the gate).
    // 発見処理を開始する。acquire がゲートで待つので「実行中（in-flight）」状態になる。
    const discoveryPromise = manager.discoverAllMcpTools(config);
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['acquire-start-srv']);

    // stop() must AWAIT discoveryInFlight before releasing (conn.release).
    // stop() は解放（conn.release）の前に discoveryInFlight を await しなければならない。
    const stopPromise = manager.stop();
    await Promise.resolve();
    // Pre-fix release-srv fired BEFORE acquire-end-srv; post-fix the outer
    // Promise.race waits up to 5s for in-flight discovery.
    //
    // 日本語
    // 修正前は release-srv が acquire-end-srv より先に起きていた。修正後は外側の Promise.race で
    // 実行中の発見処理を最大 5 秒待つ。
    expect(events).toEqual(['acquire-start-srv']);

    // Release the gate; discovery completes, then stop() proceeds.
    // ゲートを開ける。発見処理が完了し、その後 stop() が進む。
    acquireGate.resolve();
    await discoveryPromise;
    await stopPromise;

    // Ordering invariant: acquire-end MUST precede release-srv.
    // 順序の不変条件: acquire-end は release-srv より前でなければならない。
    const acquireEndIdx = events.indexOf('acquire-end-srv');
    const releaseIdx = events.indexOf('release-srv');
    expect(acquireEndIdx).toBeGreaterThan(-1);
    expect(releaseIdx).toBeGreaterThan(acquireEndIdx);
  });

  // 【補足】発見処理が reject していても stop() が正常終了することを確認する。
  it('stop() proceeds when injected discoveryInFlight rejects (W94/W108/W112/W116 rejection path)', async () => {
    // Pre-W116 this test wrapped discoverAllMcpTools, but
    // runDiscoverAllMcpToolsViaPool catches per-server failures, so
    // discoveryInFlight always resolved and was cleared before stop() ran:
    // the test passed while exercising zero W108 code. Injecting a rejecting
    // promise into the private field is the only way to hit the W108 catch
    // + debug log path.
    //
    // 日本語
    // W116 以前、このテストは discoverAllMcpTools を包んでいたが、runDiscoverAllMcpToolsViaPool は
    // サーバーごとの失敗を catch するので discoveryInFlight は常に resolve し、stop() の実行前に消えていた。
    // つまりテストは通るのに W108 のコードを一切通っていなかった。reject する Promise を private フィールドに
    // 直接注入するのが、W108 の catch + debug ログ経路を通す唯一の方法。
    const { manager } = poolManager();
    const rejected = Promise.reject(new Error('synthetic-discovery-failure'));
    rejected.catch(() => {
      /* noop catch avoids Node's UnhandledPromiseRejection warning;
         manager.stop() attaches its own */
      // 何もしない catch で Node の UnhandledPromiseRejection 警告を防ぐ。manager.stop() は自前の catch を付ける。
    });
    Object.assign(manager, { discoveryInFlight: rejected });

    // stop() must NOT throw even though discoveryInFlight rejects.
    // discoveryInFlight が reject しても stop() は例外を投げてはならない。
    await expect(manager.stop()).resolves.toBeUndefined();
  });

  // 【補足】発見処理が永遠に終わらなくても、stop() は 5 秒の猶予で打ち切り、stopTimedOut を立てることを確認する（偽タイマー使用）。
  it('stop() proceeds when discoveryInFlight exceeds the 5s grace cap (W108/W116 timeout path)', async () => {
    // Pre-W108 a single hung MCP server could block daemon SIGTERM for the
    // full 30s acquire timeout; now an outer Promise.race against a 5s grace
    // timer caps the wait. With a never-settling discoveryInFlight, stop()
    // must resolve past 5s AND set the W115 stopTimedOut flag so a
    // late-resolving pool.acquire skips its pooledConnections.set.
    //
    // 日本語
    // W108 以前は、1 つのハングした MCP サーバーがデーモンの SIGTERM 処理を acquire タイムアウトの 30 秒間
    // まるごと止めてしまえた。現在は外側で 5 秒の猶予タイマーと Promise.race して待ち時間に上限を設けている。
    // 決して決着しない discoveryInFlight があっても stop() は 5 秒経過後に resolve し、さらに W115 の
    // stopTimedOut フラグを立てて、遅れて resolve した pool.acquire が pooledConnections.set をスキップするようにする。
    vi.useFakeTimers();
    try {
      const { manager } = poolManager();
      Object.assign(manager, {
        discoveryInFlight: new Promise<void>(() => {
          /* never resolves （決して resolve しない） */
        }),
      });

      const stopPromise = manager.stop();
      await vi.advanceTimersByTimeAsync(5_100);
      await expect(stopPromise).resolves.toBeUndefined();
      expect(priv<boolean>(manager, 'stopTimedOut')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】タイムアウトで停止した後でも、次の発見パスで stopTimedOut がリセットされマネージャーを再利用できることを確認する。
  it('discovery resets stopTimedOut so manager remains usable after a timed-out shutdown (W118)', async () => {
    // Pre-W118 stopTimedOut was sticky: once set by a 5s grace timeout,
    // every later pass released/skipped each acquired connection, so the
    // manager could never reattach pooled servers. Now each pass resets it.
    //
    // 日本語
    // W118 以前の stopTimedOut は一度立つと戻らなかった（sticky）。5 秒の猶予タイムアウトで立つと、以後の
    // すべての発見パスが取得した接続を解放・スキップしてしまい、プール接続を二度と登録できなくなっていた。
    // 現在は各パスの開始時にリセットする。
    const { config, manager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv')),
    );

    // Simulate a prior timed-out shutdown that set the sticky flag.
    // 過去にタイムアウトした停止処理で sticky フラグが立った状態を再現する。
    Object.assign(manager, { stopTimedOut: true });

    await manager.discoverAllMcpTools(config);
    expect(priv<boolean>(manager, 'stopTimedOut')).toBe(false);
    // Connection MUST be tracked, not silently released by the flag guard.
    // 接続は追跡（登録）されなければならない。フラグのガードで黙って解放されてはならない。
    expect(priv(manager, 'pooledConnections').has('srv')).toBe(true);
  });

  // 【補足】インクリメンタル発見（discoverAllMcpToolsIncremental）もプールを経由することを確認する。
  it('routes incremental discovery through the pool when injected (F2 commit 4 C7 / W38)', async () => {
    // Wenshao W38: C7 added the pool gate to `discoverAllMcpToolsIncremental`
    // (the default progressive-mode boot path) with no test. A misplaced or
    // removed gate would bypass the pool during daemon boot, spawning N
    // per-session McpClients instead of sharing one pool entry.
    //
    // 日本語
    // Wenshao W38: C7 で `discoverAllMcpToolsIncremental`（プログレッシブモードの既定の起動経路）にプールの
    // ゲートを追加したがテストが無かった。ゲートの位置ずれや削除があると、デーモン起動時にプールを迂回し、
    // 1 つのプールエントリを共有する代わりにセッションごとに N 個の McpClient を起動してしまう。
    const acquireSpy = vi.fn().mockResolvedValue(mkConn('srv'));
    const { config, manager } = poolManager(() => ({ srv: {} }), acquireSpy);
    await manager.discoverAllMcpToolsIncremental(config);
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(McpClient).not.toHaveBeenCalled();
  });

  // 【補足】disabledTools 設定に、どのサーバーのツールにも一致しない名前（ここではタイプミスの 'run_shel_command'）が
  // あると、プール経路・インクリメンタル経路のどちらでも console.warn で警告されることを確認する。
  it('reports unmatched disabled tools on pool and incremental discovery', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getDisabledTools = () => new Set(['run_shel_command']);

    const { config: poolConfiguration, manager: poolMcpManager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv')),
      { getDisabledTools },
    );
    await poolMcpManager.discoverAllMcpTools(poolConfiguration);

    const incrementalConfig = mkConfig(() => ({}), {
      isMcpServerDisabled: () => false,
      getDisabledTools,
    });
    const incrementalManager = mkManager({ config: incrementalConfig });
    await incrementalManager.discoverAllMcpToolsIncremental(incrementalConfig);

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(
      warnSpy.mock.calls.every(([line]) =>
        String(line).includes('run_shel_command'),
      ),
    ).toBe(true);
  });

  // 【補足】プール外（unpooled）で保持している接続について、トランスポート識別子（transportId）が同じまま
  // メタデータ（includeTools / trust / alwaysLoadTools）だけが変わった場合は、再接続せず updateConfig で
  // その場更新することを確認する。command が変わった場合は解放して再取得する。
  it('refreshes metadata on a retained unpooled connection without transport churn', async () => {
    let serverConfig = {
      command: 'node',
      includeTools: ['first'],
    } as MCPServerConfig;
    const release = vi.fn();
    const updateConfig = vi.fn();
    const acquire = vi.fn().mockResolvedValue(
      mkConn('srv', {
        release,
        updateConfig,
        off: vi.fn(),
        id: 'srv::unpooled-0',
        transportId: connectionIdOf('srv', serverConfig),
        toolsSnapshot: [],
        promptsSnapshot: [],
        resourcesSnapshot: [],
      }),
    );
    const { config, manager } = poolManager(
      () => ({ srv: serverConfig }),
      acquire,
    );

    await manager.discoverAllMcpTools(config);
    serverConfig = {
      command: 'node',
      includeTools: ['second'],
      trust: true,
      alwaysLoadTools: true,
    } as MCPServerConfig;
    await manager.discoverAllMcpTools(config);

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(updateConfig).toHaveBeenCalledOnce();
    expect(updateConfig).toHaveBeenCalledWith(serverConfig);

    serverConfig = { command: 'different-node' } as MCPServerConfig;
    await manager.discoverAllMcpTools(config);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
  });

  // 【補足】複数サーバーのメタデータ更新で 1 つ（srvA）が例外を投げても、他のサーバー（srvB）の更新や
  // 発見処理全体には影響しない（失敗が隔離される）ことを確認する。
  it('isolates retained connection metadata refresh failures between servers', async () => {
    let serverConfigs = {
      srvA: { command: 'node', includeTools: ['first-a'] } as MCPServerConfig,
      srvB: { command: 'node', includeTools: ['first-b'] } as MCPServerConfig,
    };
    const updateA = vi.fn();
    const updateB = vi.fn();
    const unpooled = (name: 'srvA' | 'srvB', updateConfig: unknown) =>
      mkConn(name, {
        updateConfig,
        off: vi.fn(),
        id: `${name}::unpooled-0`,
        transportId: connectionIdOf(name, serverConfigs[name]),
      });
    const connections = {
      srvA: unpooled('srvA', updateA),
      srvB: unpooled('srvB', updateB),
    };
    const acquire = vi.fn((name: 'srvA' | 'srvB') =>
      Promise.resolve(connections[name]),
    );
    const { config, manager } = poolManager(() => serverConfigs, acquire);
    await manager.discoverAllMcpTools(config);

    serverConfigs = {
      srvA: { command: 'node', includeTools: ['second-a'] } as MCPServerConfig,
      srvB: { command: 'node', includeTools: ['second-b'] } as MCPServerConfig,
    };
    updateA.mockImplementationOnce(() => {
      throw new Error('refresh A failed');
    });

    await expect(manager.discoverAllMcpTools(config)).resolves.toBe(undefined);
    expect(updateA).toHaveBeenCalledWith(serverConfigs.srvA);
    expect(updateB).toHaveBeenCalledWith(serverConfigs.srvB);
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  // 【補足】プール接続の修復（forceReconnect=true での再発見 → pool.restartByName）が成功しなかった場合
  // （結果が空、または restarted: false）は、エラーで拒否することを確認する。
  // forceReconnect なしの再発見では restartByName を呼ばないこと、設定変更後は新しい接続を取得し直すことも確認する。
  it.each([{ result: [] }, { result: [{ restarted: false }] }])(
    'rejects an unsuccessful pooled repair (%j)',
    async ({ result }) => {
      let serverConfig = { command: 'node' };
      const acquireSpy = vi.fn().mockResolvedValue({
        release: vi.fn(),
        updateConfig: vi.fn(),
        transportId: connectionIdOf('srv', serverConfig),
        on: vi.fn(),
        id: 'srv::abc',
        serverName: 'srv',
        entryIndex: 0,
      });
      const restartByName = vi.fn().mockResolvedValue(result);
      const fakePool = {
        restartByName,
        acquire: acquireSpy,
        releaseSession: vi.fn(),
        getBudget: vi.fn().mockReturnValue(undefined),
      } as unknown as import('./mcp-transport-pool.js').McpTransportPool;
      const mockConfig = {
        isTrustedFolder: () => true,
        getMcpServers: () => ({ srv: serverConfig }),
        getMcpServerCommand: () => undefined,
        getTargetDir: () => '/session/worktree',
        getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
        getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
        getWorkspaceContext: () => ({}),
        getDebugMode: () => false,
        getSessionId: () => 'sid-1',
        isMcpServerDisabled: () => false,
      } as unknown as Config;
      const manager = mkManager({
        config: mockConfig,
        options: { pool: fakePool },
      });

      await manager.discoverMcpToolsForServer('srv', mockConfig, true);
      expect(restartByName).not.toHaveBeenCalled();
      await manager.discoverMcpToolsForServer('srv', mockConfig);
      expect(restartByName).not.toHaveBeenCalled();
      await expect(
        manager.discoverMcpToolsForServer('srv', mockConfig, true),
      ).rejects.toThrow("Failed to reconnect MCP server 'srv'");
      expect(restartByName).toHaveBeenCalledExactlyOnceWith('srv', {
        entryIndex: 0,
      });

      expect(acquireSpy).toHaveBeenCalledTimes(1);
      expect(McpClient).not.toHaveBeenCalled();
      serverConfig = { command: 'different' };
      acquireSpy.mockResolvedValueOnce({
        release: vi.fn(),
        updateConfig: vi.fn(),
        transportId: connectionIdOf('srv', serverConfig),
        on: vi.fn(),
        id: 'srv::replacement',
        serverName: 'srv',
        entryIndex: 1,
      });
      await manager.discoverMcpToolsForServer('srv', mockConfig, true);
      expect(acquireSpy).toHaveBeenCalledTimes(2);
      expect(restartByName).toHaveBeenCalledOnce();
    },
  );

  // 【補足】既存のプール接続があれば、readResource はその接続の client.readResource を使い、新しい McpClient を作らないことを確認する。
  it('routes readResource through an existing pooled connection', async () => {
    const readResource = vi.fn().mockResolvedValue({
      contents: [{ uri: 'mcp://srv/doc', text: 'pooled' }],
    });
    // R24 T19: the pooled fast-path health-checks via `client.getStatus()`
    // before delegating; mocks must provide it.
    //
    // 日本語
    // R24 T19: プール経由の高速経路は、処理を委譲する前に `client.getStatus()` で健全性を確認する。
    // そのためモックにも getStatus が必要。
    const client = { readResource, getStatus: () => MCPServerStatus.CONNECTED };
    const { config, manager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv', { client })),
    );
    await manager.discoverAllMcpTools(config);

    const result = await manager.readResource('srv', 'mcp://srv/doc');

    expect(readResource).toHaveBeenCalledWith('mcp://srv/doc', undefined);
    expect(result).toEqual({
      contents: [{ uri: 'mcp://srv/doc', text: 'pooled' }],
    });
    expect(McpClient).not.toHaveBeenCalled();
  });

  // 【補足】プール接続が死んでいたら readResource はハンドルを追い出し、明確なエラーを投げる（自己修復）ことを確認する。
  it('readResource self-heals when pooled handle is dead (R24 T19)', async () => {
    // R24 T19: pre-fix the pooled fast-path skipped any McpClient health
    // check. Between a silent transport drop (W120/W131 flips the entry to
    // 'failed') and the `onFailed` listener evicting the handle, a
    // `readResource` hit the dead transport and surfaced an opaque
    // `"Transport is closed"`. Post-fix a non-CONNECTED status evicts the
    // handle inline (next call re-acquires via the legacy spawn path) and
    // throws a clear server-unavailable error.
    //
    // 日本語
    // R24 T19: 修正前のプール高速経路は McpClient の健全性チェックを一切しなかった。トランスポートが
    // 黙って切断されてから（W120/W131 がエントリを 'failed' にする）`onFailed` リスナーがハンドルを
    // 追い出すまでの間に `readResource` が来ると、死んだトランスポートに当たって意味の分かりにくい
    // `"Transport is closed"` が出ていた。修正後は CONNECTED 以外の状態ならその場でハンドルを追い出し
    // （次回の呼び出しはレガシーの起動経路で取り直す）、「サーバー利用不可」の明確なエラーを投げる。
    const readResource = vi.fn().mockResolvedValue({
      contents: [{ uri: 'mcp://srv/doc', text: 'pooled' }],
    });
    let mockedStatus: MCPServerStatus = MCPServerStatus.CONNECTED;
    const client = { readResource, getStatus: () => mockedStatus };
    const { config, manager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv', { client })),
    );
    await manager.discoverAllMcpTools(config);
    // Sanity: healthy fast-path still works.
    // 健全性確認: 正常時の高速経路は引き続き動く。
    await expect(manager.readResource('srv', 'mcp://srv/doc')).resolves.toEqual(
      {
        contents: [{ uri: 'mcp://srv/doc', text: 'pooled' }],
      },
    );

    // Silent-drop window: the handle is still in pooledConnections
    // (onFailed hasn't run) but the McpClient status is DISCONNECTED.
    //
    // 日本語
    // 黙って切断された期間: ハンドルはまだ pooledConnections にある（onFailed が未実行）が、
    // McpClient の状態は DISCONNECTED になっている。
    mockedStatus = MCPServerStatus.DISCONNECTED;

    await expect(manager.readResource('srv', 'mcp://srv/doc')).rejects.toThrow(
      /pool entry disconnected; retry after discovery/,
    );

    // Handle evicted — confirms self-heal cleanup ran.
    // ハンドルが追い出された — 自己修復の後始末が動いたことを確認。
    expect(priv(manager, 'pooledConnections').has('srv')).toBe(false);
  });

  // 【補足】プールモードでの disconnectServer は、プール接続の release() を呼ぶことを確認する。
  it('disconnectServer releases pooled connection in pool mode (F2 commit 4 / W39)', async () => {
    // Wenshao W39: the pool-mode branch of `disconnectServer` (release() +
    // delete) was untested. Without the release the entry's refcount never
    // reaches 0, the drain timer never fires, and the shared subprocess
    // leaks for the daemon's lifetime.
    //
    // 日本語
    // Wenshao W39: `disconnectServer` のプールモード分岐（release() + delete）がテストされていなかった。
    // release しないとエントリの参照カウントが 0 にならず、ドレインタイマーが発火せず、
    // 共有サブプロセスがデーモンの生存期間中ずっと漏れ続ける。
    const releaseSpy = vi.fn();
    const { config, manager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv', { release: releaseSpy })),
    );
    await manager.discoverAllMcpTools(config);
    expect(releaseSpy).not.toHaveBeenCalled();
    await manager.disconnectServer('srv');
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });

  // 【補足】同時に 2 回発見処理を呼んでも、ミューテックスで直列化されて acquire は 1 回だけになることを確認する。
  it('serializes concurrent discovery passes via mutex (F2 commit 6 W6)', async () => {
    // Wenshao W6: pre-fix two concurrent `discoverAllMcpTools[Incremental]`
    // calls could both see `pooledConnections.has(name) === false` and both
    // acquire; the second `set(name, conn2)` overwrote the first → conn1
    // leaked. The mutex makes the second caller await the first promise.
    //
    // 日本語
    // Wenshao W6: 修正前は `discoverAllMcpTools[Incremental]` が並行に 2 回呼ばれると、両方が
    // `pooledConnections.has(name) === false` を見て両方とも acquire し、2 回目の `set(name, conn2)` が
    // 1 回目を上書きして conn1 が漏れていた。ミューテックス（mutex）により、2 回目の呼び出し側は 1 回目の Promise を待つ。
    const blockedAcquire = deferred();
    const acquireSpy = vi.fn().mockImplementation(async () => {
      await blockedAcquire.promise;
      return mkConn('srv');
    });
    const { config, manager } = poolManager(() => ({ srv: {} }), acquireSpy);
    const p1 = manager.discoverAllMcpTools(config);
    const p2 = manager.discoverAllMcpTools(config);
    // Both passes block on the in-flight acquire: pre-fix 2 calls, post-fix
    // the second pass awaits the same `discoveryInFlight` → still 1.
    //
    // 日本語
    // 両パスとも実行中の acquire で止まる: 修正前は 2 回呼ばれ、修正後は 2 回目のパスが
    // 同じ `discoveryInFlight` を待つので 1 回のまま。
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    blockedAcquire.resolve();
    await Promise.all([p1, p2]);
    // Still 1 after both resolve: no re-acquire of the same server.
    // 両方 resolve した後も 1 回のまま: 同じサーバーを再 acquire しない。
    expect(acquireSpy).toHaveBeenCalledTimes(1);
  });

  // 【補足】プールを注入しない場合は、従来通りセッションごとに McpClient を生成して接続することを確認する。
  it('falls back to per-session McpClient spawn when no pool injected (backward compat)', async () => {
    // Most tests here assert this implicitly; this pins it explicitly so a
    // refactor that flips the default breaks here.
    //
    // 日本語
    // ここのほとんどのテストはこれを暗黙に前提としているが、既定の動作を反転させるリファクタリングが
    // ここで確実に失敗するよう、明示的に固定しておく。
    const mockedMcpClient = stubClient(mkClient());
    const { config, manager } = managed(cfg(() => ({ srv: {} })));
    await manager.discoverAllMcpTools(config);
    expect(McpClient).toHaveBeenCalledOnce();
    expect(mockedMcpClient.connect).toHaveBeenCalledOnce();
  });

  // 【補足】設定されたサーバーごとに connect と discover が呼ばれることを確認する。
  it('should discover tools from all servers', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const { config, manager } = managed(cfg(() => ({ 'test-server': {} })));
    await manager.discoverAllMcpTools(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledOnce();
    expect(mockedMcpClient.discover).toHaveBeenCalledOnce();
  });

  // 【補足】接続済みクライアントがサーバー指示（instructions。MCP サーバーがモデル向けに提供する使い方の説明）を
  // 持つ場合だけ、getServerInstructions() の Map に含まれることを確認する。
  it('returns instructions from connected clients', async () => {
    stubClients((name) =>
      mkClient({
        getInstructions: vi
          .fn()
          .mockReturnValue(
            name === 'with-instructions' ? 'Use concise replies.' : undefined,
          ),
      }),
    );
    const config = cfg(() => ({
      'with-instructions': {},
      'without-instructions': {},
    }));
    const manager = new McpClientManager(config, {} as ToolRegistry);

    await manager.discoverAllMcpTools(config);

    expect(manager.getServerInstructions()).toEqual(
      new Map([['with-instructions', 'Use concise replies.']]),
    );
  });

  // 【補足】信頼されていないフォルダでは、MCP サーバーに接続しない（任意コマンド実行を防ぐ安全策）ことを確認する。
  it('should not discover tools if folder is not trusted', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const { config, manager } = managed(
      cfg(() => ({ 'test-server': {} }), { isTrustedFolder: () => false }),
    );
    await manager.discoverAllMcpTools(config);
    expect(mockedMcpClient.connect).not.toHaveBeenCalled();
    expect(mockedMcpClient.discover).not.toHaveBeenCalled();
  });

  // 【補足】信頼されていないフォルダでは、単一サーバーの発見でも McpClient を生成しないことを確認する。
  it('should not discover a single server if folder is not trusted', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const config = cfg(() => ({ 'test-server': {} }), {
      isTrustedFolder: () => false,
      isMcpServerPendingApproval: () => false,
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);

    await manager.discoverMcpToolsForServer('test-server', config);

    expect(McpClient).not.toHaveBeenCalled();
    expect(mockedMcpClient.connect).not.toHaveBeenCalled();
    expect(mockedMcpClient.discover).not.toHaveBeenCalled();
  });

  // 【補足】プロジェクトスコープのサーバーが承認待ちなら接続しないことを確認する（#4615）。
  it('should not connect a project server that is pending approval (#4615)', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const config = cfg(() => ({ 'pending-server': { scope: 'project' } }), {
      isMcpServerPendingApproval: (name: string) => name === 'pending-server',
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);
    await manager.discoverAllMcpTools(config);
    // The gate runs before `new McpClient(...)` — no client is even constructed,
    // so no stdio spawn / transport / health check can occur.
    //
    // 日本語
    // ゲートは `new McpClient(...)` より前に実行される — クライアントすら生成されないので、
    // stdio の起動・トランスポート・ヘルスチェックはどれも起こり得ない。
    expect(McpClient).not.toHaveBeenCalled();
    expect(mockedMcpClient.connect).not.toHaveBeenCalled();
    expect(mockedMcpClient.discover).not.toHaveBeenCalled();
  });

  // 【補足】承認済みのプロジェクトサーバーは通常通り接続されることを確認する。
  it('connects an approved project server (not pending)', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const config = cfg(() => ({ 'approved-server': { scope: 'project' } }), {
      isMcpServerPendingApproval: () => false,
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);
    await manager.discoverAllMcpTools(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledOnce();
    expect(mockedMcpClient.discover).toHaveBeenCalledOnce();
  });

  // 【補足】stop() がすべてのクライアントを切断することを確認する。
  it('should disconnect all clients when stop is called', async () => {
    // Track disconnect calls across all instances
    // すべてのインスタンスについて disconnect 呼び出しを記録する
    const disconnectCalls: string[] = [];
    stubClients((name) =>
      mkClient({
        disconnect: vi.fn().mockImplementation(() => {
          disconnectCalls.push(name);
          return Promise.resolve();
        }),
      }),
    );
    const manager = mkManager({
      config: cfg(() => ({ 'test-server': {}, 'another-server': {} })),
    });
    // First connect to create the clients
    // まず接続してクライアントを作る
    await manager.discoverAllMcpTools({
      isTrustedFolder: () => true,
      isMcpServerDisabled: () => false,
    } as unknown as Config);

    // Clear the disconnect calls from initial stop() in discoverAllMcpTools
    // discoverAllMcpTools 冒頭の stop() による disconnect 呼び出し記録を消す
    disconnectCalls.length = 0;

    // Then stop
    // それから stop する
    await manager.stop();
    expect(disconnectCalls).toHaveLength(2);
    expect(disconnectCalls).toContain('test-server');
    expect(disconnectCalls).toContain('another-server');
  });

  // 【補足】stop() は何度呼んでも安全（冪等）であることを確認する。
  it('should be idempotent - stop can be called multiple times safely', async () => {
    stubClient(mkClient({ disconnect: resolved() }));
    const manager = mkManager({ config: cfg(() => ({ 'test-server': {} })) });
    await manager.discoverAllMcpTools({
      isTrustedFolder: () => true,
      isMcpServerDisabled: () => false,
    } as unknown as Config);

    // Call stop multiple times - should not throw
    // stop を複数回呼んでも例外を投げないこと
    await manager.stop();
    await manager.stop();
    await manager.stop();
  });

  // 【補足】単一サーバーの発見で作ったクライアントも追跡され、stop() で切断されることを確認する。
  it('should discover tools for a single server and track the client for stop', async () => {
    const mockedMcpClient = stubClient(mkClient({ disconnect: resolved() }));
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
    });

    await discoverTestServer(manager);

    expect(mockedMcpClient.connect).toHaveBeenCalledOnce();
    expect(mockedMcpClient.discover).toHaveBeenCalledOnce();

    await manager.stop();
    expect(mockedMcpClient.disconnect).toHaveBeenCalledOnce();
  });

  // 【補足】同じサーバーを再発見すると、古いクライアントを切断して新しいクライアントに置き換えることを確認する。
  it('should replace an existing client when re-discovering a server', async () => {
    const firstClient = mkClient({ disconnect: resolved() });
    const secondClient = mkClient({ disconnect: resolved() });
    vi.mocked(McpClient)
      .mockReturnValueOnce(firstClient as unknown as McpClient)
      .mockReturnValueOnce(secondClient as unknown as McpClient);
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
    });

    await discoverTestServer(manager);
    await discoverTestServer(manager);

    expect(firstClient.disconnect).toHaveBeenCalledOnce();
    expect(secondClient.connect).toHaveBeenCalledOnce();
    expect(secondClient.discover).toHaveBeenCalledOnce();

    await manager.stop();
    expect(secondClient.disconnect).toHaveBeenCalledOnce();
  });

  // 【補足】同じサーバーへの再発見が並行して 2 回来た場合、1 回分の処理に合流（coalesce）させ、
  // 置き換え用クライアントは 1 つだけ作られることを確認する。古いクライアントの disconnect をゲートで止めて並行状態を作る。
  it('should coalesce concurrent discovery for the same server', async () => {
    const disconnectGate = deferred();
    const firstClient = asyncClient({
      disconnect: vi.fn(() => disconnectGate.promise),
    });
    const replacementClients: Array<ReturnType<typeof asyncClient>> = [];

    vi.mocked(McpClient).mockImplementation(() => {
      if (vi.mocked(McpClient).mock.calls.length === 1) {
        return firstClient as unknown as McpClient;
      }
      const replacementClient = asyncClient();
      replacementClients.push(replacementClient);
      return replacementClient as unknown as McpClient;
    });
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
    });

    await discoverTestServer(manager);

    const firstRediscovery = discoverTestServer(manager);
    await Promise.resolve();

    const secondRediscovery = discoverTestServer(manager);
    const disconnectCallsBeforeResolve =
      firstClient.disconnect.mock.calls.length;

    disconnectGate.resolve();
    await Promise.all([firstRediscovery, secondRediscovery]);

    expect(disconnectCallsBeforeResolve).toBe(1);
    expect(vi.mocked(McpClient)).toHaveBeenCalledTimes(2);
    expect(replacementClients).toHaveLength(1);
    expect(replacementClients[0].connect).toHaveBeenCalledOnce();
    expect(replacementClients[0].discover).toHaveBeenCalledOnce();

    // Verify map was cleaned up: a third call should do real work,
    // not get coalesced into a stale promise.
    //
    // 日本語
    // Map が片付いたことを確認: 3 回目の呼び出しは古い Promise に合流（coalesce）せず、実際に処理を行うはず。
    await discoverTestServer(manager);

    expect(vi.mocked(McpClient)).toHaveBeenCalledTimes(3);
    expect(replacementClients).toHaveLength(2);
    expect(replacementClients[1].connect).toHaveBeenCalledOnce();
    expect(replacementClients[1].discover).toHaveBeenCalledOnce();
  });

  // 【補足】再発見で接続に失敗しても、ヘルスチェック用タイマーが復元される（自動再接続の対象から外れない）ことを確認する。
  it('should restore health checks after failed server rediscovery', async () => {
    vi.useFakeTimers();

    const firstClient = asyncClient();
    const failedClient = mkClient({
      connect: vi.fn().mockRejectedValue(new Error('transient failure')),
      disconnect: resolved(),
    });
    vi.mocked(McpClient)
      .mockReturnValueOnce(firstClient as unknown as McpClient)
      .mockReturnValueOnce(failedClient as unknown as McpClient);
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
      options: {
        healthConfig: {
          autoReconnect: true,
          checkIntervalMs: 10,
          maxConsecutiveFailures: 1,
          reconnectDelayMs: 10,
        },
      },
    });
    const timers = () => priv(manager, 'healthCheckTimers');

    try {
      await discoverTestServer(manager);
      expect(timers().has('test-server')).toBe(true);

      await discoverTestServer(manager);

      expect(failedClient.connect).toHaveBeenCalledOnce();
      expect(timers().has('test-server')).toBe(true);
    } finally {
      await manager.stop();
      vi.useRealTimers();
    }
  });

  // 【補足】ヘルスチェックのタイマーが unref されていて、プロセスの終了を妨げないことを確認する（issue #9944）。
  it('unrefs health-check timers so they never hold the event loop open (issue #9944)', async () => {
    // `qwen mcp reconnect` (and other short-lived Config consumers) call
    // `config.shutdown()` mid incremental pass; that pass's `finally`
    // re-arms health checks AFTER `stop()` cleared them. Ref'd intervals
    // hung the process forever: health monitoring is background
    // bookkeeping, so the timer must be unref'd. Real timers: fake timers do
    // not model `hasRef()` faithfully.
    //
    // 日本語
    // `qwen mcp reconnect`（や他の短命な Config 利用者）は、インクリメンタルパスの途中で
    // `config.shutdown()` を呼ぶ。そのパスの `finally` は `stop()` がヘルスチェックを消した後に再設定してしまう。
    // ref されたインターバルはプロセスを永遠に終了させなかった。ヘルス監視はバックグラウンドの付随処理なので、
    // タイマーは unref しておく必要がある。偽タイマーは `hasRef()` を正確に再現しないので実タイマーを使う。
    stubClient(asyncClient());
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
      options: {
        healthConfig: {
          autoReconnect: true,
          // Long interval: we only inspect the armed timer, never fire it.
          // 長い間隔: 設定されたタイマーを調べるだけで、発火はさせない。
          checkIntervalMs: 60_000,
          maxConsecutiveFailures: 3,
          reconnectDelayMs: 10,
        },
      },
    });

    try {
      await discoverTestServer(manager);
      const timer = priv<Map<string, NodeJS.Timeout>>(
        manager,
        'healthCheckTimers',
      ).get('test-server');
      expect(timer).toBeDefined();
      expect(timer?.hasRef()).toBe(false);
    } finally {
      await manager.stop();
    }
  });

  // 【補足】stop() を呼ぶと、実行中の発見処理の追跡（serverDiscoveryPromises）がクリアされることを確認する。
  it('should clear in-flight discovery tracking when stopping', async () => {
    const connectGate = deferred();
    stubClient(asyncClient({ connect: vi.fn(() => connectGate.promise) }));
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
    });
    const inFlight = () => priv(manager, 'serverDiscoveryPromises');

    const discovery = discoverTestServer(manager);
    await Promise.resolve();

    expect(inFlight().has('test-server')).toBe(true);

    await manager.stop();

    expect(inFlight().has('test-server')).toBe(false);

    connectGate.resolve();
    await discovery;
  });

  // 【補足】設定に存在しないサーバー名で発見を呼んでも何もしないことを確認する。
  it('should no-op when discovering an unknown server', async () => {
    stubClient(mkClient({ disconnect: resolved() }));
    const manager = mkManager({ config: mkConfig() });

    await manager.discoverMcpToolsForServer('unknown-server', {
      isTrustedFolder: () => true,
    } as unknown as Config);

    expect(vi.mocked(McpClient)).not.toHaveBeenCalled();
  });

  // 【補足】インクリメンタル発見でサーバーごとの discoveryTimeoutMs が効き、ハングしたサーバーで全体が止まらないことを確認する。
  it('discoverAllMcpToolsIncremental enforces a per-server discoveryTimeoutMs', async () => {
    // A stdio server whose `connect` hangs forever. The 50ms per-server
    // timeout should fire and surface as a swallowed error, leaving the
    // manager in COMPLETED state instead of stuck.
    //
    // 日本語
    // `connect` が永遠にハングする stdio サーバー。サーバーごとの 50ms タイムアウトが発火してエラーは
    // 握りつぶされ、マネージャーは止まったままにならず COMPLETED 状態になるはず。
    const hung = deferred();
    stubClient(asyncClient({ connect: vi.fn().mockReturnValue(hung.promise) }));
    const { config, manager } = managed(
      cfg(() => ({
        broken: { command: 'node', args: [], discoveryTimeoutMs: 50 },
      })),
    );

    const t0 = Date.now();
    await manager.discoverAllMcpToolsIncremental(config);
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeGreaterThanOrEqual(40);
    // Generous upper bound — the 50ms timeout should fire well within 2s
    // even on a heavily-loaded CI runner.
    //
    // 日本語
    // 余裕のある上限 — 負荷の高い CI ランナーでも、50ms のタイムアウトは 2 秒以内に十分発火するはず。
    expectWithinLatencyBudget(elapsed, 2000);
    // The state must settle even when every server times out, or the cli's
    // deferred-finalize path would hang forever.
    //
    // 日本語
    // すべてのサーバーがタイムアウトしても状態は決着しなければならない。さもないと CLI の
    // 遅延確定（deferred-finalize）処理が永遠に待ち続ける。
    expect(manager.getDiscoveryState()).toBe(MCPDiscoveryState.COMPLETED);

    // Cleanup the stuck connect so test doesn't leak a pending promise.
    // テストが保留中の Promise を漏らさないよう、止まっている connect を後始末する。
    hung.resolve();
  });

  // 【補足】最初の接続・発見の後に OAuth が必要と判明した場合、OAuth の調査（probe）と認証（authenticate）は
  // 発見タイムアウト（50ms）の外で実行され、その後に再接続・再発見することを確認する。
  // probe は 60ms かかるようにしてあり、もしタイムアウト内で実行されていればタイムアウトしてしまう。
  // order 配列で connect → discover → probe → authenticate → connect → discover の順序を検証する。
  it('runs automatic OAuth outside the discovery timeout before reconnecting', async () => {
    const order: string[] = [];
    const connect = vi.fn().mockImplementation(async () => {
      order.push('connect');
    });
    const discover = vi.fn().mockImplementation(async () => {
      order.push('discover');
    });
    stubClients(() =>
      mkClient({
        connect,
        discover,
        disconnect: resolved(),
      }),
    );
    const mcpClientModule = await import('./mcp-client.js');
    const authenticate = vi
      .spyOn(mcpClientModule, 'attemptAutomaticMcpOAuth')
      .mockImplementation(async () => {
        order.push('authenticate');
        return true;
      });
    const probe = vi
      .spyOn(mcpClientModule, 'probeMcpServerForOAuth')
      .mockImplementation(async () => {
        order.push('probe');
        await new Promise((resolve) => setTimeout(resolve, 60));
        return true;
      });
    const serverConfig = {
      httpUrl: 'https://example.com/mcp',
      discoveryTimeoutMs: 50,
    };
    const { config, manager } = managed(
      cfg(() => ({ oauth: serverConfig }), {
        isInteractive: () => true,
        isBrowserLaunchSuppressed: () => false,
      }),
    );

    await manager.discoverAllMcpToolsIncremental(config);

    expect(probe).toHaveBeenCalledWith('oauth', serverConfig);
    expect(authenticate).toHaveBeenCalledWith('oauth', serverConfig, true);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(order).toEqual([
      'connect',
      'discover',
      'probe',
      'authenticate',
      'connect',
      'discover',
    ]);
  });

  // 【補足】インクリメンタル発見で、無効化されたサーバーには接続しないことを確認する。
  it('discoverAllMcpToolsIncremental skips servers flagged as disabled', async () => {
    // PR-A regression guard: the incremental path iterated
    // `Object.entries(servers)` without consulting `isMcpServerDisabled`, so
    // an explicitly disabled server (e.g. `mcpServers.foo.disabled: true`)
    // still got connected and its tools registered. Mirrors
    // `discoverAllMcpTools`.
    //
    // 日本語
    // PR-A の回帰防止: インクリメンタル経路は `isMcpServerDisabled` を確認せずに `Object.entries(servers)`
    // を走査していたため、明示的に無効化したサーバー（例: `mcpServers.foo.disabled: true`）にも接続し、
    // ツールを登録してしまっていた。`discoverAllMcpTools` と同じ動作に揃える。
    const mockedMcpClient = stubClient(asyncClient());
    const { config, manager } = managed(
      mkConfig(
        () => ({
          enabled: { command: 'node', args: [] },
          disabled: { command: 'node', args: [] },
        }),
        { isMcpServerDisabled: (name: string) => name === 'disabled' },
      ),
    );

    await manager.discoverAllMcpToolsIncremental(config);

    // Only the enabled server drove a discover; the disabled one is skipped
    // before any connect attempt.
    //
    // 日本語
    // 有効なサーバーだけが discover を実行した。無効なサーバーは接続を試みる前にスキップされる。
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.discover).toHaveBeenCalledTimes(1);
  });

  // 【補足】セッション途中で無効化されたサーバーは、次のインクリメンタル発見で切断・ツール削除されることを確認する。
  it('discoverAllMcpToolsIncremental tears down enabled→disabled transitions', async () => {
    // Mid-session disable (`/mcp disable foo` or a settings edit): the
    // incremental path must disconnect the client, drop its tools, stop its
    // health check and remove its global status — otherwise the Footer pill
    // keeps counting it, its tools stay live, and the health loop keeps
    // probing a server the user told us to ignore.
    //
    // 日本語
    // セッション途中での無効化（`/mcp disable foo` や設定の編集）: インクリメンタル経路はクライアントを切断し、
    // ツールを削除し、ヘルスチェックを止め、グローバルな状態を消さなければならない。さもないと Footer の
    // 表示（pill）が数え続け、ツールは使えたままになり、ユーザーが無視するよう指示したサーバーを
    // ヘルスチェックのループが探り続けてしまう。
    const mockedMcpClient = stubClient(asyncClient());
    const removeMcpToolsByServer = vi.fn();
    let disabled = false;
    const { config, manager } = managed(
      mkConfig(() => ({ foo: { command: 'node', args: [] } }), {
        isMcpServerDisabled: (name: string) => name === 'foo' && disabled,
      }),
      {
        toolRegistry: { removeMcpToolsByServer } as unknown as ToolRegistry,
      },
    );

    // First pass: server enabled, gets connected.
    // 1 回目のパス: サーバーは有効で、接続される。
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Now disable mid-session and re-run incremental discovery.
    // セッション途中で無効化し、インクリメンタル発見を再実行する。
    disabled = true;
    await manager.discoverAllMcpToolsIncremental(config);

    // The previously-connected client is disconnected, its tools dropped.
    // 以前接続していたクライアントは切断され、ツールは削除される。
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(removeMcpToolsByServer).toHaveBeenCalledWith('foo');
    // No fresh connect: the disabled branch fires before serversToUpdate is
    // populated.
    //
    // 日本語
    // 新規接続はしない: serversToUpdate が作られる前に無効化の分岐が実行される。
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
  });

  // 【補足】接続中サーバーの設定（args）が変わったら、インクリメンタル発見で切断・再接続することを確認する。
  it('discoverAllMcpToolsIncremental reconnects a still-connected server when its config fingerprint changes', async () => {
    // Single-session parity with the pool path's `desiredIds` diff: editing
    // a live server's config (here `args`) must tear down and reconnect.
    // Without fingerprint tracking a connected server fell into the no-op
    // branch and kept running the old command/env/url.
    //
    // 日本語
    // プール経路の `desiredIds` 差分と同等の動作を単一セッションでも: 稼働中サーバーの設定
    // （ここでは `args`）を編集したら、切断して再接続しなければならない。フィンガープリント（設定の指紋）を
    // 追跡しないと、接続済みのサーバーは何もしない分岐に入り、古い command/env/url のまま動き続けていた。
    const mockedMcpClient = stubLiveClient();
    const spies = removalSpies();
    let args: string[] = [];
    const { config, manager } = managed(
      cfg(() => ({ foo: { command: 'node', args } }), spies.extra),
      { toolRegistry: spies.toolRegistry },
    );

    // First pass: connects and records the fingerprint of `args: []`.
    // 1 回目のパス: 接続し、`args: []` のフィンガープリントを記録する。
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Identical config → fingerprint unchanged → no churn.
    // 同一の設定 → フィンガープリント不変 → 再接続（churn）なし。
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Changed config → the still-connected server is disconnected and
    // reconnected.
    //
    // 日本語
    // 設定変更 → 接続中のサーバーを切断して再接続する。
    spies.tools.mockClear();
    spies.prompts.mockClear();
    spies.resources.mockClear();
    args = ['--flag'];
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
    // The OLD config's tools/prompts/resources MUST be purged before
    // rediscovery, so a changed server that drops/renames entries doesn't leave
    // stale ones registered against the now-closed client.
    //
    // 日本語
    // 古い設定のツール/プロンプト/リソースは再発見の前に必ず削除する。そうしないと、変更でエントリが
    // 減ったり名前が変わったりしたサーバーについて、閉じたクライアントに紐づく古いエントリが登録されたまま残る。
    expectRemoved(spies, 'foo');
  });

  // 【補足】トランスポートに関係しない発見フィルタ（includeTools）だけの変更でも再接続することを確認する。
  it('reconnects a still-connected server when only a discovery filter (includeTools) changes', async () => {
    // trust / includeTools / excludeTools are outside connectionIdOf
    // (transport identity) but are applied during discover() and baked into
    // the registered tools, so a change must reconnect — otherwise the edit
    // is ignored until a manual reconnect/restart.
    //
    // 日本語
    // trust / includeTools / excludeTools は connectionIdOf（トランスポートの識別）の対象外だが、
    // discover() の中で適用されて登録ツールに反映される。そのため変更時は再接続が必要
    // （さもないと手動で再接続/再起動するまで編集が無視される）。
    const mockedMcpClient = stubLiveClient();
    let includeTools: string[] | undefined = undefined;
    // command/args/env unchanged across passes → transport fingerprint stays
    // identical; only the per-session filter changes.
    //
    // 日本語
    // command/args/env はパス間で不変 → トランスポートのフィンガープリントは同一のまま。
    // 変わるのはセッションごとのフィルタだけ。
    const { config, manager } = managed(
      cfg(() => ({ foo: { command: 'node', includeTools } })),
    );

    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);

    // Identical config → no churn.
    // 同一の設定 → 再接続なし。
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Change ONLY includeTools — connectionIdOf is unchanged, but the
    // discovery-aware key differs → reconnect so discover() re-applies it.
    //
    // 日本語
    // includeTools だけを変更 — connectionIdOf は不変だが、発見処理を考慮したキーが異なる
    // → discover() で再適用するため再接続する。
    includeTools = ['allowed_tool'];
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
  });

  // 【補足】includeTools の重複や順序の違い・引数指定（'alpha(args)'）は正規化して同一とみなし再接続しないが、
  // alwaysLoadTools の変更では再接続することを確認する。
  it('normalizes duplicate filters but reconnects when alwaysLoadTools changes', async () => {
    const mockedMcpClient = stubLiveClient();
    let serverConfig = {
      command: 'node',
      includeTools: ['alpha(args)', 'alpha(args)', 'beta'],
      alwaysLoadTools: false,
    } as MCPServerConfig;
    const { config, manager } = managed(cfg(() => ({ foo: serverConfig })));

    await manager.discoverAllMcpToolsIncremental(config);
    serverConfig = {
      command: 'node',
      includeTools: ['beta', 'alpha'],
      alwaysLoadTools: false,
    } as MCPServerConfig;
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    serverConfig = { ...serverConfig, alwaysLoadTools: true };
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
  });

  // 【補足】includeTools が「未指定」から「空配列」に変わった場合は意味が異なる（全許可 → 全拒否）ので、再接続することを確認する。
  it('reconnects legacy discovery when includeTools changes from absent to empty', async () => {
    const mockedMcpClient = stubLiveClient();
    const settings: { includeTools?: string[] } = {};
    const { config, manager } = managed(
      cfg(() => ({
        foo: {
          command: 'node',
          includeTools: settings.includeTools,
        } as MCPServerConfig,
      })),
    );

    await manager.discoverAllMcpToolsIncremental(config);
    settings.includeTools = [];
    await manager.discoverAllMcpToolsIncremental(config);

    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
  });

  // 【補足】バルク経路で最初に接続したサーバーでも、後の設定変更で再接続されることを確認する。
  it('reconnects a server first connected via the bulk path when its config later changes', async () => {
    // Regression: the bulk `discoverAllMcpTools` path (legacy blocking boot +
    // extension reload) connected WITHOUT recording a fingerprint, so a later
    // incremental pass saw `undefined` on the still-connected server,
    // short-circuited the reconcile guard, and silently kept the stale
    // config. Both connect paths must record the fingerprint.
    //
    // 日本語
    // 回帰: バルク `discoverAllMcpTools` 経路（レガシーのブロッキング起動 + 拡張機能のリロード）は
    // フィンガープリントを記録せずに接続していた。そのため後のインクリメンタルパスでは接続中サーバーの値が
    // `undefined` に見え、差分反映のガードが短絡して古い設定を黙って使い続けていた。
    // 両方の接続経路でフィンガープリントを記録しなければならない。
    const mockedMcpClient = stubLiveClient();
    const spies = removalSpies();
    let args: string[] = [];
    const { config, manager } = managed(
      cfg(() => ({ foo: { command: 'node', args } }), spies.extra),
      { toolRegistry: spies.toolRegistry },
    );

    // First connect via the BULK path — the one that left the fingerprint
    // unset.
    //
    // 日本語
    // まずバルク経路で接続する — フィンガープリントを未設定のまま残していた経路。
    await manager.discoverAllMcpTools(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Edit in place + incremental reconcile: with the bulk path's fingerprint
    // the change is detected and the server torn down + reconnected; without
    // the fix connect stays at 1.
    //
    // 日本語
    // その場で編集 + インクリメンタル差分反映: バルク経路のフィンガープリントがあれば変更を検出して
    // 切断・再接続する。修正がなければ connect は 1 回のまま。
    args = ['--flag'];
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
    expectRemoved(spies, 'foo');
  });

  // 【補足】接続に失敗したサーバーの起動イベントは outcome: 'failed' で記録されることを確認する。
  it('discoverAllMcpToolsIncremental records `failed` outcome for swallowed connect errors', async () => {
    // `discoverMcpToolsForServerInternal` swallows connect/discover errors
    // (one broken server shouldn't bring down the others), so the incremental
    // try block resolved for failed servers too and recorded
    // `mcp_server_ready:<name>` with `outcome: 'ready'`. It now consults the
    // real status (DISCONNECTED after McpClient.connect's catch) and emits
    // `failed` — otherwise the startup profile claims success for every auth
    // error / crashed server.
    //
    // 日本語
    // `discoverMcpToolsForServerInternal` は connect/discover のエラーを握りつぶす（壊れたサーバー 1 つで
    // 他を巻き添えにしないため）。そのため失敗したサーバーでもインクリメンタルの try ブロックは resolve し、
    // `mcp_server_ready:<name>` を `outcome: 'ready'` で記録していた。現在は実際の状態
    // （McpClient.connect の catch 後は DISCONNECTED）を確認して `failed` を出す。さもないと起動プロファイルが
    // 認証エラーやクラッシュしたサーバーすべてを成功と報告してしまう。
    const events: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
    const startupEventSink = await import('../utils/startupEventSink.js');
    startupEventSink.setStartupEventSink((name, attrs) => {
      events.push({ name, attrs });
    });

    stubClient(
      asyncClient({
        connect: vi.fn().mockRejectedValue(new Error('auth failed')),
      }),
    );
    const { config, manager } = managed(
      cfg(() => ({ 'broken-auth': { command: 'node', args: [] } })),
    );
    await manager.discoverAllMcpToolsIncremental(config);

    // Cleanup the global sink so it doesn't leak into other tests.
    // 他のテストへ漏れないよう、グローバルなシンク（sink）を後始末する。
    startupEventSink.setStartupEventSink(null);

    const readyEvents = events.filter(
      (e) => e.name === 'mcp_server_ready:broken-auth',
    );
    expect(readyEvents).toHaveLength(1);
    expect(readyEvents[0].attrs?.['outcome']).toBe('failed');
    // No `mcp_first_tool_registered` either: that metric is user-facing
    // ("first MCP server became usable"), a failed server must not pollute it.
    //
    // 日本語
    // `mcp_first_tool_registered` も出ないこと: この指標は利用者向け（「最初の MCP サーバーが使えるようになった」）
    // なので、失敗したサーバーで汚してはならない。
    const firstToolEvents = events.filter(
      (e) => e.name === 'mcp_first_tool_registered',
    );
    expect(firstToolEvents).toHaveLength(0);
  });

  // 【補足】discoveryTimeoutMs の上書き値は下限 100ms・上限 300,000ms に丸められる（clamp）ことを確認する。
  it('discoveryTimeoutMs is clamped to a minimum and maximum', async () => {
    // A 0 or negative override fired the timeout on the next macrotask,
    // racing the connect() handshake; with no disconnect-on-timeout that was
    // a silent tool registration vector. The floor is 100ms.
    //
    // 日本語
    // 0 や負の値を上書き指定すると、タイムアウトが次のマクロタスクで発火して connect() のハンドシェイクと
    // 競合していた。タイムアウト時に切断しない実装だったので、これは気付かれずにツールが登録される経路になっていた。
    // 下限は 100ms。
    const { calls, spy } = spyTimeouts((ms) => ms ?? 0);
    stubClient(asyncClient());
    const { config, manager } = managed(
      cfg(() => ({
        zero: { command: 'node', args: [], discoveryTimeoutMs: 0 },
        negative: { command: 'node', args: [], discoveryTimeoutMs: -5 },
        huge: { command: 'node', args: [], discoveryTimeoutMs: 10_000_000 },
      })),
    );
    await manager.discoverAllMcpToolsIncremental(config);
    spy.mockRestore();

    // Look only for the values discoveryTimeoutFor produces: 100 (floor) and
    // 300_000 (ceiling). Other timers (test infra, vitest) may appear in
    // `calls`, but never both 100 AND 300000 by coincidence.
    //
    // 日本語
    // discoveryTimeoutFor が生成する値 100（下限）と 300_000（上限）だけを探す。他のタイマー（テスト基盤や vitest）
    // も `calls` に現れ得るが、偶然 100 と 300000 の両方が出ることはない。
    expect(calls).toContain(100);
    expect(calls).toContain(300_000);
    expect(calls).not.toContain(0);
    expect(calls).not.toContain(-5);
    expect(calls).not.toContain(10_000_000);
  });

  // 【補足】WebSocket（tcp）のサーバーもリモート扱いになり、既定タイムアウトが 5 秒になることを確認する。
  it('discoveryTimeoutFor treats websocket (tcp) transport as remote', async () => {
    // Remote-vs-stdio picks the 5s vs 30s default timeout. `tcp` is the
    // WebSocket field on MCPServerConfig — without it, hung WS handshakes
    // would block `waitForMcpReady()` for 30s instead of 5s.
    //
    // 日本語
    // リモートか stdio かで既定タイムアウトを 5 秒か 30 秒か選ぶ。`tcp` は MCPServerConfig の WebSocket 用
    // フィールド — これを考慮しないと、ハングした WS ハンドシェイクが `waitForMcpReady()` を 5 秒ではなく 30 秒止めてしまう。
    stubClient(
      asyncClient({
        connect: vi.fn().mockReturnValue(new Promise<void>(() => {})),
      }),
    );
    // Fire immediately to settle quickly without waiting 5s/30s.
    // 5 秒/30 秒待たずにすぐ決着させるため、タイマーは即時に発火させる。
    const { calls, spy } = spyTimeouts(() => 1);
    const { config, manager } = managed(
      cfg(() => ({ wsServer: { tcp: 'ws://example.test' } })),
    );
    await manager.discoverAllMcpToolsIncremental(config);
    spy.mockRestore();

    expect(calls).toContain(5_000);
    expect(calls).not.toContain(30_000);
  });

  // 【補足】発見タイムアウト時のプロセス後始末のテスト群。stdio サーバーはラッパー（npx など）経由で孫プロセスを
  // 起動することがあり、トランスポートを閉じるだけでは孫プロセスが残る。そのため子孫 PID を列挙して SIGTERM を送ってから切断する。
  describe('discovery timeout process cleanup', () => {
    beforeEach(() => {
      vi.mocked(listDescendantPids).mockClear();
      vi.mocked(sigtermPids).mockClear();
    });

    // 【補足】永遠に接続しない（タイムアウトする）クライアント。getTransportPid は stdio の子プロセス PID を返す（リモートなら undefined）。
    function makeTimedOutClient(rootPid?: number) {
      return asyncClient({
        connect: vi.fn(() => new Promise<void>(() => {})),
        getTransportPid: vi.fn(() => rootPid),
      });
    }

    // 【補足】そのクライアントで、指定サーバー設定のインクリメンタル発見を実行する（タイムアウトで終わる）。
    async function runTimedOutDiscovery(
      mockedMcpClient: ReturnType<typeof makeTimedOutClient>,
      serverConfig: MCPServerConfig,
    ): Promise<void> {
      stubClient(mockedMcpClient);
      const { config, manager } = managed(cfg(() => ({ slow: serverConfig })));
      await manager.discoverAllMcpToolsIncremental(config);
    }

    // 【補足】stdio では、子孫プロセス（201, 301）に SIGTERM を送ってから disconnect することを順序まで確認する。
    it('signals stdio wrapper descendants before disconnecting after timeout', async () => {
      const events: string[] = [];
      const mockedMcpClient = makeTimedOutClient(101);
      mockedMcpClient.disconnect.mockImplementationOnce(async () => {
        events.push('disconnect');
      });
      vi.mocked(listDescendantPids).mockResolvedValueOnce([201, 301]);
      vi.mocked(sigtermPids).mockImplementationOnce(() => {
        events.push('signal');
        return 2;
      });

      await runTimedOutDiscovery(mockedMcpClient, {
        command: 'node',
        args: [],
        discoveryTimeoutMs: 100,
      });

      expect(listDescendantPids).toHaveBeenCalledWith(101);
      expect(sigtermPids).toHaveBeenCalledWith([201, 301]);
      expect(events).toEqual(['signal', 'disconnect']);
    });

    // 【補足】リモート（HTTP）トランスポートでは PID 列挙をせず、切断だけ行うことを確認する。
    it('disconnects remote transports without enumerating pids', async () => {
      const mockedMcpClient = makeTimedOutClient();

      await runTimedOutDiscovery(mockedMcpClient, {
        httpUrl: 'https://example.test/mcp',
        discoveryTimeoutMs: 100,
      });

      expect(listDescendantPids).not.toHaveBeenCalled();
      expect(sigtermPids).not.toHaveBeenCalled();
      expect(mockedMcpClient.disconnect).toHaveBeenCalledOnce();
    });

    // 【補足】子孫プロセスが無ければシグナルは送らず、切断だけ行うことを確認する。
    it('skips signaling when a stdio transport has no descendants', async () => {
      const mockedMcpClient = makeTimedOutClient(101);

      await runTimedOutDiscovery(mockedMcpClient, {
        command: 'node',
        args: [],
        discoveryTimeoutMs: 100,
      });

      expect(listDescendantPids).toHaveBeenCalledWith(101);
      expect(sigtermPids).not.toHaveBeenCalled();
      expect(mockedMcpClient.disconnect).toHaveBeenCalledOnce();
    });

    // 【補足】子孫プロセスの列挙が失敗しても、切断は必ず行うことを確認する。
    it('still disconnects when descendant enumeration fails', async () => {
      const mockedMcpClient = makeTimedOutClient(101);
      vi.mocked(listDescendantPids).mockRejectedValueOnce(
        new Error('process table unavailable'),
      );

      await runTimedOutDiscovery(mockedMcpClient, {
        command: 'node',
        args: [],
        discoveryTimeoutMs: 100,
      });

      expect(listDescendantPids).toHaveBeenCalledWith(101);
      expect(sigtermPids).not.toHaveBeenCalled();
      expect(mockedMcpClient.disconnect).toHaveBeenCalledOnce();
    });
  });

  // 【補足】発見タイムアウト時にクライアントを切断し、競合で登録されたツールも削除することを確認する。
  it('runWithDiscoveryTimeout disconnects the client AND drops registered tools on timeout', async () => {
    // Before this fix the inner `discoverMcpToolsForServer` kept running
    // after the timeout; a late successful `client.discover()` registered
    // the server's tools into the live registry (a remote-exploitable silent
    // registration). Disconnecting aborts the handshake, but a
    // fire-and-forget `void disconnect()` doesn't help when `discover()`
    // already pumped tools in synchronously (the close lands a tick later),
    // so we (a) await the disconnect and (b) `removeMcpToolsByServer()` to
    // drop tools that slipped through the race window.
    //
    // 日本語
    // この修正以前は、タイムアウト後も内側の `discoverMcpToolsForServer` が動き続け、遅れて成功した
    // `client.discover()` がサーバーのツールを稼働中のレジストリへ登録してしまっていた（リモートから悪用可能な
    // 気付かれない登録）。切断すればハンドシェイクは中断されるが、`discover()` が既に同期的にツールを流し込んで
    // いた場合は投げっぱなしの `void disconnect()` では間に合わない（close は 1 tick 後に届く）。
    // そこで (a) 切断を await し、(b) `removeMcpToolsByServer()` で競合期間にすり抜けたツールを削除する。
    const hungConnect = deferred();
    const mockedMcpClient = stubClient(
      asyncClient({ connect: vi.fn().mockReturnValue(hungConnect.promise) }),
    );
    const removeMcpToolsByServer = vi.fn();
    const { config, manager } = managed(
      cfg(() => ({
        slow: { command: 'node', args: [], discoveryTimeoutMs: 100 },
      })),
      { toolRegistry: { removeMcpToolsByServer } as unknown as ToolRegistry },
    );

    await manager.discoverAllMcpToolsIncremental(config);

    // The timeout must have triggered the disconnect — that's what
    // aborts the connect() handshake so no tools land.
    //
    // 日本語
    // タイムアウトで切断が起きていなければならない — それが connect() のハンドシェイクを中断し、ツールが登録されないようにする。
    expect(mockedMcpClient.disconnect).toHaveBeenCalled();
    // And any tools that registered during the disconnect race window
    // must have been removed from the registry.
    //
    // 日本語
    // さらに、切断の競合期間に登録されたツールはレジストリから削除されていなければならない。
    expect(removeMcpToolsByServer).toHaveBeenCalledWith('slow');

    // Cleanup the hung promise to avoid leaking it across tests.
    // テスト間で漏れないよう、ハングした Promise を後始末する。
    hungConnect.resolve();
  });

  // 【補足】タイムアウトしたサーバーは clients とヘルスチェックから外され、自動再接続で復活しないことを確認する。
  it('runWithDiscoveryTimeout drops the client + stops health-check so the auto-reconnect loop cannot resurrect an intentionally timed-out server', async () => {
    // Round-7 regression: the timeout handler removed tools but left the
    // client in `this.clients` with its health-check timer. The internal
    // `finally` then ran `startHealthCheck`, which (with `autoReconnect`)
    // saw `status !== CONNECTED` for ~maxConsecutiveFailures intervals and
    // called `reconnectServer()` → `discoverMcpToolsForServer()` directly,
    // bypassing `runWithDiscoveryTimeout`: the slow server silently came back.
    //
    // 日本語
    // Round-7 の回帰: タイムアウト処理はツールを削除したが、クライアントをヘルスチェックのタイマーごと
    // `this.clients` に残していた。その後内部の `finally` が `startHealthCheck` を実行し、（`autoReconnect` 有効時）
    // 約 maxConsecutiveFailures 回の間隔で `status !== CONNECTED` を観測して、`reconnectServer()` →
    // `discoverMcpToolsForServer()` を直接呼んでいた。`runWithDiscoveryTimeout` を迂回するため、遅いサーバーが黙って復活していた。
    const hungConnect = deferred();
    stubClient(
      asyncClient({ connect: vi.fn().mockReturnValue(hungConnect.promise) }),
    );
    const { config, manager } = managed(
      cfg(() => ({
        slow: { command: 'node', args: [], discoveryTimeoutMs: 100 },
      })),
    );

    await manager.discoverAllMcpToolsIncremental(config);

    // The client entry must be gone — otherwise `performHealthCheck`
    // would observe it (and the disconnected status) every checkInterval.
    //
    // 日本語
    // クライアントのエントリは消えていなければならない — さもないと `performHealthCheck` が
    // checkInterval ごとにそれ（と切断状態）を観測してしまう。
    expect(priv(manager, 'clients').has('slow')).toBe(false);
    // And no health-check timer must remain for this server.
    // このサーバーのヘルスチェックタイマーも残っていてはならない。
    expect(priv(manager, 'healthCheckTimers').has('slow')).toBe(false);

    // Cleanup the hung promise to avoid leaking it across tests.
    // テスト間で漏れないよう、ハングした Promise を後始末する。
    hungConnect.resolve();
  });

  // 【補足】インクリメンタル発見は最初に IN_PROGRESS、最後に COMPLETED の状態で mcp-client-update を通知することを確認する。
  it('discoverAllMcpToolsIncremental emits the trailing mcp-client-update after COMPLETED', async () => {
    // Without the trailing emit, the cli's deferred-finalize subscriber
    // (which polls discoveryState on each `mcp-client-update`) would never
    // observe the terminal state. Regression-protect the emit ordering.
    //
    // 日本語
    // 末尾の通知がないと、CLI の遅延確定（deferred-finalize）の購読者（`mcp-client-update` ごとに
    // discoveryState を確認する）が最終状態を観測できない。通知順序の回帰を防ぐ。
    stubClient(asyncClient());
    const observedStatesAtEmit: MCPDiscoveryState[] = [];
    const events = {
      emit: vi.fn((eventName: string) => {
        if (eventName === 'mcp-client-update') {
          observedStatesAtEmit.push(manager.getDiscoveryState());
        }
        return true;
      }),
    } as unknown as import('node:events').EventEmitter;
    const { config, manager } = managed(
      cfg(() => ({ srv: { command: 'node', args: [] } })),
      { options: { eventEmitter: events } },
    );

    await manager.discoverAllMcpToolsIncremental(config);

    // Must include at least one COMPLETED-state emit at the tail.
    // 末尾に COMPLETED 状態での通知が少なくとも 1 つ含まれること。
    expect(observedStatesAtEmit.at(-1)).toBe(MCPDiscoveryState.COMPLETED);
    // And must have started with an IN_PROGRESS emit (so progress UI shows
    // the transition even when there are no servers to update).
    //
    // 日本語
    // また最初は IN_PROGRESS での通知であること（更新対象のサーバーがなくても、進捗 UI に遷移が表示されるように）。
    expect(observedStatesAtEmit[0]).toBe(MCPDiscoveryState.IN_PROGRESS);
  });
});

// Issue #4175 PR 14: MCP client guardrails (counter + slot reservation +
// budget enforcement). Kept in its own describe so the existing test
// suite stays untouched and a future revert of PR 14 drops a single
// contiguous block.
// 【補足】afterEach で予算関連の環境変数を消す（環境変数からの予算読み込みをテストするケースがあるため、他テストに漏らさない）。
//
// 日本語
// Issue #4175 PR 14: MCP クライアントのガードレール（カウンター + スロット予約 + 予算の強制）。
// 既存のテスト群に手を入れず、将来 PR 14 を差し戻す（revert）ときに連続した 1 ブロックを消すだけで済むよう、
// 独立した describe にしている。
describe('McpClientManager — PR 14 guardrails', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    delete process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
  });

  // 【補足】空のマネージャーでは、クライアント集計（総数・サブプロセス数・予約・拒否・トランスポート別）がすべて 0 であることを確認する。
  it('getMcpClientAccounting returns zero on an empty manager', async () => {
    const manager = new McpClientManager(cfg({}), {} as ToolRegistry);
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(0);
    expect(accounting.subprocessCount).toBe(0);
    expect(accounting.reservedSlots).toEqual([]);
    expect(accounting.refusedServerNames).toEqual([]);
    expect(accounting.byTransport).toEqual({
      stdio: 0,
      sse: 0,
      http: 0,
      websocket: 0,
      sdk: 0,
      unknown: 0,
    });
  });

  // 【補足】サーバー設定からトランスポート種別（stdio/http/sse/websocket/sdk/unknown）を正しく判定することを確認する。
  it('mcpTransportOf maps each transport family correctly', async () => {
    const srv = (overrides: Record<string, unknown>) =>
      overrides as unknown as MCPServerConfig;
    expect(mcpTransportOf(srv({ command: 'node' }))).toBe('stdio');
    expect(mcpTransportOf(srv({ httpUrl: 'http://x' }))).toBe('http');
    expect(mcpTransportOf(srv({ url: 'http://x' }))).toBe('sse');
    expect(mcpTransportOf(srv({ tcp: 'ws://x' }))).toBe('websocket');
    expect(mcpTransportOf(srv({}))).toBe('unknown');
    // SDK detection short-circuits: even with a placeholder command,
    // an SDK-marked server reports `sdk` (not `stdio`).
    //
    // 日本語
    // SDK の判定が優先される: プレースホルダーの command があっても、SDK として印付けされたサーバーは
    // （`stdio` ではなく）`sdk` と報告される。
    expect(mcpTransportOf(srv({ type: 'sdk', command: 'node' }))).toBe('sdk');
  });

  // 【補足】enforce モードでは予算を超えた接続を拒否することを確認する。
  it('enforce mode refuses connects past the budget', async () => {
    const created = stubConnectedClients();
    // 4 stdio servers, budget 2. enforce mode refuses 2.
    // stdio サーバー 4 つ、予算 2。enforce モードは 2 つを拒否する。
    const { manager } = await budgetPass(
      stdio('a', 'b', 'c', 'd'),
      2,
      'enforce',
    );
    expect(created).toHaveLength(2); // only 2 McpClient instances created （McpClient のインスタンスは 2 つしか作られない）
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(2);
    expect(accounting.byTransport.stdio).toBe(2);
    expect(accounting.subprocessCount).toBe(2);
    expect(accounting.reservedSlots.sort()).toEqual(['a', 'b']);
    expect(accounting.refusedServerNames.sort()).toEqual(['c', 'd']);
  });

  // 【補足】warn モードでは拒否せず、予算超過の予約も記録することを確認する。
  it('warn mode never refuses but tracks oversized reservations', async () => {
    const created = stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b', 'c'), 2, 'warn');
    // warn mode: all 3 connect; reservedSlots grows past budget; no refusals.
    // warn モード: 3 つとも接続し、reservedSlots は予算を超えて増え、拒否はない。
    expect(created).toHaveLength(3);
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(3);
    expect(accounting.reservedSlots.sort()).toEqual(['a', 'b', 'c']);
    expect(accounting.refusedServerNames).toEqual([]);
  });

  // 【補足】off モードではスロットを予約しないことを確認する。
  it('off mode does not reserve any slot', async () => {
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), undefined, 'off');
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(2);
    // `off` skips reservation altogether — operators see live count via
    // `total`, but reservedSlots stays empty.
    //
    // 日本語
    // `off` は予約自体を行わない — 運用者は `total` で稼働数を確認できるが、reservedSlots は空のまま。
    expect(accounting.reservedSlots).toEqual([]);
    expect(accounting.refusedServerNames).toEqual([]);
  });

  // 【補足】どのサーバーが拒否されるかは設定の宣言順で決まる（非決定的にならない）ことを確認する。
  it('refusal is deterministic by config-declaration order', async () => {
    const created = stubConnectedClients();
    // Insertion order: zulu, alpha, mike. Budget 2 → zulu+alpha survive.
    // 挿入順は zulu, alpha, mike。予算 2 → zulu と alpha が残る。
    const { manager } = await budgetPass(
      stdio('zulu', 'alpha', 'mike'),
      2,
      'enforce',
    );
    expect(created).toEqual(['zulu', 'alpha']);
    expect(refused(manager)).toEqual(['mike']);
  });

  // 【補足】拒否されたサーバー名の一覧は発見パスごとにリセットされることを確認する。
  it('discoverAllMcpTools resets lastRefusedServerNames each pass', async () => {
    stubConnectedClients();
    const { config, manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(refused(manager)).toEqual(['b']);

    // Second pass: stop()→clear→re-run. The reset happens at the start
    // of discoverAllMcpTools (see also stop() clearing reservedSlots).
    //
    // 日本語
    // 2 回目のパス: stop() → クリア → 再実行。リセットは discoverAllMcpTools の冒頭で起きる
    // （stop() が reservedSlots をクリアすることも参照）。
    await manager.discoverAllMcpTools(config);
    // Same outcome (still budget 1, still 2 servers), but the array
    // is fresh — not appended to.
    //
    // 日本語
    // 結果は同じ（予算 1、サーバー 2 つのまま）だが、配列は新しく作り直されている — 追記されていない。
    expect(refused(manager)).toEqual(['b']);
  });

  // 【補足】enforce で満杯のとき、未接続サーバーへの readResource は BudgetExhaustedError になることを確認する。
  it('readResource throws BudgetExhaustedError in enforce mode when full', async () => {
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    // `a` was reserved; `b` was refused. A `readResource('b', ...)` would
    // lazy-spawn — must throw rather than silently exceed the cap.
    //
    // 日本語
    // `a` は予約済み、`b` は拒否済み。`readResource('b', ...)` は遅延起動（lazy spawn）になるため、
    // 黙って上限を超えるのではなく例外を投げなければならない。
    await expect(manager.readResource('b', 'file:///x')).rejects.toBeInstanceOf(
      BudgetExhaustedError,
    );
  });

  // 【補足】disconnectServer でスロットが解放されることを確認する。
  it('disconnectServer releases the slot for re-use', async () => {
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(slots(manager)).toEqual(['a']);
    await manager.disconnectServer('a');
    // Slot released — accounting shows the configured set shrank.
    // スロットが解放された — 集計上、構成済みの集合が縮んでいる。
    expect(slots(manager)).toEqual([]);
  });

  // 【補足】コンストラクタで予算設定を渡さない場合は、環境変数 QWEN_SERVE_MCP_CLIENT_BUDGET / QWEN_SERVE_MCP_BUDGET_MODE から
  // 読み込むことを確認する。
  it('env var fallback resolves budget + mode when constructor omits opts', async () => {
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '7';
    process.env['QWEN_SERVE_MCP_BUDGET_MODE'] = 'enforce';
    const manager = mkManager({ config: cfg({}) });
    expect(manager.getMcpClientBudget()).toBe(7);
    expect(manager.getMcpBudgetMode()).toBe('enforce');
  });

  // 【補足】予算だけ環境変数で指定した場合、モードは warn になることを確認する。
  it('env var fallback defaults mode to warn when only budget is set', async () => {
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '5';
    // No mode env var. Resolved mode is `warn` (the safe default).
    // モードの環境変数は無い。解決されたモードは `warn`（安全な既定値）。
    const manager = mkManager({ config: cfg({}) });
    expect(manager.getMcpClientBudget()).toBe(5);
    expect(manager.getMcpBudgetMode()).toBe('warn');
  });

  // 【補足】0 以下の予算は無視され（undefined + off）、例外にはならないことを確認する。
  it('env var fallback rejects non-positive budgets silently', async () => {
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '-3';
    const manager = mkManager({ config: cfg({}) });
    // Invalid values fall through to `undefined` budget + `off` mode —
    // no enforcement, no boot-time crash. Validation lives in the CLI
    // flag handler (`packages/cli/src/commands/serve.ts`).
    //
    // 日本語
    // 不正な値は `undefined` の予算 + `off` モードになる — 強制もせず、起動時にクラッシュもしない。
    // 検証は CLI のフラグ処理（`packages/cli/src/commands/serve.ts`）で行う。
    expect(manager.getMcpClientBudget()).toBeUndefined();
    expect(manager.getMcpBudgetMode()).toBe('off');
  });

  // 【補足】無効化されたサーバーは予算スロットを消費しないことを確認する。
  it('disabled servers do not consume a budget slot', async () => {
    const created = stubConnectedClients();
    // `b` is disabled — must not even attempt to reserve. With budget=2,
    // `a` and `c` should both succeed (b is invisible to the gate, so it
    // doesn't consume a slot; the cap is enough for the remaining two).
    //
    // 日本語
    // `b` は無効 — 予約を試みることすらしてはならない。予算 2 なら `a` と `c` はどちらも成功するはず
    // （b はゲートから見えないのでスロットを消費せず、残り 2 つには上限で十分）。
    const { manager } = await budgetPass(stdio('a', 'b', 'c'), 2, 'enforce', {
      extra: { isMcpServerDisabled: (name: string) => name === 'b' },
    });
    expect(created.sort()).toEqual(['a', 'c']);
    expect(slots(manager).sort()).toEqual(['a', 'c']);
    expect(refused(manager)).toEqual([]);
  });

  // PR 14 fix (review #4247): regression tests for the four bypass /
  // ordering / staleness bugs the Codex + Copilot reviews caught.
  //
  // 日本語
  // PR 14 の修正（レビュー #4247）: Codex + Copilot のレビューで見つかった 4 つの迂回 / 順序 /
  // 古い状態（staleness）のバグに対する回帰テスト。
  it('single-server rediscovery respects the budget gate (review #1)', async () => {
    const created = stubConnectedClients();
    const { config, manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    // `b` was refused at startup. A manual `/mcp reconnect b` (via
    // `discoverMcpToolsForServer` → `...Internal`) bypassed the gate pre-fix
    // and exceeded the cap; now it must stay refused.
    //
    // 日本語
    // `b` は起動時に拒否された。手動の `/mcp reconnect b`（`discoverMcpToolsForServer` → `...Internal` 経由）は
    // 修正前はゲートを迂回して上限を超えていた。現在は拒否されたままでなければならない。
    expect(created).toEqual(['a']);
    expect(refused(manager)).toEqual(['b']);
    await manager.discoverMcpToolsForServer('b', config);
    expect(created).toEqual(['a']); // no new McpClient created （新しい McpClient は作られない）
    expect(slots(manager)).toEqual(['a']);
    expect(refused(manager)).toEqual(['b']);
  });

  it('disconnectServer-then-disable drops refusal tag (review #4)', async () => {
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(refused(manager)).toEqual(['b']);
    // An explicit operator disconnect of `b` drops it from the refusal log,
    // so a snapshot stops tagging the now-disabled server `budget_exhausted`.
    //
    // 日本語
    // 運用者が明示的に `b` を切断すると拒否ログから外れるので、スナップショットは無効化された
    // そのサーバーに `budget_exhausted` のタグを付けなくなる。
    await manager.disconnectServer('b');
    expect(refused(manager)).toEqual([]);
  });

  it('incremental discovery frees removed slots BEFORE reserving new ones (review #5)', async () => {
    stubConnectedClients();
    const mcpServers = stdio('a', 'b');
    const { config, manager } = await budgetPass(mcpServers, 2, 'enforce', {
      incremental: true,
    });
    expect(slots(manager).sort()).toEqual(['a', 'b']);

    // Swap b → c (still budget=2). Pre-fix order: `c` refused because
    // `b`'s slot was only freed after the new-server loop. Post-fix:
    // `b` removed first → reservedSlots={a} → `c` reserved.
    //
    // 日本語
    // b → c に入れ替え（予算は 2 のまま）。修正前の順序では、`b` のスロットが新規サーバーのループの後で
    // しか解放されなかったため `c` が拒否されていた。修正後: 先に `b` を削除 → reservedSlots={a} → `c` を予約。
    delete mcpServers['b'];
    mcpServers['c'] = { command: 'node' };
    await manager.discoverAllMcpToolsIncremental(config);
    expect(slots(manager).sort()).toEqual(['a', 'c']);
    expect(refused(manager)).toEqual([]);
  });

  it('buildBudgetCells deferred to acpAgent — manager off-mode returns no budget bookkeeping (review #2)', async () => {
    // Sibling check pinning the manager-side invariant: off-mode is pure
    // observability (empty `reservedSlots`, no `refusedServerNames`). The
    // empty-`budgets[]` assertion lives in the serve route test
    // (`server.test.ts`) since `acpAgent.buildBudgetCells` builds the cell.
    //
    // 日本語
    // マネージャー側の不変条件を固定する兄弟チェック: off モードは純粋な観測のみ（`reservedSlots` は空、
    // `refusedServerNames` も無し）。空の `budgets[]` のアサーションは serve のルートテスト（`server.test.ts`）にある
    // （セルを作るのは `acpAgent.buildBudgetCells` なので）。
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), undefined, 'off');
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(2);
    expect(accounting.reservedSlots).toEqual([]);
    expect(accounting.refusedServerNames).toEqual([]);
  });

  // Round 2 review fixes (PR #4247 wenshao Critical 2, Critical 3, Suggestion 4).
  // 第 2 ラウンドのレビュー修正（PR #4247 wenshao Critical 2、Critical 3、Suggestion 4）。
  it('connect() failure releases the reserved slot in discoverAllMcpTools (wenshao C2)', async () => {
    // Failing client: getStatus stays DISCONNECTED; connect() throws.
    // Pre-fix the slot stayed reserved → permanent leak under enforce
    // → second server couldn't claim a freed slot until full restart.
    //
    // 日本語
    // 失敗するクライアント: getStatus は DISCONNECTED のまま、connect() は例外を投げる。
    // 修正前はスロットが予約されたままになり → enforce 下で恒久的にリーク → 完全に再起動するまで
    // 2 つ目のサーバーが解放済みのスロットを取れなかった。
    let firstCall = true;
    stubClients(() => {
      if (firstCall) {
        firstCall = false;
        return asyncClient({
          connect: vi.fn().mockRejectedValue(new Error('boom')),
        });
      }
      return makeConnectedMcpClientMock();
    });
    // `a` will fail; `b` would be refused pre-fix.
    // `a` は失敗する。修正前なら `b` は拒否されていた。
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    // Servers are walked concurrently, so `b` may be reserved or refused
    // depending on whether its synchronous reserve check ran before `a`
    // released. What MUST hold: `a` released its slot and left no client
    // entry — the slot leak itself is gone.
    //
    // 日本語
    // サーバーは並行に処理されるので、`b` の同期的な予約チェックが `a` の解放より先に走ったかどうかで
    // `b` は予約されることも拒否されることもある。必ず成り立つべきなのは、`a` がスロットを解放し、
    // クライアントのエントリを残していないこと — スロットのリーク自体が無くなっていること。
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.reservedSlots).not.toContain('a');
    // No leaked client entry either:
    // クライアントのエントリも漏れていないこと:
    expect(priv(manager, 'clients').has('a')).toBe(false);
  });

  // 【補足】readResource の遅延接続で connect が失敗したら、スロットを解放した上でエラーを再送出することを確認する。
  it('connect() failure in readResource releases the slot AND re-throws (wenshao C3)', async () => {
    let getResourceCalled = false;
    stubClients(() =>
      asyncClient({
        // Stays disconnected → readResource code path forces a
        // `client.connect()` before `client.readResource(...)`.
        //
        // 日本語
        // 切断状態のまま → readResource の処理経路は `client.readResource(...)` の前に `client.connect()` を強制する。
        connect: vi.fn().mockRejectedValue(new Error('lazy connect boom')),
        readResource: vi.fn().mockImplementation(() => {
          getResourceCalled = true;
          return Promise.resolve({});
        }),
      }),
    );
    const manager = budgetManager(cfg(stdio('a')), 1, 'enforce');
    // No discovery yet → `a` not in clients → lazy spawn path.
    // まだ発見処理をしていない → `a` は clients に無い → 遅延起動の経路。
    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      'lazy connect boom',
    );
    // Slot must NOT leak — pre-fix one failed readResource permanently
    // burned a budget slot.
    //
    // 日本語
    // スロットが漏れてはならない — 修正前は readResource が 1 回失敗するだけで予算スロットを恒久的に消費していた。
    expect(slots(manager)).toEqual([]);
    expect(priv(manager, 'clients').has('a')).toBe(false);
    // And the readResource ext-method was never reached (we threw at connect).
    // また readResource の拡張メソッドには到達していない（connect の時点で例外を投げた）。
    expect(getResourceCalled).toBe(false);
  });

  // 【補足】readResource の遅延起動で最初に接続したサーバーも、後の設定変更で再接続されることを確認する。
  it('reconnects a server first connected via a readResource lazy spawn when its config later changes', async () => {
    // Regression: the lazy-connect path in `readResource` connected WITHOUT
    // recording a fingerprint, so a server first brought up by a resource
    // read hit the reconcile guard's `undefined` short-circuit and silently
    // ignored a later in-place config edit.
    //
    // 日本語
    // 回帰: `readResource` の遅延接続経路はフィンガープリントを記録せずに接続していた。そのため
    // リソース読み込みで最初に起動されたサーバーは差分反映ガードの `undefined` の短絡に引っかかり、
    // 後のその場での設定編集を黙って無視していた。
    let status: unknown = MCPServerStatus.DISCONNECTED;
    const mockedMcpClient = stubClient(
      asyncClient({
        connect: vi.fn().mockImplementation(async () => {
          status = MCPServerStatus.CONNECTED;
        }),
        getStatus: vi.fn(() => status),
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
      }),
    );
    const spies = removalSpies();
    let args: string[] = [];
    const { config, manager } = managed(
      cfg(() => ({ foo: { command: 'node', args } }), spies.extra),
      { toolRegistry: spies.toolRegistry },
    );

    // First bring the server up via a lazy resource read (not discovery).
    // まず（発見処理ではなく）遅延リソース読み込みでサーバーを起動する。
    await manager.readResource('foo', 'mcp://foo/doc');
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Edit in place + reconcile: the lazy spawn's fingerprint lets the
    // incremental pass detect the change and reconnect; without the fix
    // connect stays at 1.
    //
    // 日本語
    // その場で編集 + 差分反映: 遅延起動時のフィンガープリントがあればインクリメンタルパスが変更を検出して
    // 再接続する。修正がなければ connect は 1 回のまま。
    args = ['--flag'];
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
    expectRemoved(spies, 'foo');
  });

  // 【補足】予算なしで enforce を指定すると off に格下げされる（フェイルオープンを防ぐ）ことを確認する。
  it('readBudgetFromEnv downgrades enforce-without-budget to off (wenshao S4)', async () => {
    process.env['QWEN_SERVE_MCP_BUDGET_MODE'] = 'enforce';
    // No QWEN_SERVE_MCP_CLIENT_BUDGET — silently fail-open pre-fix:
    // `tryReserveSlot` returns 'reserved' when `clientBudget === undefined`,
    // so an "enforce" daemon would let unlimited servers through.
    //
    // 日本語
    // QWEN_SERVE_MCP_CLIENT_BUDGET が無い — 修正前は黙ってフェイルオープン（fail-open）していた:
    // `clientBudget === undefined` のとき `tryReserveSlot` は 'reserved' を返すので、
    // 「enforce」のデーモンでも無制限にサーバーを通してしまっていた。
    const manager = mkManager({ config: cfg({}) });
    expect(manager.getMcpClientBudget()).toBeUndefined();
    // Downgraded — not 'enforce' — because enforce requires a budget.
    // 格下げされる — 'enforce' ではない。enforce には予算が必要なため。
    expect(manager.getMcpBudgetMode()).toBe('off');
  });

  // Round 3 review fixes (PR #4247 wenshao second pass).
  // 第 3 ラウンドのレビュー修正（PR #4247 wenshao の 2 回目のレビュー）。
  it('readResource rejects disabled servers before checking budget (wenshao R3 #5)', async () => {
    stubConnectedClients();
    // Pre-fix the lazy spawn path bypassed `isMcpServerDisabled`,
    // so a disabled server could be resurrected by a resource read.
    //
    // 日本語
    // 修正前の遅延起動経路は `isMcpServerDisabled` を迂回していたため、無効化したサーバーが
    // リソース読み込みで復活し得た。
    const manager = mkManager({
      config: cfg(stdio('a'), {
        isMcpServerDisabled: (name: string) => name === 'a',
      }),
    });
    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      /'a' is disabled/,
    );
  });

  // 【補足】無効化チェックは予算チェックより先に行われることを確認する。
  it('readResource disabled gate fires BEFORE budget gate (wenshao R3 #5 precedence)', async () => {
    stubConnectedClients();
    // Budget-exhausted scenario + disabled target: the disabled error must
    // win over the budget error (matches the per-server cell precedence).
    //
    // 日本語
    // 予算超過の状況 + 無効化された対象: 予算エラーより無効化エラーが優先されなければならない
    // （サーバーごとのセルの優先順位と一致させる）。
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce', {
      extra: { isMcpServerDisabled: (name: string) => name === 'b' },
    });
    // Even though `b` would be budget-refused if not disabled, the
    // disabled gate must trip first.
    //
    // 日本語
    // `b` は無効でなければ予算で拒否されるはずだが、無効化のゲートが先に作動しなければならない。
    await expect(manager.readResource('b', 'file:///x')).rejects.toThrow(
      /'b' is disabled/,
    );
  });

  it('exports MCP_BUDGET_WARN_FRACTION constant (wenshao R3 #7)', async () => {
    // Pinned to 0.75 to match PR 10's slow_client_warning hysteresis
    // primer (eventBus.ts WARN_THRESHOLD_RATIO). PR 14b will introduce
    // the matching reset fraction (0.375) to complete the dual-threshold
    // pair; this test is a tripwire against accidental fraction drift.
    //
    // 日本語
    // PR 10 の slow_client_warning ヒステリシスの基準値（eventBus.ts の WARN_THRESHOLD_RATIO）に合わせて
    // 0.75 に固定。PR 14b で対になるリセット割合（0.375）を導入して二重閾値を完成させる。
    // このテストは割合がうっかり変わったことを検知する仕掛け（tripwire）。
    expect(MCP_BUDGET_WARN_FRACTION).toBe(0.75);
  });

  // Round 4 review fixes (PR #4247 wenshao R3-R4 zombie leak in internal path).
  // 【補足】単一サーバー発見で新規予約した後に connect が失敗したら、スロットを解放することを確認する。
  // 第 4 ラウンドのレビュー修正（PR #4247 wenshao R3-R4 内部経路でのゾンビ・リーク）。
  it('discoverMcpToolsForServer fresh-reserve connect-failure releases slot (wenshao R4 C2)', async () => {
    stubClients(() =>
      asyncClient({
        connect: vi.fn().mockRejectedValue(new Error('boom')),
      }),
    );
    const config = cfg(stdio('x'));
    const manager = budgetManager(config, 1, 'enforce');
    // `x` not previously reserved: this call freshly reserves, then
    // connect() throws. Pre-fix the slot leaked permanently under enforce,
    // blocking any later server in `clients.size=1`.
    //
    // 日本語
    // `x` は事前に予約されていない: この呼び出しで新規に予約し、その後 connect() が例外を投げる。
    // 修正前は enforce 下でスロットが恒久的に漏れ、`clients.size=1` で後続のサーバーをすべて塞いでいた。
    await manager.discoverMcpToolsForServer('x', config);
    expect(slots(manager)).toEqual([]);
    expect(priv(manager, 'clients').has('x')).toBe(false);
  });

  // R8 #4 (line 1221): the `freshReservations` Set distinguishes
  // fresh-reservation timeouts (release) from `'already_held'` reconnect
  // timeouts (keep slot). Covered by code inspection + the R5
  // release-on-fresh test below: a dedicated already_held timeout test
  // needs either the health-monitor flow end-to-end (autoReconnect timers
  // interleaved with fake timers, which interferes with the sibling R5
  // test) or piercing the private `runWithDiscoveryTimeout`. An integration
  // test in a separate file can add that variant without the interleave.
  // 【補足】発見タイムアウト時に予算スロットも解放されることを確認する（偽タイマーで 31 秒進める）。
  //
  // 日本語
  // R8 #4（1221 行目）: `freshReservations` Set は、新規予約のタイムアウト（解放する）と
  // `'already_held'` の再接続タイムアウト（スロットを保持する）を区別する。コードの目視確認と下の R5 の
  // 「新規予約なら解放」テストでカバーしている。already_held のタイムアウト専用テストを書くには、
  // ヘルス監視の流れを端から端まで動かす（autoReconnect のタイマーが偽タイマーと絡み、兄弟の R5 テストに干渉する）か、
  // private の `runWithDiscoveryTimeout` に直接触る必要がある。その変種は別ファイルの統合テストなら絡みなく追加できる。
  it('runWithDiscoveryTimeout timeout handler releases the budget slot (wenshao R5 line 956)', async () => {
    vi.useFakeTimers();
    // McpClient.connect never resolves → timeout fires.
    // McpClient.connect は決して resolve しない → タイムアウトが発火する。
    stubClients(() =>
      mkClient({
        connect: vi.fn(() => new Promise(() => {})),
        disconnect: resolved(),
      }),
    );
    const config = cfg(stdio('a'));
    const manager = mkManager({
      config,
      options: {
        healthConfig: {
          autoReconnect: false,
          checkIntervalMs: 100,
          maxConsecutiveFailures: 1,
          reconnectDelayMs: 100,
        },
        budgetConfig: { clientBudget: 2, budgetMode: 'enforce' },
      },
    });
    const discoveryPromise = manager.discoverAllMcpToolsIncremental(config);
    // Advance past the stdio default discovery timeout (30s).
    // stdio の既定の発見タイムアウト（30 秒）を超えるまで時間を進める。
    await vi.advanceTimersByTimeAsync(31_000);
    await discoveryPromise;
    // Pre-fix the timeout cleaned up clients but not reservedSlots,
    // permanently consuming a budget slot.
    //
    // 日本語
    // 修正前は、タイムアウト時に clients は片付けたが reservedSlots は片付けず、予算スロットを恒久的に消費していた。
    expect(slots(manager)).toEqual([]);
    vi.useRealTimers();
  });

  it('incremental discovery still refuses past the cap after R6 pre-reservation removal (wenshao R6 line 956)', async () => {
    // Round 6 removed the duplicate pre-reservation in
    // discoverAllMcpToolsIncremental — refusal now happens INSIDE
    // discoverMcpToolsForServerInternal's tryReserveSlot. Verify
    // the observable refusal behavior is unchanged from the outside.
    //
    // 日本語
    // Round 6 で discoverAllMcpToolsIncremental 内の重複した事前予約を削除した — 拒否は現在
    // discoverMcpToolsForServerInternal の tryReserveSlot の中で起きる。外から観測できる拒否の振る舞いが
    // 変わっていないことを確認する。
    const created = stubConnectedClients();
    const { manager } = await budgetPass(
      stdio('first', 'second', 'third'),
      2,
      'enforce',
      { incremental: true },
    );
    // First two declared servers fit; third refused. Declaration-order
    // determinism holds: the inner tryReserveSlot runs in the same
    // serversToUpdate order the outer walk produced.
    //
    // 日本語
    // 宣言順で最初の 2 つは収まり、3 つ目は拒否される。宣言順による決定性は保たれる: 内側の tryReserveSlot は
    // 外側の走査が作ったのと同じ serversToUpdate の順で実行される。
    expect(created).toEqual(['first', 'second']);
    expect(slots(manager).sort()).toEqual(['first', 'second']);
    expect(refused(manager)).toEqual(['third']);
  });

  // 【補足】拒否されたサーバーが readResource で後から接続できた場合、拒否一覧から外れることを確認する。
  it('readResource late re-reserve clears stale refused entry (wenshao R5 line 1268)', async () => {
    // discoverAllMcpTools refuses `b` (budget=1); disconnecting `a` frees the
    // slot, readResource('b') succeeds and must drop `b` from
    // lastRefusedServerNames (pre-fix the snapshot kept reporting
    // `disabledReason: 'budget'` even after it connected).
    //
    // 日本語
    // discoverAllMcpTools は `b` を拒否する（予算 1）。`a` を切断するとスロットが空き、readResource('b') が
    // 成功し、`b` を lastRefusedServerNames から外さなければならない（修正前は接続後もスナップショットが
    // `disabledReason: 'budget'` を報告し続けていた）。
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(refused(manager)).toEqual(['b']);
    // Free a slot.
    // スロットを 1 つ空ける。
    await manager.disconnectServer('a');
    // Lazy spawn b — should now succeed (slot available).
    // b を遅延起動 — 今度は成功するはず（スロットが空いている）。
    await manager.readResource('b', 'file:///x');
    // Stale refusal entry must be cleared.
    // 古い拒否エントリは消えていなければならない。
    expect(refused(manager)).toEqual([]);
    expect(slots(manager)).toEqual(['b']);
  });

  // 【補足】拒否されたサーバーが単一サーバー発見で後から接続できた場合、拒否一覧から外れることを確認する。
  it('discoverMcpToolsForServer clears stale refused entry on success (wenshao R7 #1 line 612)', async () => {
    // Critical: a previously-refused server that connects later (e.g. /mcp
    // reconnect after another server frees a slot) left a stale entry in
    // lastRefusedServerNames, so the snapshot reported
    // `disabledReason: 'budget'` for a CONNECTED server until the next pass.
    //
    // 日本語
    // 重大: 以前拒否されたサーバーが後で接続した場合（例: 別サーバーがスロットを空けた後の /mcp reconnect）、
    // lastRefusedServerNames に古いエントリが残り、次のパスまで CONNECTED のサーバーについてスナップショットが
    // `disabledReason: 'budget'` を報告していた。
    stubConnectedClients();
    const { config, manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(refused(manager)).toEqual(['b']);
    // Free a slot.
    // スロットを 1 つ空ける。
    await manager.disconnectServer('a');
    // Manual /mcp reconnect path exercises discoverMcpToolsForServer.
    // 手動の /mcp reconnect の経路は discoverMcpToolsForServer を通る。
    await manager.discoverMcpToolsForServer('b', config);
    // The successful late connect must clear the stale refusal entry.
    // 遅れて接続に成功したら、古い拒否エントリを消さなければならない。
    expect(refused(manager)).toEqual([]);
    expect(slots(manager)).toEqual(['b']);
  });

  // 【補足】単一サーバー発見（内部処理）でも、無効化されたサーバーには接続しないことを確認する。
  it('discoverMcpToolsForServerInternal rejects disabled servers (wenshao R7 #2 line 528)', async () => {
    // Reachable from /mcp reconnect, OAuth re-discovery, and health
    // monitor reconnect. Pre-fix none of these paths checked the
    // disabled flag, so a disabled server could be resurrected.
    //
    // 日本語
    // /mcp reconnect、OAuth 後の再発見、ヘルス監視の再接続から到達し得る。修正前はどの経路も無効化フラグを
    // 確認しなかったため、無効化したサーバーが復活し得た。
    const created = stubConnectedClients();
    const { config, manager } = managed(
      cfg(stdio('a'), { isMcpServerDisabled: (name: string) => name === 'a' }),
    );
    await manager.discoverMcpToolsForServer('a', config);
    expect(created).toHaveLength(0);
  });

  // 【補足】単一サーバー発見でも、承認待ちのサーバーには接続しないことを確認する。
  it('discoverMcpToolsForServerInternal rejects pending-approval servers', async () => {
    const created = stubConnectedClients();
    const config = cfg(stdio('a'), {
      isMcpServerPendingApproval: (name: string) => name === 'a',
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);

    await manager.discoverMcpToolsForServer('a', config);

    expect(created).toHaveLength(0);
  });

  // 【補足】connect 成功後に discover が失敗したら、切断してからクライアントを捨て、スロットも解放することを確認する。
  it('discoverMcpToolsForServerInternal disconnects on discover() failure (wenshao R7 #3 line 634)', async () => {
    // Pre-fix: `connect()` succeeds + `discover()` throws → catch
    // deletes the client from the map without calling
    // `disconnect()`, leaking the stdio child.
    //
    // 日本語
    // 修正前: `connect()` 成功 + `discover()` が例外 → catch が `disconnect()` を呼ばずにクライアントを
    // Map から消し、stdio の子プロセスが漏れていた。
    const disconnect = resolved();
    stubClients(() =>
      mkClient({
        connect: resolved(),
        discover: vi.fn().mockRejectedValue(new Error('discover failed')),
        disconnect,
      }),
    );
    const config = cfg(stdio('x'));
    const manager = budgetManager(config, 1, 'enforce');
    await manager.discoverMcpToolsForServer('x', config);
    // Slot released on weReservedSlot+catch path AND the transport
    // was closed before dropping the client reference.
    //
    // 日本語
    // weReservedSlot + catch の経路でスロットが解放され、かつクライアント参照を捨てる前にトランスポートが閉じられた。
    expect(slots(manager)).toEqual([]);
    expect(disconnect.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  // 【補足】環境変数の予算値が不正（'abc'）なら無視し、stderr に警告を出すことを確認する。
  // process.stderr.write をスパイして出力内容を検査する。
  it('readBudgetFromEnv emits stderr warning on invalid budget value (wenshao R7 #6 line 191)', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = 'abc';
    try {
      const manager = mkManager({ config: cfg({}) });
      expect(manager.getMcpClientBudget()).toBeUndefined();
      // Operator-visible breadcrumb landed on stderr.
      // 運用者が気付ける手がかり（breadcrumb）が stderr に出力された。
      const calls = writeSpy.mock.calls.map((c) => String(c[0]));
      expect(
        calls.some(
          (s) =>
            s.includes('ignoring invalid QWEN_SERVE_MCP_CLIENT_BUDGET') &&
            s.includes("'abc'"),
        ),
      ).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  });

  // 【補足】16 進・指数表記・小数は予算として受け付けず、普通の 10 進整数だけ受け付けることを確認する。
  it('readBudgetFromEnv rejects non-decimal budget values (hex / scientific / float)', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      for (const bad of ['0x10', '1e2', '1.0']) {
        process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = bad;
        const manager = mkManager({ config: cfg({}) });
        // Pre-fix Number('0x10')=16 / Number('1e2')=100 slipped through as a budget.
        // 修正前は Number('0x10')=16 / Number('1e2')=100 が予算としてすり抜けていた。
        expect(manager.getMcpClientBudget()).toBeUndefined();
      }
      // a plain decimal integer is still accepted.
      // 普通の 10 進整数は引き続き受け付ける。
      process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '16';
      const ok = mkManager({ config: cfg({}) });
      expect(ok.getMcpClientBudget()).toBe(16);
    } finally {
      writeSpy.mockRestore();
      delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    }
  });

  // 【補足】接続済みのサーバーが後から無効化された場合、readResource は拒否されることを確認する。
  it('readResource rejects existing-but-now-disabled servers (wenshao R7 #5 line 1342)', async () => {
    // Pre-fix a server connected before an operator disable (settings reload
    // mid-session) kept serving resource reads via its CONNECTED client
    // until the next incremental pass called removeServer.
    //
    // 日本語
    // 修正前は、運用者が無効化する前（セッション途中の設定再読み込み）に接続していたサーバーは、
    // 次のインクリメンタルパスが removeServer を呼ぶまで、CONNECTED のクライアント経由でリソース読み込みに応じ続けていた。
    stubConnectedClients();
    let disabled = false;
    const { config, manager } = managed(
      cfg(stdio('a'), {
        isMcpServerDisabled: (name: string) => name === 'a' && disabled,
      }),
    );
    // First connect while NOT disabled.
    // まず無効化されていない状態で接続する。
    await manager.discoverAllMcpTools(config);
    // Now operator disables 'a' mid-session.
    // 運用者がセッション途中で 'a' を無効化する。
    disabled = true;
    // readResource on the EXISTING (still CONNECTED) client must
    // reject — pre-fix this would have proceeded to client.readResource.
    //
    // 日本語
    // 既存の（まだ CONNECTED の）クライアントへの readResource は拒否されなければならない —
    // 修正前は client.readResource まで進んでいた。
    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      /'a' is disabled/,
    );
  });

  // 【補足】接続済みのサーバーが後から承認待ちになった場合、readResource は拒否されることを確認する。
  it('readResource rejects existing-but-now-pending servers', async () => {
    stubConnectedClients();
    let pending = false;
    const config = cfg(stdio('a'), {
      isMcpServerPendingApproval: (name: string) => name === 'a' && pending,
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);
    await manager.discoverAllMcpTools(config);

    pending = true;

    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      /'a' is pending approval/,
    );
  });

  // 【補足】承認待ちのサーバーには readResource の遅延起動でも接続しないことを確認する。
  it('readResource lazy spawn rejects pending-approval servers', async () => {
    const created = stubConnectedClients();
    const config = cfg(stdio('a'), {
      isMcpServerPendingApproval: (name: string) => name === 'a',
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);

    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      /'a' is pending approval/,
    );
    expect(created).toHaveLength(0);
  });

  // 【補足】readResource の遅延起動で connect が失敗したら、切断してスロットも解放することを確認する。
  it('readResource lazy spawn disconnects on connect() failure (wenshao R9 #2 line 1534)', async () => {
    // Mirror of the discovery-side R7 #3 / R8 #1 fixes, but for
    // the readResource lazy-spawn path. Pre-fix: connect()
    // partially established transport then threw → catch deleted
    // client without disconnect() → stdio child / socket leaked.
    //
    // 日本語
    // 発見側の R7 #3 / R8 #1 修正と同じことを readResource の遅延起動経路にも行う。修正前: connect() が
    // トランスポートを途中まで確立してから例外 → catch が disconnect() せずにクライアントを消す →
    // stdio の子プロセス / ソケットが漏れていた。
    const disconnect = resolved();
    stubClients(() =>
      mkClient({
        connect: vi.fn().mockRejectedValue(new Error('mid-handshake failure')),
        disconnect,
        readResource: vi.fn(),
      }),
    );
    const manager = budgetManager(cfg(stdio('x')), 1, 'enforce');
    await expect(manager.readResource('x', 'file:///a')).rejects.toThrow(
      /mid-handshake failure/,
    );
    expect(disconnect.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(slots(manager)).toEqual([]);
  });

  // 【補足】予算なし enforce の格下げ時に stderr へ手がかりのメッセージを出すことを確認する。
  it('readBudgetFromEnv emits stderr breadcrumb on enforce-no-budget downgrade (wenshao R9 #7)', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env['QWEN_SERVE_MCP_BUDGET_MODE'] = 'enforce';
    // No budget → downgrade fires
    // 予算なし → 格下げが起きる
    try {
      const manager = mkManager({ config: cfg({}) });
      expect(manager.getMcpBudgetMode()).toBe('off');
      const calls = writeSpy.mock.calls.map((c) => String(c[0]));
      expect(
        calls.some(
          (s) =>
            s.includes('QWEN_SERVE_MCP_BUDGET_MODE=enforce') &&
            s.includes('downgrading to off'),
        ),
      ).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  });

  // 【補足】バルク発見で discover が失敗したら、切断してスロットも解放することを確認する。
  it('discoverAllMcpTools disconnects on discover() failure (wenshao R8 #1 line 532)', async () => {
    // Bulk-path mirror of R7 #3 (per-server path). Pre-fix: connect()
    // success + discover() throw → catch dropped the client without
    // disconnect() → stdio child / WebSocket / HTTP socket leaked for the
    // daemon's lifetime (stop() can't see the removed entry).
    //
    // 日本語
    // R7 #3（サーバー単位の経路）のバルク経路版。修正前: connect() 成功 + discover() が例外 → catch が
    // disconnect() せずにクライアントを捨てる → stdio の子プロセス / WebSocket / HTTP ソケットがデーモンの
    // 生存期間中漏れていた（削除済みのエントリは stop() から見えない）。
    const disconnect = resolved();
    stubClients(() =>
      mkClient({
        connect: resolved(),
        discover: vi.fn().mockRejectedValue(new Error('discover failed')),
        disconnect,
      }),
    );
    const { manager } = await budgetPass(stdio('a'), 1, 'enforce');
    // Transport closed before client reference dropped + slot released.
    // クライアント参照を捨てる前にトランスポートが閉じられ、スロットも解放された。
    expect(disconnect.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(slots(manager)).toEqual([]);
  });

  // 【補足】予算なしの warn も off に格下げされることを確認する。
  it('readBudgetFromEnv downgrades warn-without-budget to off (wenshao R8 #2)', async () => {
    process.env['QWEN_SERVE_MCP_BUDGET_MODE'] = 'warn';
    // No budget — pre-fix this passed through with mode='warn',
    // reaching emitBudgetTelemetry with clientBudget=undefined.
    //
    // 日本語
    // 予算なし — 修正前は mode='warn' のまま通過し、clientBudget=undefined で emitBudgetTelemetry に到達していた。
    const manager = mkManager({ config: cfg({}) });
    expect(manager.getMcpClientBudget()).toBeUndefined();
    expect(manager.getMcpBudgetMode()).toBe('off');
  });

  // 【補足】コンストラクタに直接予算なし enforce を渡しても off に格下げされることを確認する。
  it('constructor downgrades enforce-without-budget when budgetConfig passed directly (wenshao R8 #5)', async () => {
    // Direct-budgetConfig path is test-/embedded-only — production callers
    // (CLI, runQwenServe, env-var fallback) all validate upfront. Defense in
    // depth: the ctor mirrors the env-var downgrade so a caller that bypasses
    // validation can't silently fail-open. Invalid combination: enforce
    // without a budget.
    //
    // 日本語
    // budgetConfig を直接渡す経路はテスト/組み込み専用 — 本番の呼び出し元（CLI、runQwenServe、
    // 環境変数フォールバック）はすべて事前に検証している。多層防御（defense in depth）として、検証を迂回した
    // 呼び出し元が黙ってフェイルオープンしないよう、コンストラクタでも環境変数と同じ格下げを行う。
    // 不正な組み合わせ: 予算なしの enforce。
    const manager = budgetManager(cfg({}), undefined, 'enforce');
    // Downgraded to off so tryReserveSlot doesn't masquerade as enforce.
    // tryReserveSlot が enforce のふりをしないよう off に格下げされる。
    expect(manager.getMcpBudgetMode()).toBe('off');
  });

  // 【補足】既に予約済みのサーバーの再接続が失敗しても、スロットは保持されることを確認する。
  it('discoverMcpToolsForServer reconnect-attempt connect-failure KEEPS slot (wenshao R4 C2 already_held)', async () => {
    // Unlike the fresh-reserve case, the slot here is already held (a prior
    // successful connect in discoverAllMcpTools). A failed reconnect must
    // NOT release it — a stable server that just hiccupped keeps its
    // capacity reservation for the health-monitor retry loop.
    //
    // 日本語
    // 新規予約のケースと違い、ここでのスロットは既に保持されている（以前 discoverAllMcpTools で接続に成功）。
    // 再接続の失敗でスロットを解放してはならない — 一時的に不調なだけの安定したサーバーは、ヘルス監視の
    // リトライループのために容量の予約を保持し続ける。
    let connectThrows = false;
    stubClients(() =>
      asyncClient({
        connect: vi.fn().mockImplementation(async () => {
          if (connectThrows) throw new Error('reconnect boom');
        }),
        // 【補足】getStatus は接続失敗前なら 'CONNECTED' を返す（代入式の値を返す少し変則的な書き方で、
        // `.val` への代入自体に意味はない【推測】）。失敗後は undefined を返す。
        getStatus: vi.fn(() =>
          connectThrows
            ? undefined
            : ((vi.mocked as unknown as { val: unknown }).val =
                'CONNECTED' as unknown),
        ),
      }),
    );
    // First pass: a connects successfully, slot reserved.
    // 1 回目のパス: a は接続に成功し、スロットを予約する。
    const { config, manager } = await budgetPass(stdio('a'), 1, 'enforce');
    expect(slots(manager)).toEqual(['a']);
    // Health-monitor reconnect against a flaky server: tryReserveSlot →
    // 'already_held' (slot stays) → existing client.disconnect() (slot
    // stays) → new client.connect() throws → weReservedSlot=false, so the
    // slot is NOT released.
    //
    // 日本語
    // 不安定なサーバーへのヘルス監視による再接続: tryReserveSlot → 'already_held'（スロットは保持）→
    // 既存の client.disconnect()（スロットは保持）→ 新しい client.connect() が例外 → weReservedSlot=false なので
    // スロットは解放されない。
    connectThrows = true;
    await manager.discoverMcpToolsForServer('a', config);
    expect(slots(manager)).toEqual(['a']);
  });
});

// Issue #4175 PR 14b: push events + hysteresis state machine. Kept in its own
// describe so a future revert of PR 14b drops a single contiguous block.
// Mirrors PR 14's testing style (mocked `McpClient`, file-level config and
// budget helpers).
// 【補足】予算イベント（budget_warning: 使用率が 75% を越えた警告、refused_batch: 予算超過で拒否したサーバーの一覧）の
// 通知タイミングを検証するテスト群。ヒステリシスとは「75% 以上で警告し、37.5% 未満に下がるまで再警告しない」
// ことで、閾値付近の増減で警告が連発するのを防ぐ仕組み。
//
// 日本語
// Issue #4175 PR 14b: プッシュ通知イベント + ヒステリシス（hysteresis）の状態機械。将来 PR 14b を差し戻す際に
// 連続した 1 ブロックを消すだけで済むよう、独立した describe にしている。PR 14 のテストの書き方
// （モック化した `McpClient`、ファイル共通の config と予算ヘルパー）を踏襲する。
describe('McpClientManager — PR 14b push events + hysteresis', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    delete process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
  });

  /** Connected stubs, then `budgetPass` with an `onBudgetEvent` sink. （接続済みスタブを用意してから、`onBudgetEvent` の受け口付きで `budgetPass` を実行する） */
  async function eventPass(
    servers: Servers,
    clientBudget: number | undefined,
    budgetMode: McpBudgetMode,
    incremental = false,
  ) {
    stubConnectedClients();
    const events: unknown[] = [];
    const pass = await budgetPass(servers, clientBudget, budgetMode, {
      events,
      incremental,
    });
    return { events, ...pass };
  }

  // 【補足】再武装の閾値 MCP_BUDGET_REARM_FRACTION が 0.375 であることを固定する。
  it('exports MCP_BUDGET_REARM_FRACTION = 0.375', async () => {
    expect(MCP_BUDGET_REARM_FRACTION).toBe(0.375);
  });

  // 【補足】使用率が初めて 75% を上向きに越えたとき、budget_warning が 1 回だけ発火することを確認する。
  it('budget_warning fires once on first 75% upward crossing', async () => {
    // 4-server config, budget 4, ratio after pass = 4/4 = 1.0 ≥ 0.75
    // → exactly one warning fires.
    //
    // 日本語
    // サーバー 4 つ、予算 4、パス後の比率 = 4/4 = 1.0 ≥ 0.75 → 警告はちょうど 1 回発火する。
    const { events } = await eventPass(stdio('a', 'b', 'c', 'd'), 4, 'warn');
    const warnings = ofKind(events, 'budget_warning');
    expect(warnings).toHaveLength(1);
    // PR 14b fix #4 (codex review round 1): hysteresis fires inline on the
    // upward crossing, so the payload reflects the moment the ratio first
    // hits 0.75 — `reservedCount: 3` (3 of 4). Pre-fix the standalone
    // end-of-pass `evaluateBudgetState` ran after every reservation and
    // reported the post-stabilization `reservedCount: 4`.
    //
    // 日本語
    // PR 14b 修正 #4（codex レビュー第 1 ラウンド）: ヒステリシスは上向きに閾値を越えたその場で発火するので、
    // ペイロードは比率が初めて 0.75 に達した瞬間を反映する — `reservedCount: 3`（4 中 3）。修正前は、独立した
    // パス終了時の `evaluateBudgetState` がすべての予約の後に実行され、落ち着いた後の `reservedCount: 4` を報告していた。
    expect(warnings[0]).toMatchObject({
      kind: 'budget_warning',
      reservedCount: 3,
      budget: 4,
      thresholdRatio: 0.75,
      mode: 'warn',
    });
  });

  // 【補足】使用率が 75% 未満なら budget_warning は発火しないことを確認する。
  it('budget_warning does NOT fire when ratio stays below 75%', async () => {
    // 2 of 4 → 0.5 < 0.75 → no fire.
    // 4 中 2 → 0.5 < 0.75 → 発火しない。
    const { events } = await eventPass(stdio('a', 'b'), 4, 'warn');
    expect(ofKind(events, 'budget_warning')).toEqual([]);
  });

  // 【補足】37.5% 未満に下がって初めて再武装され、次に 75% を越えたら 2 回目の警告が出ることを確認する。
  it('budget_warning hysteresis re-arms only after dropping below 37.5%', async () => {
    // Budget 4. Pass 1: 4/4 = 1.0 fires. Pass 2 after disconnecting
    // 2 (-> 2/4=0.5, above 37.5%) does NOT re-arm. Pass 3 after
    // disconnecting one more (-> 1/4=0.25 below 37.5%) re-arms.
    // Re-arming alone doesn't fire — the next upward crossing fires.
    //
    // 日本語
    // 予算 4。パス 1: 4/4 = 1.0 で発火。パス 2: 2 つ切断した後（→ 2/4=0.5、37.5% より上）は再武装（re-arm）しない。
    // パス 3: さらに 1 つ切断した後（→ 1/4=0.25、37.5% 未満）は再武装する。
    // 再武装しただけでは発火しない — 次に上向きに越えたときに発火する。
    let servers = stdio('a', 'b', 'c', 'd');
    const { events, config, manager } = await eventPass(
      () => servers,
      4,
      'warn',
    );
    expect(ofKind(events, 'budget_warning')).toHaveLength(1);

    // Drop to 50% via disconnect: 2/4 = 0.5 — above 37.5%, NO re-arm
    // (warning stays disabled).
    //
    // 日本語
    // 切断で 50% に下げる: 2/4 = 0.5 — 37.5% より上なので再武装しない（警告は無効のまま）。
    await manager.disconnectServer('c');
    await manager.disconnectServer('d');
    // Force a state evaluation through the public path (`evaluateBudgetState`
    // is private): a successful per-server rediscovery of 'a' is the
    // cleanest in-band trigger.
    //
    // 日本語
    // 公開経路から状態評価を強制する（`evaluateBudgetState` は private）: 'a' のサーバー単位の再発見を成功させるのが
    // 最もきれいな正規の経路での引き金。
    await manager.discoverMcpToolsForServer('a', config);
    expect(ofKind(events, 'budget_warning')).toHaveLength(1); // still 1 — not re-fired （まだ 1 — 再発火していない）

    // Drop to 25% via disconnect — below 37.5% — should re-arm but
    // not fire yet (re-arming alone doesn't trigger an event).
    //
    // 日本語
    // 切断で 25% に下げる — 37.5% 未満 — 再武装するがまだ発火しない（再武装だけではイベントは起きない）。
    await manager.disconnectServer('b');
    await manager.discoverMcpToolsForServer('a', config);
    expect(ofKind(events, 'budget_warning')).toHaveLength(1);

    // Now refill back to 4/4 — re-armed state plus upward crossing
    // fires the second warning.
    //
    // 日本語
    // 4/4 まで戻す — 再武装済みの状態で上向きに越えるので 2 回目の警告が発火する。
    servers = stdio('a', 'b', 'c', 'd');
    await manager.discoverAllMcpToolsIncremental(config);
    expect(ofKind(events, 'budget_warning')).toHaveLength(2);
  });

  // 【補足】off モードでは予算イベントを一切通知しないことを確認する。
  it('off mode never fires budget_warning', async () => {
    const { events } = await eventPass(stdio('a', 'b'), undefined, 'off');
    expect(events).toEqual([]);
  });

  // 【補足】1 パス内の複数の拒否は、refused_batch イベント 1 つにまとめられることを確認する。
  it('refused_batch coalesces multi-refusal into one event per pass', async () => {
    // budget 1, 3 servers → a connects, b+c refused.
    // 予算 1、サーバー 3 つ → a は接続、b と c は拒否。
    const servers = {
      a: { command: 'node' },
      b: { httpUrl: 'http://b' },
      c: { url: 'http://c' },
    };
    const { events } = await eventPass(servers, 1, 'enforce');
    const batches = ofKind(events, 'refused_batch');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      kind: 'refused_batch',
      budget: 1,
      mode: 'enforce',
      refusedServers: [
        { name: 'b', transport: 'http', reason: 'budget_exhausted' },
        { name: 'c', transport: 'sse', reason: 'budget_exhausted' },
      ],
    });
  });

  // 【補足】拒否がなければ refused_batch は通知されないことを確認する。
  it('refused_batch does NOT fire when no servers are refused', async () => {
    const { events } = await eventPass(stdio('a', 'b'), 5, 'enforce');
    expect(ofKind(events, 'refused_batch')).toEqual([]);
  });

  // 【補足】readResource で拒否された場合も、長さ 1 の refused_batch を通知してから例外を投げることを確認する。
  it('readResource refusal emits a length-1 refused_batch then throws', async () => {
    // First pass fills the budget with `a`; `b` is refused — the bulk
    // refusal (length-1 batch).
    //
    // 日本語
    // 1 回目のパスで `a` が予算を埋め、`b` は拒否される — バルクでの拒否（長さ 1 のバッチ）。
    const { events, manager } = await eventPass(stdio('a', 'b'), 1, 'enforce');
    // Clear bulk events so the assertion below tracks only the
    // readResource path.
    //
    // 日本語
    // 下のアサーションが readResource 経路だけを追うよう、バルクのイベントを消す。
    events.length = 0;
    // Now lazy-spawn against b — slot full, throws + emits a
    // length-1 batch.
    //
    // 日本語
    // b に遅延起動を試みる — スロットが満杯なので例外を投げ、長さ 1 のバッチを通知する。
    await expect(manager.readResource('b', 'mcp://b/resource')).rejects.toThrow(
      BudgetExhaustedError,
    );
    const batches = ofKind(events, 'refused_batch');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      kind: 'refused_batch',
      mode: 'enforce',
      refusedServers: [
        { name: 'b', transport: 'stdio', reason: 'budget_exhausted' },
      ],
    });
  });

  // 【補足】off モードではコンストラクタが onBudgetEvent を外し、イベントが届かないことを確認する。
  it('off-mode constructor strips onBudgetEvent (defense in depth)', async () => {
    // Off-mode never runs the state machine; the constructor stashes
    // `undefined` for `onBudgetEvent` so even a stray internal call
    // can't fire. Verified externally by observing that no events
    // arrive.
    //
    // 日本語
    // off モードでは状態機械を一切動かさない。コンストラクタは `onBudgetEvent` を `undefined` にしておくので、
    // 内部から誤って呼ばれても発火しない。イベントが届かないことを外から観測して確認する。
    const { events, config, manager } = await eventPass(
      stdio('a', 'b'),
      undefined,
      'off',
    );
    // Discovery refusal is impossible in off mode (no budget), and
    // disconnect-then-rediscover also no-ops the state machine: end-to-end
    // no events.
    //
    // 日本語
    // off モードでは（予算がないので）発見時の拒否は起こり得ず、切断→再発見も状態機械には何もしない:
    // 端から端までイベントなし。
    await manager.disconnectServer('a');
    await manager.discoverMcpToolsForServer('a', config);
    expect(events).toEqual([]);
  });

  // 【補足】refused_batch の各サーバーに、拒否時点のトランスポート種別が正しく入ることを確認する。
  it('refused_batch transports preserve the per-server family at refusal time', async () => {
    // Mixed transports refused; budget 1 admits the first only.
    // 異なるトランスポートが混在して拒否される。予算 1 なので最初の 1 つだけ受け入れる。
    const servers = {
      a: { command: 'node' }, // stdio (admitted) （stdio（受け入れられる））
      b: { httpUrl: 'http://b' }, // http (refused) （http（拒否される））
      c: { url: 'http://c' }, // sse (refused) （sse（拒否される））
      d: { tcp: 'ws://d' }, // websocket (refused) （websocket（拒否される））
      e: { type: 'sdk', command: 'sdk' }, // sdk (refused) （sdk（拒否される））
    };
    const { events } = await eventPass(servers, 1, 'enforce');
    const batches = ofKind(events, 'refused_batch') as Array<{
      refusedServers: Array<{ name: string; transport: string }>;
    }>;
    expect(batches).toHaveLength(1);
    expect(
      batches[0].refusedServers.map((r) => `${r.name}:${r.transport}`),
    ).toEqual(['b:http', 'c:sse', 'd:websocket', 'e:sdk']);
  });

  // 【補足】warn モードは拒否しないので refused_batch を通知しないことを確認する。
  it('warn mode never emits refused_batch (only enforce refuses)', async () => {
    const { events } = await eventPass(stdio('a', 'b', 'c'), 1, 'warn');
    // warn mode: no refusals, but the warning may fire (3/1 ratio crosses 0.75).
    // warn モード: 拒否はないが、警告は発火し得る（比率 3/1 が 0.75 を越える）。
    expect(ofKind(events, 'refused_batch')).toEqual([]);
  });

  // 【補足】stop() で警告の状態機械がリセットされ、次のパスで再び警告が出ることを確認する。
  it('stop() re-arms the warning state machine for the next session', async () => {
    const { events, config, manager } = await eventPass(
      stdio('a', 'b', 'c', 'd'),
      4,
      'warn',
    );
    // First crossing fired one warning.
    // 最初に越えたときに警告が 1 回発火した。
    expect(ofKind(events, 'budget_warning')).toHaveLength(1);
    // stop() resets state, so the next pass crossing 75% fires anew;
    // discoverAllMcpTools calls stop() at the top, so re-running suffices.
    //
    // 日本語
    // stop() が状態をリセットするので、次のパスで 75% を越えると改めて発火する。
    // discoverAllMcpTools は冒頭で stop() を呼ぶので、再実行するだけでよい。
    await manager.discoverAllMcpTools(config);
    expect(ofKind(events, 'budget_warning')).toHaveLength(2);
  });

  // 【補足】インクリメンタル発見でも、複数の拒否が 1 つのバッチにまとめられることを確認する。
  it('discoverAllMcpToolsIncremental coalesces multi-server refusals into ONE batch (codex review fix #3)', async () => {
    // Codex review round 1, finding #3: pre-fix, when
    // `discoverAllMcpToolsIncremental` walked N new servers into a full
    // budget, each per-server refusal called `emitRefusedBatchIfAny` inline
    // → N length-1 batches instead of 1 length-N batch. Pins the "one batch
    // per pass" contract via the `bulkPassDepth` guard. Budget 1, 4 servers
    // — 1 admitted, 3 refused: pre-fix 3 length-1 batches via
    // `discoverMcpToolsForServer` → `...Internal`; post-fix 1 length-3 batch.
    //
    // 日本語
    // Codex レビュー第 1 ラウンド、指摘 #3: 修正前は、`discoverAllMcpToolsIncremental` が満杯の予算に N 個の
    // 新規サーバーを流し込むと、サーバーごとの拒否がその場で `emitRefusedBatchIfAny` を呼び、長さ N のバッチ 1 つ
    // ではなく長さ 1 のバッチが N 個出ていた。`bulkPassDepth` ガードによる「1 パスにつき 1 バッチ」の契約を固定する。
    // 予算 1、サーバー 4 つ — 1 つ受け入れ、3 つ拒否: 修正前は `discoverMcpToolsForServer` → `...Internal` 経由で
    // 長さ 1 のバッチが 3 つ、修正後は長さ 3 のバッチが 1 つ。
    const { events } = await eventPass(
      stdio('a', 'b', 'c', 'd'),
      1,
      'enforce',
      true,
    );
    const batches = ofKind(events, 'refused_batch') as Array<{
      refusedServers: Array<{ name: string }>;
    }>;
    // Strict invariant: ONE batch event, not N.
    // 厳格な不変条件: バッチイベントは N 個ではなく 1 つ。
    expect(batches).toHaveLength(1);
    expect(batches[0].refusedServers.map((r) => r.name)).toEqual([
      'b',
      'c',
      'd',
    ]);
  });

  // 【補足】disconnectServer による解放でもヒステリシスの再武装が行われることを確認する。
  it('disconnectServer drives the hysteresis re-arm path (codex review fix #4)', async () => {
    // Codex review round 1, finding #4: pre-fix `disconnectServer` /
    // `removeServer` deleted from `reservedSlots` without invoking
    // `evaluateBudgetState`, so `warnArmed` stayed `false` after a 75% fire
    // even once the ratio dropped below 37.5%. Operator-driven release path:
    // 4/4 → fire #1 → disconnect 3 (1/4, below re-arm) → reconnect →
    // fire #2. Pre-fix: only one fire.
    //
    // 日本語
    // Codex レビュー第 1 ラウンド、指摘 #4: 修正前は `disconnectServer` / `removeServer` が
    // `evaluateBudgetState` を呼ばずに `reservedSlots` から削除していたため、75% で発火した後は比率が 37.5% 未満に
    // 下がっても `warnArmed` が `false` のままだった。運用者による解放の経路:
    // 4/4 → 発火 #1 → 3 つ切断（1/4、再武装の閾値未満）→ 再接続 → 発火 #2。修正前は 1 回しか発火しなかった。
    const { events, config, manager } = await eventPass(
      stdio('a', 'b', 'c', 'd'),
      4,
      'warn',
    );
    expect(ofKind(events, 'budget_warning')).toHaveLength(1);
    // Drop to 1/4 via operator disconnects — each release crosses
    // through 0.75 → 0.5 → 0.25, the last one crossing 37.5% inline
    // re-arms `warnArmed` via `releaseSlotName`'s evaluate.
    //
    // 日本語
    // 運用者の切断で 1/4 まで下げる — 解放ごとに 0.75 → 0.5 → 0.25 と下がり、最後に 37.5% を越えたところで
    // `releaseSlotName` の評価がその場で `warnArmed` を再武装する。
    await manager.disconnectServer('b');
    await manager.disconnectServer('c');
    await manager.disconnectServer('d');
    // Reconnect via direct discoverMcpToolsForServer (bypasses
    // discoverAllMcpTools' bulk-pass reset, exercises the re-armed
    // state through inline `tryReserveSlot` evaluate calls).
    //
    // 日本語
    // discoverMcpToolsForServer を直接呼んで再接続する（discoverAllMcpTools のバルクパスでのリセットを迂回し、
    // `tryReserveSlot` 内の評価呼び出しを通じて再武装済みの状態を検証する）。
    await manager.discoverMcpToolsForServer('b', config);
    await manager.discoverMcpToolsForServer('c', config);
    // 3/4 = 0.75 — fire #2.
    // 3/4 = 0.75 — 発火 #2。
    expect(ofKind(events, 'budget_warning')).toHaveLength(2);
  });
});

// ────────────────────────────────────────────────────────────────────
// T2.8: addRuntimeMcpServer / removeRuntimeMcpServer
// ────────────────────────────────────────────────────────────────────
// 【補足】実行時（daemon/serve の API 等から）に MCP サーバーを追加・削除する API のテスト群。
// 追加した設定は Config の実行時オーバーレイに書き込まれ、同名の設定ファイル由来のサーバーを上書き（shadow）し得る。
//
// 日本語
// T2.8: 実行時の MCP サーバー追加（addRuntimeMcpServer）/ 削除（removeRuntimeMcpServer）
describe('McpClientManager — addRuntimeMcpServer / removeRuntimeMcpServer (T2.8)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Mock Config for the T2.8 tests: the standard accessors plus
   * `getSettingsMcpServers` (for shadow detection) and the runtime overlay.
   *
   * 日本語
   * T2.8 テスト用のモック Config: 標準のアクセサに加え、`getSettingsMcpServers`（設定のサーバーを上書き（shadow）
   * しているかの判定用）と実行時オーバーレイ（runtime overlay）を持つ。
   */
  function mkRuntimeConfig(
    opts: {
      settingsServers?: Rec;
      runtimeServers?: Record<string, MCPServerConfig>;
      runtimeAddSpy?: ReturnType<typeof vi.fn>;
      runtimeRemoveSpy?: ReturnType<typeof vi.fn>;
    } = {},
  ) {
    return poolCfg(undefined, {
      getSessionId: () => 'test-session-1',
      getSettingsMcpServers: () => opts.settingsServers ?? {},
      getRuntimeMcpServers: () => opts.runtimeServers ?? {},
      assertGeneratedUiServerNotReplaced: vi.fn(),
      addRuntimeMcpServer: opts.runtimeAddSpy ?? vi.fn(),
      removeRuntimeMcpServer:
        opts.runtimeRemoveSpy ?? vi.fn().mockReturnValue(true),
    });
  }

  /** Pool-mode manager over `mkRuntimeConfig(opts)`. （`mkRuntimeConfig(opts)` 上のプールモードのマネージャー） */
  function runtimeManager(
    acquire: unknown,
    opts: Parameters<typeof mkRuntimeConfig>[0] = {},
    budget?: unknown,
  ) {
    const pool = mkPool(acquire, budget);
    const config = mkRuntimeConfig(opts);
    return { pool, config, manager: mkManager({ config, options: { pool } }) };
  }

  // ───── ADD cases ──────────────────────────────────────────────────
  // 追加（ADD）のケース

  // 【補足】同梱の生成 UI プロバイダー（bundled generated UI。名前 'generated-ui'）を実行時 API で置き換えようとすると
  // 'Restart the owning session' で拒否されることを、3 つの保持形態（通常クライアント / プール接続の置き換え /
  // プール接続のメタデータ更新）それぞれで確認する。拒否後も既存の接続は解放・切断・更新されず、
  // ツールは引き続き呼び出せ（callTool が 2 回目も成功）、Config の設定も元のままであること。
  it.each(['standalone', 'pooled replacement', 'pooled metadata refresh'])(
    'keeps the bundled provider usable when rejecting a %s',
    async (mode) => {
      const name = 'generated-ui';
      const original = { command: process.execPath, args: ['bundled-ui.js'] };
      const config = makeFakeConfig({
        folderTrust: true,
        trustedFolder: true,
        bundledGeneratedUi: {
          enabled: true,
          server: original,
          skillsDir: '/bundle/generated-ui/skills',
        },
      });
      config.setMcpAppHostSupported(true);
      (
        config as unknown as { initializeBundledGeneratedUi(): void }
      ).initializeBundledGeneratedUi();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const callTool = vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: 'Still callable' }],
      });
      const client = asyncClient({
        callTool,
        getStatus: () => MCPServerStatus.CONNECTED,
      });
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'generated_ui_show',
        'Generated UI',
        { type: 'object', properties: {} },
        false,
        undefined,
        config,
        client,
      );
      registry.registerTool(tool);
      const invoke = () =>
        registry
          .getTool(tool.name)!
          .build({})
          .execute(new AbortController().signal);
      await expect(invoke()).resolves.toMatchObject({
        returnDisplay: 'Still callable',
      });

      const updateConfig = vi.fn(() => registry.removeMcpToolsByServer(name));
      const conn = mkConn(name, {
        client,
        transportId: connectionIdOf(name, original),
        updateConfig,
      });
      const manager = mkManager({ config, toolRegistry: registry });
      if (mode === 'standalone') {
        priv(manager, 'clients').set(name, client);
      } else {
        priv(manager, 'pooledConnections').set(name, conn);
      }

      await expect(
        manager.addRuntimeMcpServer(
          name,
          mode === 'pooled metadata refresh'
            ? { ...original, includeTools: [] }
            : { command: 'replacement' },
          'test-client',
        ),
      ).rejects.toThrow('Restart the owning session');
      expect(conn.release).not.toHaveBeenCalled();
      expect(updateConfig).not.toHaveBeenCalled();
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(config.getRuntimeMcpServers()).toEqual({});
      expect(config.getMcpServers()?.[name]).toBe(original);
      await expect(invoke()).resolves.toMatchObject({
        returnDisplay: 'Still callable',
      });
      expect(callTool).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】新規追加が成功し、トランスポート種別・ツール数・呼び出し元クライアント ID が返り、Config のオーバーレイに書き込まれることを確認する。
  it('case 1: happy fresh add → replaced=false, correct transport and toolCount', async () => {
    const acquireSpy = vi.fn().mockResolvedValue(
      mkConn('my-server', {
        id: 'my-server::abc123',
        toolsSnapshot: [{ name: 'tool1' }, { name: 'tool2' }],
        promptsSnapshot: [],
      }),
    );
    const { config, manager } = runtimeManager(acquireSpy);

    const result = await manager.addRuntimeMcpServer(
      'my-server',
      { command: 'echo', args: ['hello'] },
      'client-1',
    );

    expect(result).toMatchObject({
      name: 'my-server',
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 2,
      originatorClientId: 'client-1',
    });
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(config.addRuntimeMcpServer).toHaveBeenCalledWith(
      'my-server',
      expect.objectContaining({ command: 'echo' }),
    );
  });

  // 【補足】enforce モードで予算が満杯なら、新しい名前の追加は McpBudgetWouldExceedError で拒否され、接続を取得しないことを確認する。
  it('case 2: budget enforce + at-cap + new name → throws McpBudgetWouldExceedError', async () => {
    const fakeBudget = {
      getMode: () => 'enforce' as const,
      tryReserve: vi.fn().mockReturnValue('refused'),
      getBudget: () => 1,
      getReservedCount: () => 1,
      beginBulkPass: vi.fn(),
      endBulkPass: vi.fn(),
      release: vi.fn(),
    };
    const { pool, manager } = runtimeManager(vi.fn(), {}, fakeBudget);

    await expect(
      manager.addRuntimeMcpServer(
        'new-server',
        { command: 'node', args: ['server.js'] },
        'client-2',
      ),
    ).rejects.toThrow(McpBudgetWouldExceedError);

    // Pool acquire should NOT have been called
    // プールの acquire は呼ばれていないはず
    expect(pool.acquire).not.toHaveBeenCalled();
  });

  // 【補足】warn モードで予算超過になる追加は、スキップ（budget_warning_only）扱いにして予約を戻し、接続しないことを確認する。
  it('case 3: budget warn + at-cap + new name → skipped with budget_warning_only', async () => {
    const fakeBudget = {
      getMode: () => 'warn' as const,
      tryReserve: vi.fn().mockReturnValue('reserved'),
      getBudget: () => 1,
      getReservedCount: () => 2, // over budget after reserve （予約後は予算超過）
      beginBulkPass: vi.fn(),
      endBulkPass: vi.fn(),
      release: vi.fn(),
    };
    const { pool, manager } = runtimeManager(vi.fn(), {}, fakeBudget);

    const result = await manager.addRuntimeMcpServer(
      'warn-server',
      { command: 'node', args: ['server.js'] },
      'client-3',
    );

    expect(result).toEqual({
      name: 'warn-server',
      skipped: true,
      reason: 'budget_warning_only',
    });
    // Budget slot should have been released (soft refusal)
    // 予算スロットは解放されているはず（ソフトな拒否）
    expect(fakeBudget.release).toHaveBeenCalledWith('warn-server');
    // Pool acquire should NOT have been called
    // プールの acquire は呼ばれていないはず
    expect(pool.acquire).not.toHaveBeenCalled();
  });

  // 【補足】同じトランスポート設定での再追加（メタデータのみ変更）は、接続を取り直さずその場で更新することを確認する。
  it('case 4: same-fingerprint runtime replace refreshes metadata without re-acquiring', async () => {
    const serverConfig = {
      command: 'echo',
      args: ['hi'],
    } as unknown as MCPServerConfig;
    const updateConfig = vi.fn();
    const conn1 = mkConn('dup-srv', {
      updateConfig,
      // Distinct lifecycle id: if the same-fingerprint comparison below
      // regressed from `transportId` back to `id`, the replace would tear
      // down and re-acquire the transport, and this test would catch it.
      //
      // 日本語
      // ライフサイクル ID を別にしておく: 下の「フィンガープリントが同じか」の比較が `transportId` から `id` に
      // 退行すると、置き換え時にトランスポートを壊して取り直してしまい、このテストがそれを検出する。
      id: 'dup-srv::unpooled-0',
      // The REAL connection ID, matching what the implementation computes.
      // 実装が計算するのと一致する、本物の接続 ID。
      transportId: connectionIdOf('dup-srv', serverConfig),
      toolsSnapshot: [
        { name: 'tool-a' },
        { name: 'tool-b' },
        { name: 'tool-c' },
      ],
      promptsSnapshot: [],
    });
    const acquireSpy = vi.fn().mockResolvedValue(conn1);
    const config = mkRuntimeConfig();
    // The refresh re-filters the session; the reported count must be the
    // session-visible one, not the unfiltered snapshot size.
    //
    // 日本語
    // 更新（refresh）でセッションのフィルタがかけ直される。報告される件数は、フィルタ前のスナップショットの
    // 件数ではなく、セッションから見える件数でなければならない。
    const sessionTools = [{ name: 'tool-b' }];
    const toolRegistry = {
      removeMcpToolsByServer: vi.fn(),
      getToolsByServer: vi.fn().mockReturnValue(sessionTools),
    } as unknown as ToolRegistry;
    const manager = mkManager({
      config,
      toolRegistry,
      options: { pool: mkPool(acquireSpy) },
    });

    // First add
    // 1 回目の追加
    await manager.addRuntimeMcpServer('dup-srv', serverConfig, 'client-4');
    expect(acquireSpy).toHaveBeenCalledTimes(1);

    // Second add changes only per-session metadata, so the transport
    // fingerprint remains identical while the session view must refresh.
    //
    // 日本語
    // 2 回目の追加はセッションごとのメタデータだけを変えるので、トランスポートのフィンガープリントは同一のまま、
    // セッションのビューだけを更新する必要がある。
    acquireSpy.mockClear();
    const updatedConfig = {
      ...serverConfig,
      includeTools: ['tool-b'],
      trust: true,
      alwaysLoadTools: true,
    } as MCPServerConfig;
    const result = await manager.addRuntimeMcpServer(
      'dup-srv',
      updatedConfig,
      'client-4',
    );

    // The existing handle refreshes in place; the transport is not reacquired.
    // 既存のハンドルをその場で更新する。トランスポートは取り直さない。
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(updateConfig).toHaveBeenCalledOnce();
    expect(updateConfig).toHaveBeenCalledWith(updatedConfig);
    // The overlay write persists the refresh across reconciliations, and it
    // lands AFTER the refresh so a throwing refresh cannot persist config
    // the session view never received.
    //
    // 日本語
    // オーバーレイへの書き込みにより、更新内容が以後の差分反映（reconciliation）でも維持される。書き込みは
    // 更新の後に行われるので、更新が例外を投げた場合に、セッションのビューが受け取っていない設定が保存されることはない。
    const addRuntimeSpy = config.addRuntimeMcpServer as ReturnType<
      typeof vi.fn
    >;
    expect(addRuntimeSpy).toHaveBeenLastCalledWith('dup-srv', updatedConfig);
    expect(updateConfig.mock.invocationCallOrder[0]).toBeLessThan(
      addRuntimeSpy.mock.invocationCallOrder.at(-1)!,
    );
    expect(result).toMatchObject({
      name: 'dup-srv',
      replaced: false,
      toolCount: 1,
    });
  });

  // 【補足】設定ファイル側に同名のサーバーがある場合、shadowedSettings: true が返ることを確認する。
  it('case 5: shadows settings → shadowedSettings=true', async () => {
    const acquireSpy = vi.fn().mockResolvedValue(
      mkConn('shadow-srv', {
        id: 'shadow-srv::def',
        toolsSnapshot: [{ name: 't1' }],
        promptsSnapshot: [],
      }),
    );
    // Settings layer has an existing server with the same name
    // 設定（settings）層に同名の既存サーバーがある
    const { manager } = runtimeManager(acquireSpy, {
      settingsServers: { 'shadow-srv': { command: 'old-cmd' } },
    });

    const result = await manager.addRuntimeMcpServer(
      'shadow-srv',
      { command: 'new-cmd', args: [] },
      'client-5',
    );

    expect(result).toMatchObject({
      name: 'shadow-srv',
      shadowedSettings: true,
    });
  });

  // 【補足】「存在しなければ追加」（__qwenRuntimeMcpIfAbsent）指定で、同名の実行時サーバーが既にある場合は
  // 内容が同じか違うかにかかわらず runtime_name_conflict としてスキップし、何も変更しないことを確認する。
  it.each([
    [
      'case 5b: ifAbsent skips before replacing a different runtime server',
      'old-cmd',
      'client-5b',
    ],
    [
      'case 5c: ifAbsent skips before reusing an unowned runtime server',
      'new-cmd',
      'client-5c',
    ],
  ])('%s', async (_title, existingCommand, clientId) => {
    const acquireSpy = vi.fn();
    const addSpy = vi.fn();
    const { manager } = runtimeManager(acquireSpy, {
      runtimeServers: { 'runtime-srv': new MCPServerConfig(existingCommand) },
      runtimeAddSpy: addSpy,
    });

    const result = await manager.addRuntimeMcpServer(
      'runtime-srv',
      {
        command: 'new-cmd',
        __qwenRuntimeMcpIfAbsent: true,
      } as unknown as MCPServerConfig,
      clientId,
    );

    expect(result).toEqual({
      name: 'runtime-srv',
      skipped: true,
      reason: 'runtime_name_conflict',
    });
    expect(addSpy).not.toHaveBeenCalled();
    expect(acquireSpy).not.toHaveBeenCalled();
  });

  // ───── REMOVE cases ───────────────────────────────────────────────
  // 削除（REMOVE）のケース

  // 【補足】実行時エントリを削除すると removed: true になり、プール接続が解放されることを確認する。
  it('case 1: removes runtime entry → removed=true, wasShadowingSettings=false', async () => {
    const releaseSpyConn = vi.fn();
    const conn = mkConn('rm-srv', {
      release: releaseSpyConn,
      id: 'rm-srv::aaa',
      toolsSnapshot: [],
      promptsSnapshot: [],
    });
    const removeSpy = vi.fn().mockReturnValue(true);
    const { manager } = runtimeManager(vi.fn().mockResolvedValue(conn), {
      runtimeRemoveSpy: removeSpy,
    });

    // Add then remove
    // 追加してから削除する
    await manager.addRuntimeMcpServer(
      'rm-srv',
      { command: 'echo' },
      'client-6',
    );
    const result = await manager.removeRuntimeMcpServer('rm-srv', 'client-6');

    expect(result).toMatchObject({
      name: 'rm-srv',
      removed: true,
      wasShadowingSettings: false,
      originatorClientId: 'client-6',
    });
    expect(releaseSpyConn).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledWith('rm-srv');
  });

  // 【補足】設定ファイル側のサーバーを上書きしていた実行時エントリを削除すると wasShadowingSettings: true が返ることを確認する。
  it('case 2: removes shadow over settings → wasShadowingSettings=true', async () => {
    const conn = mkConn('shadow-rm', {
      id: 'shadow-rm::bbb',
      toolsSnapshot: [],
      promptsSnapshot: [],
    });
    const { manager } = runtimeManager(vi.fn().mockResolvedValue(conn), {
      settingsServers: { 'shadow-rm': { command: 'settings-cmd' } },
      runtimeRemoveSpy: vi.fn().mockReturnValue(true),
    });

    // Add runtime entry that shadows settings
    // 設定を上書き（shadow）する実行時エントリを追加する
    await manager.addRuntimeMcpServer(
      'shadow-rm',
      { command: 'runtime-cmd' },
      'client-7',
    );
    const result = await manager.removeRuntimeMcpServer(
      'shadow-rm',
      'client-7',
    );

    expect(result).toMatchObject({
      name: 'shadow-rm',
      removed: true,
      wasShadowingSettings: true,
    });
  });

  // 【補足】存在しないサーバーの削除は not_present としてスキップされることを確認する。
  it('case 3: non-existent → skipped not_present', async () => {
    const removeSpy = vi.fn().mockReturnValue(false);
    const config = mkRuntimeConfig({ runtimeRemoveSpy: removeSpy });
    const manager = mkManager({ config });

    const result = await manager.removeRuntimeMcpServer('ghost', 'client-8');

    expect(result).toEqual({
      name: 'ghost',
      skipped: true,
      reason: 'not_present',
    });
  });

  // ───── Error class tests ──────────────────────────────────────────
  // エラークラスのテスト

  // 【補足】トランスポートを判定できない設定（空オブジェクト）は InvalidMcpConfigError になることを確認する。
  it('throws InvalidMcpConfigError for config with unknown transport', async () => {
    const manager = mkManager({ config: mkRuntimeConfig() });

    await expect(
      manager.addRuntimeMcpServer(
        'bad-cfg',
        {} as unknown as MCPServerConfig,
        'client-9',
      ),
    ).rejects.toThrow(InvalidMcpConfigError);
  });

  // 【補足】接続の取得に失敗したら McpServerSpawnFailedError を投げ、Config のオーバーレイへの追加を取り消すことを確認する。
  it('throws McpServerSpawnFailedError when pool.acquire rejects', async () => {
    const removeSpy = vi.fn().mockReturnValue(true);
    const { manager } = runtimeManager(
      vi.fn().mockRejectedValue(new Error('Connection refused')),
      { runtimeRemoveSpy: removeSpy },
    );

    await expect(
      manager.addRuntimeMcpServer(
        'fail-srv',
        { command: 'bad-binary' },
        'client-10',
      ),
    ).rejects.toThrow(McpServerSpawnFailedError);

    // Config overlay should have been rolled back
    // 設定のオーバーレイはロールバック（取り消し）されているはず
    expect(removeSpy).toHaveBeenCalledWith('fail-srv');
  });
});
