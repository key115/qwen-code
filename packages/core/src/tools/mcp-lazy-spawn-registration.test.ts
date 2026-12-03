/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: McpClientManager（mcp-client-manager.ts）の「遅延起動（lazy spawn）」経路の回帰テスト。
// 遅延起動とは、起動時には接続しておらず、readResource() などで初めて必要になった時に MCP サーバーへ
// 接続すること。以前はこの経路でツール一覧の取得（discover）を行わず、ツール 0 個のまま CONNECTED に
// なってしまうバグ（#13796）があった。トランスポート層（McpClient）だけを偽物に置き換え、
// マネージャーとレジストリの振る舞いを検証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpClientManager } from './mcp-client-manager.js';
import type { MCPServerConfig, Config } from '../config/config.js';
import type { ToolRegistry } from './tool-registry.js';

/**
 * Issue #13796 — a `readResource` probe lazily spawns an HTTP MCP server
 * but never ran `discover()`, leaving the server CONNECTED with zero tools
 * for the session's lifetime. An `httpUrl` server is never pooled, so the
 * probe always takes the lazy-spawn branch pinned here. Only the transport
 * (`McpClient`) is faked; the manager and registries are real. The last
 * three cases pin the other half of the contract: discovery on this branch
 * is best-effort, so a server that advertises nothing, rejects, or hangs
 * past the spawn budget still serves the read.
 *
 * 日本語
 * Issue #13796 — `readResource` の問い合わせ（probe）が HTTP MCP サーバーを遅延起動するが、
 * `discover()` を一度も実行しないため、セッションが終わるまでツール 0 個のまま CONNECTED になっていた。
 * `httpUrl` のサーバーはプールされないので、この問い合わせは必ずここで固定する遅延起動の分岐を通る。
 * 偽物にするのはトランスポート（`McpClient`）だけで、マネージャーとレジストリは本物。最後の 3 ケースは
 * 契約のもう半分を固定する: この分岐でのディスカバリーはベストエフォートなので、何も公開しない・
 * 拒否する・起動予算を超えてハングするサーバーでも、読み取り自体は提供される。
 *
 * 【補足】vi.hoisted() は vi.mock() のファクトリーより先に評価されるよう巻き上げられる。
 * テストからモックの挙動を切り替えるための共有状態（フラグ）をここに置く。
 */
const h = vi.hoisted(() => ({
  instances: [] as Array<{ readonly calls: string[] }>,
  // Flags, not hooks: readResource() builds its Promise.race synchronously.
  // フック関数ではなくフラグにしている: readResource() は Promise.race を同期的に組み立てるため。
  failConnect: false,
  connectError: new Error('ECONNREFUSED 192.168.0.28:3939'),
  // Discovery outcomes, read the same way (at `discover()` call time).
  // ディスカバリーの結果も同様に（`discover()` 呼び出し時点で）読み取る。
  discoverError: undefined as Error | undefined,
  discoverHangs: false,
}));

// 【補足】mcp-client.js モジュールを差し替える。本物の中身（importActual）を土台に、McpClient クラスだけを
// FakeMcpClient に置き換える。FakeMcpClient は呼ばれたメソッドを calls に記録し、本物の重要な挙動
// （discover 失敗時に DISCONNECTED へ遷移、未接続なら readResource が例外）を再現する。
vi.mock('./mcp-client.js', async () => {
  const actual =
    await vi.importActual<typeof import('./mcp-client.js')>('./mcp-client.js');

  class FakeMcpClient {
    readonly calls: string[] = [];
    private status = actual.MCPServerStatus.DISCONNECTED;

    constructor(
      private readonly serverName: string,
      _serverConfig: MCPServerConfig,
      private readonly toolRegistry: ToolRegistry,
    ) {
      h.instances.push(this);
    }

    getStatus() {
      return this.status;
    }

    async connect() {
      this.calls.push('connect');
      if (h.failConnect) throw h.connectError;
      this.status = actual.MCPServerStatus.CONNECTED;
    }

    async discover(
      _cliConfig?: unknown,
      opts?: { preserveStatusOnFailure?: boolean },
    ) {
      this.calls.push('discover');
      if (h.discoverHangs) {
        // Never settles: the manager's bound must fire.
        // 決して完了しない: マネージャー側の時間制限が発動しなければならない。
        await new Promise<never>(() => {});
        return;
      }
      if (h.discoverError) {
        // Mirrors the real discover(): status flips to DISCONNECTED before the
        // error is re-thrown, unless the caller opted out.
        // 本物の discover() と同じ: 呼び出し側がオプトアウトしない限り、エラーを再送出する前に
        // ステータスを DISCONNECTED に切り替える。
        if (!opts?.preserveStatusOnFailure) {
          this.status = actual.MCPServerStatus.DISCONNECTED;
        }
        throw h.discoverError;
      }
      // Mirrors the real discover(): advertised tools land in the registry.
      // 本物の discover() と同じ: サーバーが公開したツールがレジストリに登録される。
      this.toolRegistry.registerTool({
        name: `mcp__${this.serverName}__echo`,
      } as never);
    }

    async readResource(uri: string) {
      this.calls.push('readResource');
      // Mirrors the real readResource()'s first statement.
      // 本物の readResource() の最初の文と同じ処理。
      if (this.status !== actual.MCPServerStatus.CONNECTED) {
        throw new Error('Client is not connected.');
      }
      return { contents: [{ uri, text: 'resource-body' }] };
    }

    async disconnect() {
      this.calls.push('disconnect');
      this.status = actual.MCPServerStatus.DISCONNECTED;
    }
  }

  return {
    ...actual,
    McpClient: FakeMcpClient,
    // Identity: these fixtures do not rely on mcpServerCommand folding.
    // 恒等関数: これらのテストデータは mcpServerCommand の取り込み（folding）に依存しない。
    populateMcpServerCommand: vi.fn((servers: unknown) => servers),
  };
});

