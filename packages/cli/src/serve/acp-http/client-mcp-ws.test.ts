/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  Client as McpClient,
  type Client,
} from '@modelcontextprotocol/sdk/client/index.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { SdkControlClientTransport, Storage } from '@qwen-code/qwen-code-core';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { mountAcpHttp } from './index.js';
import type {
  ClientMcpServerProvider,
  ClientMcpServerScope,
} from './client-mcp-ws.js';
import { ClientMcpWsConnection } from './client-mcp-ws.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { createRequestedSessionIdAdmission } from '../session-id-admission.js';

// 【補足】このファイルの役割: client-mcp-ws.ts（デーモンの WebSocket 上でクライアント側がホストする MCP サーバーと
// やり取りする 1 接続あたりの処理 ClientMcpWsConnection）のテスト。2 つの describe で構成される:
// 1. 本物の express サーバー + acp-http の WS エンドポイント（mountAcpHttp）を起動し、`ws` ライブラリのクライアントを
//    Chrome 拡張の代わりにつないで、登録 → ツール一覧 → ツール呼び出しの往復を LLM なしで端から端まで確かめる統合寄りのテスト。
// 2. ClientMcpWsConnection 単体を使い、登録処理の途中で解除・再登録・破棄が割り込んだときのロールバックを確かめるテスト。
// 下の英語 JSDoc に全体の流れが書かれている。

// 【補足】stderr への書き込みをモックで黙らせる（テスト出力を汚さないため）。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));

/**
 * Serve-layer WS round-trip test for the reverse tool channel (issue #5626,
 * Phase 2). Boots the real acp-http WS over a fake bridge, connects a headless
 * `ws` client (standing in for the Chrome extension), and:
 *
 *   1. initializes the ACP connection,
 *   2. sends `mcp_register { server }`,
 *   3. responds to the daemon's MCP handshake (`initialize`, `tools/list`,
 *      `tools/call`) over `mcp_message` frames with a canned catalog + result,
 *
 * then asserts the daemon (a) registers the runtime server and (b) can list
 * and call the client-hosted tool — i.e. the `mcp_message` round-trip works
 * end-to-end over a real WS WITHOUT any LLM.
 *
 * The injected `ClientMcpServerProvider` stands in for the agent's live
 * `McpClientManager.addRuntimeMcpServer` SDK path (which is validated against a
 * real `McpClient` in `core/src/tools/client-mcp-registrar.test.ts`). Here the
 * provider drives a real `@modelcontextprotocol/sdk` `Client` over the same
 * `SdkControlClientTransport` the manager would construct — so the
 * register → discover → call sequence flows through the genuine reverse
 * channel.
 *
 * 日本語
 * 逆方向ツールチャネル（issue #5626, Phase 2）の serve 層での WS 往復テスト。偽の bridge の上で本物の
 * acp-http WS を起動し、ヘッドレスの `ws` クライアント（Chrome 拡張の代役）を接続して、次を行う:
 *
 *   1. ACP 接続を初期化する、
 *   2. `mcp_register { server }` を送る、
 *   3. デーモンからの MCP ハンドシェイク（`initialize`, `tools/list`, `tools/call`）に、
 *      `mcp_message` フレームで用意済みのツール一覧と結果を返す。
 *
 * その後、デーモンが (a) ランタイムサーバーを登録し、(b) クライアントがホストするツールを一覧・呼び出しできること、
 * つまり `mcp_message` の往復が本物の WS 上で LLM なしに端から端まで動くことを確認する。
 *
 * 注入する `ClientMcpServerProvider` は、エージェント側の実際の `McpClientManager.addRuntimeMcpServer` の
 * SDK 経路（これは `core/src/tools/client-mcp-registrar.test.ts` で本物の `McpClient` に対して検証済み）の代役である。
 * ここでのプロバイダーは、マネージャーが構築するのと同じ `SdkControlClientTransport` 上で本物の
 * `@modelcontextprotocol/sdk` の `Client` を動かすので、登録 → 探索 → 呼び出しの流れが本物の逆方向チャネルを通る。
 */