/** HTTP (streamable) server, matching the reporter's `http://host:3939/mcp`. （報告者の `http://host:3939/mcp` に合わせた Streamable HTTP サーバー） */
const HTTP_SERVERS = Object.freeze({
  zoteus: { httpUrl: 'http://192.168.0.28:3939/mcp' },
});

// 【補足】テスト対象の McpClientManager を作る。ToolRegistry はスパイ関数だけの最小モック、Config は
// マネージャーが参照するメソッドだけを持つスタブ（`as unknown as Config` で型を合わせる）。
function setup(servers: Record<string, MCPServerConfig> = { ...HTTP_SERVERS }) {
  const toolRegistry = {
    registerTool: vi.fn(),
    removeMcpToolsByServer: vi.fn(),
  };
  const config = {
    isTrustedFolder: () => true,
    getMcpServers: () => servers,
    getMcpServerCommand: () => undefined,
    getTargetDir: () => '/session/worktree',
    isMcpServerDisabled: () => false,
    getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
    getPromptRegistry: () => ({
      removePromptsByServer: vi.fn(),
      registerPrompt: vi.fn(),
    }),
    getWorkspaceContext: () => ({}),
    getDebugMode: () => false,
  } as unknown as Config;

  const manager = new McpClientManager(
    config,
    toolRegistry as unknown as ToolRegistry,
    // No auto-reconnect: keeps the health monitor's `setInterval` out of the
    // test so nothing races a real clock.
    // 自動再接続なし: ヘルスモニターの `setInterval` をテストに持ち込まず、実時間との競合を避ける。
    { healthConfig: { autoReconnect: false } },
  );

  return { manager, toolRegistry };
}