// 【補足】このテストでは bridge（ACP 子プロセスとの橋渡し）と workspace の機能はほぼ使わないので、
// 必要最小限のメソッドだけ持つ偽物を `as unknown as 型` で型を合わせて渡している。
const fakeBridge = {
  async detachClient() {},
} as unknown as HttpAcpBridge;

const fakeWorkspace = {} as unknown as DaemonWorkspaceService;

/**
 * A provider that, on `registerClientMcpServer`, connects a real MCP `Client`
 * over `SdkControlClientTransport` (wired to the supplied `sendSdkMcpMessage`)
 * and discovers the client-hosted catalog. Exposes the connected client so the
 * test can `tools/list` + `tools/call` through the reverse channel.
 *
 * 日本語
 * `registerClientMcpServer` が呼ばれると、（渡された `sendSdkMcpMessage` につないだ）`SdkControlClientTransport`
 * 上で本物の MCP `Client` を接続し、クライアントがホストするツール一覧を探索するプロバイダー。
 * 接続済みクライアントを公開するので、テストから逆方向チャネル経由で `tools/list` と `tools/call` を行える。
 */
class AgentSideProvider implements ClientMcpServerProvider {
  readonly clients = new Map<string, Client>();
  /** Scope each server was registered / unregistered with (frame plumbing). （各サーバーが登録/解除されたときのスコープ。フレームから正しく受け渡されたかの確認用） */
  readonly registerScopes = new Map<string, ClientMcpServerScope | undefined>();
  readonly unregisterScopes = new Map<
    string,
    ClientMcpServerScope | undefined
  >();
  lastToolList: Awaited<ReturnType<Client['listTools']>> | undefined;

  async registerClientMcpServer(
    serverName: string,
    sendSdkMcpMessage: (
      serverName: string,
      message: JSONRPCMessage,
    ) => Promise<JSONRPCMessage>,
    scope?: ClientMcpServerScope,
  ): Promise<{ toolCount: number }> {
    this.registerScopes.set(serverName, scope);
    const transport = new SdkControlClientTransport({
      serverName,
      sendMcpMessage: sendSdkMcpMessage,
    });
    const client = new McpClient({ name: 'agent', version: '0.0.1' });
    // connect() runs the MCP `initialize` handshake over the reverse channel.
    // connect() が逆方向チャネル上で MCP の `initialize` ハンドシェイクを行う。
    await client.connect(transport);
    // Discover the catalog so toolCount mirrors the manager's behavior.
    // ツール一覧を探索し、toolCount を本物のマネージャーと同じ振る舞いにする。
    const tools = await client.listTools();
    this.lastToolList = tools;
    this.clients.set(serverName, client);
    return { toolCount: tools.tools.length };
  }

  async unregisterClientMcpServer(
    serverName: string,
    scope?: ClientMcpServerScope,
  ): Promise<void> {
    this.unregisterScopes.set(serverName, scope);
    const client = this.clients.get(serverName);
    if (client) {
      this.clients.delete(serverName);
      await client.close();
    }
  }
}

/**
 * A canned MCP server that the test's WS client uses to answer the daemon's
 * `mcp_message` frames. Hand-rolled JSON-RPC (no SDK Server needed on the test
 * side) so the wire is fully explicit.
 *
 * 日本語
 * テストの WS クライアントがデーモンの `mcp_message` フレームに答えるための、応答が固定の MCP サーバー。
 * 通信内容を完全に明示するため、JSON-RPC を手書きしている（テスト側に SDK の Server は不要）。
 * 【補足】initialize / tools/list（chrome_read_page ツール 1 個）/ tools/call（固定テキスト）に応答し、
 * それ以外のメソッドには JSON-RPC の「メソッドが見つからない」エラー（-32601）を返す。
 */
function answerHandshakeFrame(frame: {
  id: string;
  server: string;
  payload: { id?: number | string; method?: string; params?: unknown };
}): { id: string; server: string; payload: JSONRPCMessage } | undefined {
  const { payload } = frame;
  // Notifications (no id) need no reply.
  // 通知（id なし）には返信不要。
  if (payload.id === undefined || payload.id === null) return undefined;

  let result: unknown;
  switch (payload.method) {
    case 'initialize':
      result = {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: frame.server, version: '0.0.1' },
      };
      break;
    case 'tools/list':
      result = {
        tools: [
          {
            name: 'chrome_read_page',
            description: 'Read the current page text',
            inputSchema: {
              type: 'object',
              properties: { selector: { type: 'string' } },
            },
          },
        ],
      };
      break;
    case 'tools/call':
      result = {
        content: [{ type: 'text', text: 'page-text-from-browser' }],
      };
      break;
    default:
      // Unknown method → JSON-RPC method-not-found.
      // 未知のメソッド → JSON-RPC の method-not-found エラー。
      return {
        id: frame.id,
        server: frame.server,
        payload: {
          jsonrpc: '2.0',
          id: payload.id,
          error: {
            code: -32601,
            message: `method not found: ${payload.method}`,
          },
        } as JSONRPCMessage,
      };
  }
  return {
    id: frame.id,
    server: frame.server,
    payload: {
      jsonrpc: '2.0',
      id: payload.id,
      result,
    } as JSONRPCMessage,
  };
}