describe('McpClientManager lazy-spawn tool registration (#13796)', () => {
  let manager: McpClientManager | undefined;

  // 【補足】共有フラグとインスタンス一覧を毎回初期化し、afterEach でマネージャーを停止する。
  beforeEach(() => {
    h.instances.length = 0;
    h.failConnect = false;
    h.discoverError = undefined;
    h.discoverHangs = false;
  });

  afterEach(async () => {
    await manager?.stop();
    manager = undefined;
    vi.clearAllMocks();
  });

  it('registers the tools of an HTTP server it lazily spawns for a resource read', async () => {
    const ctx = setup();
    manager = ctx.manager;

    await manager.readResource('zoteus', 'mcp://zoteus/doc');

    // Pre-fix this got 0 calls: the lazy-spawn branch never discovered.
    // 修正前はここが 0 回だった: 遅延起動の分岐が一度もディスカバリーしなかったため。
    expect(ctx.toolRegistry.registerTool).toHaveBeenCalledTimes(1);
    expect(ctx.toolRegistry.registerTool).toHaveBeenCalledWith({
      name: 'mcp__zoteus__echo',
    });

    // Discovery happens on the spawn, before the read is served.
    // ディスカバリーは起動時、読み取りに応答する前に行われる。
    expect(h.instances[0].calls).toEqual([
      'connect',
      'discover',
      'readResource',
    ]);
  });

  it('still returns the resource the caller asked for', async () => {
    const ctx = setup();
    manager = ctx.manager;

    await expect(
      manager.readResource('zoteus', 'mcp://zoteus/doc'),
    ).resolves.toEqual({
      contents: [{ uri: 'mcp://zoteus/doc', text: 'resource-body' }],
    });
  });

  it('discovers once, not on every read, once the lazy-spawned server is connected', async () => {
    const ctx = setup();
    manager = ctx.manager;

    await manager.readResource('zoteus', 'mcp://zoteus/a');
    await manager.readResource('zoteus', 'mcp://zoteus/b');

    // The second read reuses the CONNECTED client; no re-discovery.
    // 2 回目の読み取りは CONNECTED のクライアントを再利用し、再ディスカバリーはしない。
    expect(h.instances).toHaveLength(1);
    expect(h.instances[0].calls).toEqual([
      'connect',
      'discover',
      'readResource',
      'readResource',
    ]);
    expect(ctx.toolRegistry.registerTool).toHaveBeenCalledTimes(1);
  });

  it('still surfaces a server that is genuinely unreachable', async () => {
    const ctx = setup();
    manager = ctx.manager;
    const boom = h.connectError;
    h.failConnect = true;

    await expect(
      manager.readResource('zoteus', 'mcp://zoteus/doc'),
    ).rejects.toBe(boom);
    // A server that never came up registers no tools.
    // 起動しなかったサーバーはツールを登録しない。
    expect(ctx.toolRegistry.registerTool).not.toHaveBeenCalled();
    // The disconnect() cleanup is gated on `weReservedSlot`, false under the
    // default `off` budget mode — pre-existing bookkeeping, not asserted here.
    // disconnect() による後始末は `weReservedSlot` が条件で、既定の `off` 予算モードでは false —
    // 以前からある管理処理なので、ここでは検証しない。
    expect(h.instances[0].calls).toEqual(['connect']);
  });

  it('still serves the read when discovery finds nothing to register', async () => {
    const ctx = setup();
    manager = ctx.manager;
    h.discoverError = new Error(
      'No prompts, tools, or resources found on the server.',
    );

    await expect(
      manager.readResource('zoteus', 'mcp://zoteus/doc'),
    ).resolves.toEqual({
      contents: [{ uri: 'mcp://zoteus/doc', text: 'resource-body' }],
    });

    // Best-effort: nothing got registered, but the spawn happened and the
    // read was served on the client it brought up.
    // ベストエフォート: 何も登録されなかったが、起動は行われ、立ち上げたクライアントで読み取りに応答した。
    expect(ctx.toolRegistry.registerTool).not.toHaveBeenCalled();
    expect(h.instances[0].calls).toEqual([
      'connect',
      'discover',
      'readResource',
    ]);
  });

  it('keeps the connection across a failed discovery, so a later read reuses it', async () => {
    const ctx = setup();
    manager = ctx.manager;
    h.discoverError = new Error(
      'No prompts, tools, or resources found on the server.',
    );

    await manager.readResource('zoteus', 'mcp://zoteus/a');
    await manager.readResource('zoteus', 'mcp://zoteus/b');

    // A discovery failure must not read as "the connection failed". The real
    // `discover()` flips the client to DISCONNECTED, and the real
    // `readResource()` refuses a non-CONNECTED client — the fake mirrors both,
    // so a missing status opt-out fails the first read here instead of
    // silently respawning a server that is already up.
    //
    // 日本語
    // ディスカバリーの失敗を「接続の失敗」と見なしてはならない。本物の `discover()` はクライアントを
    // DISCONNECTED にし、本物の `readResource()` は CONNECTED でないクライアントを拒否する —
    // 偽物は両方を再現しているので、ステータス維持のオプトアウト（preserveStatusOnFailure）が欠けていると、
    // すでに起動済みのサーバーを黙って再起動するのではなく、ここで最初の読み取りが失敗する。
    expect(h.instances).toHaveLength(1);
    expect(h.instances[0].calls).toEqual([
      'connect',
      'discover',
      'readResource',
      'readResource',
    ]);
  });

  it('still serves the read when discovery outlives the spawn budget', async () => {
    const ctx = setup({
      zoteus: {
        httpUrl: 'http://192.168.0.28:3939/mcp',
        discoveryTimeoutMs: 100,
      },
    });
    manager = ctx.manager;
    h.discoverHangs = true;

    await expect(
      manager.readResource('zoteus', 'mcp://zoteus/doc'),
    ).resolves.toEqual({
      contents: [{ uri: 'mcp://zoteus/doc', text: 'resource-body' }],
    });

    // The probe neither hangs on `tools/list` nor takes the spawn-timeout
    // cleanup path: the spawn succeeded, only discovery ran out of budget.
    // 問い合わせは `tools/list` でハングせず、起動タイムアウトの後始末経路にも入らない:
    // 起動は成功しており、時間切れになったのはディスカバリーだけ。
    expect(ctx.toolRegistry.registerTool).not.toHaveBeenCalled();
    expect(h.instances[0].calls).toEqual([
      'connect',
      'discover',
      'readResource',
    ]);
  });
});