// 【補足】本物の HTTP/WS サーバーを使った serve 層の往復テスト群。
describe('client_mcp_over_ws reverse channel (serve layer)', () => {
  let server: Server;
  let port: number;
  let provider: AgentSideProvider;

  // 【補足】express アプリに acp-http（WS の /acp エンドポイント）をマウントし、空きポート（0 指定）で 127.0.0.1 に起動する。
  // opts.clientMcpOverWs で機能の有効/無効を、opts.withProvider=false でプロバイダー未注入の状態を作れる。
  // 起動後に attachServer() で HTTP サーバーへ WS のアップグレード処理を結びつける。
  function startServer(
    opts: { clientMcpOverWs?: boolean; withProvider?: boolean } = {},
  ): Promise<void> {
    provider = new AgentSideProvider();
    return new Promise<void>((resolve) => {
      const app = express();
      app.use(express.json());
      const archiveCoordinator = new SessionArchiveCoordinator();
      const handle = mountAcpHttp(app, fakeBridge, {
        boundWorkspace: '/ws',
        workspace: fakeWorkspace,
        enabled: true,
        workspaceRememberLane: new WorkspaceRememberTaskLane(fakeBridge),
        clientMcpOverWs: opts.clientMcpOverWs ?? true,
        ...(opts.withProvider === false ? {} : { clientMcpProvider: provider }),
        archiveCoordinator,
        requestedSessionIdAdmission: createRequestedSessionIdAdmission({
          archiveCoordinator,
          getBridges: () => [fakeBridge],
          getPersistenceTargets: () => [
            {
              workspaceCwd: '/ws',
              runtimeBaseDir: Storage.getRuntimeBaseDir(),
            },
          ],
        }),
      });
      server = app.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        handle?.attachServer(server);
        resolve();
      });
    });
  }

  afterEach(async () => {
    server?.closeAllConnections?.();
    await new Promise<void>((r) => server?.close(() => r()) ?? r());
  });

  function wsConnect(): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`);
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  }

  /** Initialize the ACP connection and resolve once the init reply lands. （ACP 接続を初期化し、初期化の応答が届いたら解決する） */
  function initialize(ws: WebSocket): Promise<void> {
    return new Promise((resolve) => {
      ws.once('message', () => resolve());
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {},
        }),
      );
    });
  }

  // 【補足】正常系の端から端までの往復。WS クライアントは mcp_message にはハンドシェイク応答を返し、
  // mcp_registered / mcp_error を受けたら登録完了の Promise を解決する。
  it('round-trips register → tools/list → tools/call over the WS', async () => {
    await startServer({ clientMcpOverWs: true });
    const ws = await wsConnect();
    await initialize(ws);

    // The client (extension side) answers the daemon's MCP handshake frames
    // and collects the daemon's ack frames.
    // クライアント（拡張側）がデーモンの MCP ハンドシェイクフレームに答え、デーモンからの確認応答（ack）フレームを集める。
    const acks: Array<Record<string, unknown>> = [];
    const registered = new Promise<Record<string, unknown>>((resolve) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg['type'] === 'mcp_message') {
          // Daemon → client MCP request: answer it.
          // デーモン → クライアントへの MCP リクエスト: これに答える。
          const reply = answerHandshakeFrame(
            msg as unknown as {
              id: string;
              server: string;
              payload: { id?: number | string; method?: string };
            },
          );
          if (reply) {
            ws.send(JSON.stringify({ type: 'mcp_message', ...reply }));
          }
        } else if (msg['type'] === 'mcp_registered') {
          acks.push(msg);
          resolve(msg);
        } else if (msg['type'] === 'mcp_error') {
          acks.push(msg);
          resolve(msg);
        }
      });
    });

    ws.send(JSON.stringify({ type: 'mcp_register', server: 'chrome-tools' }));

    const ack = await registered;
    // (a) daemon registered the runtime server, with the discovered catalog.
    // (a) デーモンが、探索したツール一覧とともにランタイムサーバーを登録した。
    expect(ack['type']).toBe('mcp_registered');
    expect(ack['server']).toBe('chrome-tools');
    expect(ack['toolCount']).toBe(1);

    // (b) the agent's MCP client can list + call the client-hosted tool — all
    // through the WS-carried mcp_message round-trip.
    // (b) エージェントの MCP クライアントが、クライアントがホストするツールを一覧・呼び出しできる。
    // すべて WS で運ばれる mcp_message の往復を通じて行われる。
    const agent = provider.clients.get('chrome-tools')!;
    expect(provider.lastToolList?.tools.map((t) => t.name)).toContain(
      'chrome_read_page',
    );
    const result = await agent.callTool({
      name: 'chrome_read_page',
      arguments: { selector: '#main' },
    });
    expect(result.content).toEqual([
      { type: 'text', text: 'page-text-from-browser' },
    ]);

    ws.close();
  });

  // 【補足】機能は有効でもプロバイダーが注入されていなければ、登録要求は 'not_wired'（未配線）エラーで拒否されること。
  it('rejects mcp_register with not_wired when no provider is injected', async () => {
    await startServer({ clientMcpOverWs: true, withProvider: false });
    const ws = await wsConnect();
    await initialize(ws);

    const errReply = new Promise<Record<string, unknown>>((resolve) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg['type'] === 'mcp_error' || msg['type'] === 'mcp_registered') {
          resolve(msg);
        }
      });
    });
    ws.send(JSON.stringify({ type: 'mcp_register', server: 'chrome-tools' }));
    const reply = await errReply;
    expect(reply['type']).toBe('mcp_error');
    expect(reply['code']).toBe('not_wired');
    ws.close();
  });

  // 【補足】機能が無効（clientMcpOverWs: false）なら mcp_* フレームは特別扱いされず、普通の JSON-RPC として不正扱いになること。
  it('ignores client-MCP frames when the feature is disabled', async () => {
    await startServer({ clientMcpOverWs: false });
    const ws = await wsConnect();
    await initialize(ws);

    // With the feature off, the frame is not a valid JSON-RPC envelope, so the
    // server replies with a JSON-RPC parse/validation error rather than an
    // mcp_* ack.
    // 機能が無効なら、このフレームは有効な JSON-RPC の封筒ではないので、サーバーは mcp_* の確認応答ではなく
    // JSON-RPC の解析/検証エラーを返す。
    const reply = await new Promise<Record<string, unknown>>((resolve) => {
      ws.once('message', (data) =>
        resolve(JSON.parse(data.toString()) as Record<string, unknown>),
      );
      ws.send(JSON.stringify({ type: 'mcp_register', server: 'chrome-tools' }));
    });
    expect(reply['type']).toBeUndefined();
    expect(reply['error']).toBeDefined();
    ws.close();
  });

  // 【補足】ACP の initialize 前に登録しようとすると 'not_initialized' で拒否されること（手順の順序を強制）。
  it('rejects mcp_register before initialize', async () => {
    await startServer({ clientMcpOverWs: true });
    const ws = await wsConnect();
    const reply = await new Promise<Record<string, unknown>>((resolve) => {
      ws.once('message', (data) =>
        resolve(JSON.parse(data.toString()) as Record<string, unknown>),
      );
      ws.send(JSON.stringify({ type: 'mcp_register', server: 'chrome-tools' }));
    });
    expect(reply['type']).toBe('mcp_error');
    expect(reply['code']).toBe('not_initialized');
    ws.close();
  });

  // 【補足】WS 接続が閉じたら、その接続で登録したクライアント MCP サーバーが自動で解除されること（残骸防止）。
  it('tears down the client-hosted server on WS close', async () => {
    await startServer({ clientMcpOverWs: true });
    const ws = await wsConnect();
    await initialize(ws);

    const registered = new Promise<void>((resolve) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg['type'] === 'mcp_message') {
          const reply = answerHandshakeFrame(
            msg as unknown as {
              id: string;
              server: string;
              payload: { id?: number | string; method?: string };
            },
          );
          if (reply) ws.send(JSON.stringify({ type: 'mcp_message', ...reply }));
        } else if (msg['type'] === 'mcp_registered') {
          resolve();
        }
      });
    });
    ws.send(JSON.stringify({ type: 'mcp_register', server: 'chrome-tools' }));
    await registered;
    expect(provider.clients.has('chrome-tools')).toBe(true);

    ws.close();
    // Wait for the close handler to run the teardown.
    // close ハンドラが後片付けを実行するのを待つ。vi.waitFor は条件が満たされるまで繰り返し確認する。
    await vi.waitFor(() => {
      expect(provider.clients.has('chrome-tools')).toBe(false);
    });
  });

  // 【補足】mcp_register に sessionId を付けると、そのスコープ（{ sessionId }）がそのままプロバイダーへ渡されること。
  it('binds a session-scoped registration and passes the scope through', async () => {
    await startServer({ clientMcpOverWs: true });
    const ws = await wsConnect();
    await initialize(ws);

    const registered = new Promise<Record<string, unknown>>((resolve) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg['type'] === 'mcp_message') {
          const reply = answerHandshakeFrame(
            msg as unknown as {
              id: string;
              server: string;
              payload: { id?: number | string; method?: string };
            },
          );
          if (reply) ws.send(JSON.stringify({ type: 'mcp_message', ...reply }));
        } else if (
          msg['type'] === 'mcp_registered' ||
          msg['type'] === 'mcp_error'
        ) {
          resolve(msg);
        }
      });
    });
    ws.send(
      JSON.stringify({
        type: 'mcp_register',
        server: 'local-files',
        sessionId: 'session-1',
      }),
    );

    const ack = await registered;
    expect(ack['type']).toBe('mcp_registered');
    expect(provider.registerScopes.get('local-files')).toEqual({
      sessionId: 'session-1',
    });
    ws.close();
  });

  // 【補足】空文字など不正な sessionId は 'invalid_session_id' で拒否し、プロバイダーを一切呼ばないこと（入力検証が先）。
  it('rejects a malformed sessionId without touching the provider', async () => {
    await startServer({ clientMcpOverWs: true });
    const ws = await wsConnect();
    await initialize(ws);

    const reply = await new Promise<Record<string, unknown>>((resolve) => {
      ws.once('message', (data) =>
        resolve(JSON.parse(data.toString()) as Record<string, unknown>),
      );
      ws.send(
        JSON.stringify({
          type: 'mcp_register',
          server: 'local-files',
          sessionId: '',
        }),
      );
    });
    expect(reply['type']).toBe('mcp_error');
    expect(reply['code']).toBe('invalid_session_id');
    expect(provider.registerScopes.size).toBe(0);
    ws.close();
  });

  // 【補足】セッション限定で登録したサーバーを接続終了時に解除するとき、登録時と同じスコープ（sessionId）を渡すこと。
  it('tears a session-scoped server down with the scope it was registered with', async () => {
    await startServer({ clientMcpOverWs: true });
    const ws = await wsConnect();
    await initialize(ws);

    const registered = new Promise<void>((resolve) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (msg['type'] === 'mcp_message') {
          const reply = answerHandshakeFrame(
            msg as unknown as {
              id: string;
              server: string;
              payload: { id?: number | string; method?: string };
            },
          );
          if (reply) ws.send(JSON.stringify({ type: 'mcp_message', ...reply }));
        } else if (msg['type'] === 'mcp_registered') {
          resolve();
        }
      });
    });
    ws.send(
      JSON.stringify({
        type: 'mcp_register',
        server: 'local-files',
        sessionId: 'session-1',
      }),
    );
    await registered;

    ws.close();
    // The dispose path must carry the remembered scope: removing a
    // session-scoped server without its session id would miss the session's
    // copy and leave the child holding a dead transport.
    // 破棄（dispose）の経路は記憶しておいたスコープを運ばなければならない。セッション id なしで
    // セッション限定サーバーを削除しようとすると、セッション側のコピーを取りこぼし、
    // 子プロセスが切れたトランスポートを握ったままになってしまう。
    await vi.waitFor(() => {
      expect(provider.unregisterScopes.get('local-files')).toEqual({
        sessionId: 'session-1',
      });
    });
  });
});

// 【補足】ClientMcpWsConnection 単体での、登録処理の競合とロールバックのテスト群（サーバーは起動しない）。
describe('client_mcp_over_ws connection-level register rollback', () => {
  // 【補足】送信フレームを frames に溜める ClientMcpWsConnection を作る。`as never` は送信関数の型を強制的に合わせるためのキャスト。
  function makeConnection(provider: ClientMcpServerProvider) {
    const frames: Array<Record<string, unknown>> = [];
    const conn = new ClientMcpWsConnection(
      ((frame: unknown) => {
        frames.push(frame as Record<string, unknown>);
      }) as never,
      provider,
    );
    return { conn, frames };
  }

  // 【補足】1 回目の登録だけ「保留中の Promise」を返し、テストから failFirstAdd()/resolveFirstAdd() で
  // 好きなタイミングで失敗/成功させられるプロバイダー。2 回目以降は即座に成功する。解除呼び出しは unregisterCalls に記録する。
  function controllableProvider() {
    let addCalls = 0;
    let failFirst: ((err: Error) => void) | undefined;
    let resolveFirst: ((value: { toolCount: number }) => void) | undefined;
    const unregisterCalls: Array<[string, ClientMcpServerScope | undefined]> =
      [];
    const provider: ClientMcpServerProvider = {
      registerClientMcpServer: async (_name, _send, _scope) => {
        addCalls += 1;
        if (addCalls === 1) {
          return new Promise<{ toolCount: number }>((resolve, reject) => {
            failFirst = reject;
            resolveFirst = resolve;
          });
        }
        return { toolCount: 1 };
      },
      unregisterClientMcpServer: async (name, scope) => {
        unregisterCalls.push([name, scope]);
      },
    };
    return {
      provider,
      unregisterCalls,
      failFirstAdd: () => failFirst!(new Error('late failure')),
      resolveFirstAdd: () => resolveFirst!({ toolCount: 1 }),
    };
  }

  // 【補足】1 回目の登録が処理中のまま解除 → 再登録が成功し、その後で 1 回目が遅れて失敗した場合、
  // 1 回目のロールバックが新しい登録を取り消してはならないこと。
  it('a stale late-failing register cannot undo a newer register', async () => {
    const { provider, unregisterCalls, failFirstAdd } = controllableProvider();
    const { conn } = makeConnection(provider);

    const first = conn.handleFrame({
      type: 'mcp_register',
      server: 'lf',
      sessionId: 'S',
    });
    await Promise.resolve();
    // Reconnect shape: unregister, then register again while add #1 is still
    // in flight.
    // 再接続の形: 追加 #1 がまだ処理中のうちに、解除してから再登録する。
    await conn.handleFrame({ type: 'mcp_unregister', server: 'lf' });
    const second = await conn.handleFrame({
      type: 'mcp_register',
      server: 'lf',
      sessionId: 'S',
    });
    expect(second).toMatchObject({ kind: 'registered' });

    // The stale attempt finally fails: its rollback must not touch the
    // survivor's registrar advertisement or scope entry. The only provider
    // teardown so far is the explicit unregister frame above.
    // 古い試行がようやく失敗する。そのロールバックは、生き残った登録のレジストラ上の公開やスコープのエントリに
    // 触れてはならない。ここまでのプロバイダー側の後片付けは、上の明示的な解除フレームによる 1 回だけである。
    failFirstAdd();
    expect(await first).toMatchObject({
      kind: 'error',
      code: 'register_failed',
    });
    expect(conn.registeredServers()).toContain('lf');
    expect(unregisterCalls).toEqual([['lf', { sessionId: 'S' }]]);
  });

  // 【補足】追加処理中に接続が破棄された場合、追加が後から成功しても結果は 'closed' エラーとし、
  // 追加されたサーバーを確実に解除すること。
  it('reports closed when dispose lands while the add is in flight', async () => {
    const { provider, unregisterCalls, resolveFirstAdd } =
      controllableProvider();
    const { conn } = makeConnection(provider);
    const first = conn.handleFrame({
      type: 'mcp_register',
      server: 'lf',
      sessionId: 'S',
    });
    await Promise.resolve();
    await conn.dispose();
    resolveFirstAdd();
    expect(await first).toMatchObject({ kind: 'error', code: 'closed' });
    // dispose's teardown plus the disposed-branch rollback both reach the
    // provider with the session scope.
    // dispose による後片付けと、「破棄済み」分岐でのロールバックの両方が、セッションスコープ付きでプロバイダーに届く。
    expect(unregisterCalls).toEqual([
      ['lf', { sessionId: 'S' }],
      ['lf', { sessionId: 'S' }],
    ]);
  });

  // 【補足】mcp_unregister フレームには sessionId が無くても、登録時に記憶したスコープで解除されること。
  it('unregister tears down with the scope the register used', async () => {
    const unregisterCalls: Array<[string, ClientMcpServerScope | undefined]> =
      [];
    const provider: ClientMcpServerProvider = {
      registerClientMcpServer: async () => ({ toolCount: 1 }),
      unregisterClientMcpServer: async (name, scope) => {
        unregisterCalls.push([name, scope]);
      },
    };
    const { conn } = makeConnection(provider);
    await conn.handleFrame({
      type: 'mcp_register',
      server: 'lf',
      sessionId: 'S',
    });
    await conn.handleFrame({ type: 'mcp_unregister', server: 'lf' });
    expect(unregisterCalls).toEqual([['lf', { sessionId: 'S' }]]);
    expect(conn.registeredServers()).toEqual([]);
  });
});
