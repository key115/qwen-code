/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ClientMcpRegistrar,
  type ClientMcpFrame,
} from './client-mcp-registrar.js';
import { SdkControlClientTransport } from './sdk-control-client-transport.js';

/**
 * Reverse-channel round-trip test (issue #5626, Phase 2).
 *
 * This drives the REAL agent-side stack — a `@modelcontextprotocol/sdk`
 * `Client` over `SdkControlClientTransport`, the same transport `McpClient`
 * uses for SDK-type MCP servers — through `ClientMcpRegistrar`. The "client-
 * hosted" MCP server is a canned `McpServer` connected to an in-memory
 * transport. The registrar's `sendFrame` relays the agent's JSON-RPC into the
 * canned server; the canned server's replies are routed back via
 * `resolveMessage`. No LLM, no subprocess, no WS — just the `mcp_message`
 * round-trip itself.
 *
 * 日本語
 * 逆方向チャネル（reverse channel）の往復テスト（issue #5626、Phase 2）。
 *
 * エージェント側の「本物の」スタック — `SdkControlClientTransport`（`McpClient` が SDK 型 MCP サーバー用に
 * 使うのと同じトランスポート）上で動く `@modelcontextprotocol/sdk` の `Client` — を
 * `ClientMcpRegistrar` 経由で動かす。「クライアント側でホストされる」MCP サーバーは、
 * インメモリのトランスポートにつないだ作り置き（canned）の `McpServer`。レジストラの `sendFrame` が
 * エージェントの JSON-RPC を作り置きサーバーへ中継し、サーバーの応答は `resolveMessage` で戻される。
 * LLM もサブプロセスも WebSocket も使わず、`mcp_message` の往復そのものだけを検証する。
 */

// 【補足】このファイルの役割: client-mcp-registrar.ts（ClientMcpRegistrar）のテスト。
// 通常の MCP ではエージェントが MCP サーバーへ接続するが、ここではデーモンに接続したクライアント
// （例: Chrome 拡張機能）側がツールを提供し、エージェントからのリクエストを WebSocket 上の
// `mcp_message` フレームとして逆向きに送る。レジストラはリクエスト ID の対応付け・タイムアウト・
// 登録解除時の後始末を担当する。本番では packages/cli/src/serve/acp-http/client-mcp-ws.ts などが
// sendFrame を WebSocket 送信につなぎ、応答受信時に resolveMessage を呼ぶ。
// 流れ: MCP Client → SdkControlClientTransport → registrar.sendSdkMcpMessage → sendFrame（テストでは
// インメモリ中継）→ 作り置き McpServer → 応答 → registrar.resolveMessage → Client に結果が返る。

/**
 * Minimal server-side transport mirroring `SdkControlServerTransport`: the
 * registrar delivers frames into `handleMessage`, and the MCP Server's
 * `send()` hands the reply back to the supplied sink.
 *
 * 日本語
 * `SdkControlServerTransport` を模した最小限のサーバー側トランスポート。レジストラは
 * フレームを `handleMessage` に届け、MCP サーバーの `send()` は応答を渡された受け口（sink）へ返す。
 * 【補足】MCP SDK の Transport インターフェース（start/close/send と onmessage 等のコールバック）を
 * 満たす形にしてあり、McpServer.connect() にそのまま渡せる。
 */
class InMemoryServerTransport {
  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;

  constructor(private readonly sink: (message: JSONRPCMessage) => void) {}

  async start(): Promise<void> {}
  async close(): Promise<void> {
    this.onclose?.();
  }
  async send(message: JSONRPCMessage): Promise<void> {
    this.sink(message);
  }
  handleMessage(message: JSONRPCMessage): void {
    this.onmessage?.(message);
  }
}

/** Build a canned client-hosted MCP server exposing one echo tool. （エコー用ツールを 1 つだけ公開する、クライアント側ホスト想定の作り置き MCP サーバーを作る） */
// 【補足】chrome_read_page ツールは、引数 selector（zod で「省略可能な文字列」とスキーマ定義）を
// 埋め込んだ固定テキストを返すだけ。ready は server.connect() の完了を表す Promise。
function buildCannedServer(sink: (message: JSONRPCMessage) => void): {
  transport: InMemoryServerTransport;
  ready: Promise<void>;
} {
  const server = new McpServer({
    name: 'chrome-tools',
    version: '0.0.1',
  });
  server.tool(
    'chrome_read_page',
    'Read the current page text',
    { selector: z.string().optional() },
    async ({ selector }) => ({
      content: [
        {
          type: 'text',
          text: `page-text-for:${selector ?? 'body'}`,
        },
      ],
    }),
  );
  const transport = new InMemoryServerTransport(sink);
  const ready = server.connect(transport);
  return { transport, ready };
}

describe('ClientMcpRegistrar reverse channel', () => {
  // 【補足】MCP の 3 つの基本操作（initialize ハンドシェイク・tools/list・tools/call）が
  // レジストラ経由で往復し、最後に保留中リクエストが 0 件になる（取りこぼしやリークがない）ことを確認する。
  it('round-trips initialize / tools/list / tools/call through SdkControlClientTransport', async () => {
    // Correlate the JSON-RPC message id ↔ the registrar's frame id, exactly as
    // the real WS client echoes the frame id back on its reply. Requests carry
    // a JSON-RPC `id`; the matching response echoes it, so we map response
    // ids back to the frame id we recorded on the way out.
    // JSON-RPC メッセージの id とレジストラのフレーム id を対応付ける。本物の WS クライアントが
    // 応答にフレーム id をそのまま付けて返すのと同じ動きを再現するため。リクエストは JSON-RPC の
    // `id` を持ち、対応する応答も同じ id を返すので、送信時に記録したフレーム id へ応答 id から引き戻す。
    const jsonrpcIdToFrameId = new Map<string | number, string>();

    // Built before the registrar so its sendFrame can target it directly.
    // レジストラの sendFrame から直接呼べるよう、レジストラより先に作っておく。
    // 【補足】コールバック内で後から宣言する registrar を参照しているが、実際に呼ばれるのは
    // registrar 生成後（リクエスト送信後）なので問題ない（JavaScript のクロージャは実行時に変数を参照する）。
    const canned = buildCannedServer((message: JSONRPCMessage) => {
      // Server reply → resolve the pending request keyed by the frame id we
      // recorded for this JSON-RPC id (mirrors the client echoing the id).
      // サーバーの応答 → この JSON-RPC id に対して記録したフレーム id をキーに、保留中のリクエストを解決する
      // （クライアントが id をそのまま返す動きを模している）。
      const replyId = (message as { id?: string | number }).id;
      const frameId =
        replyId !== undefined ? jsonrpcIdToFrameId.get(replyId) : undefined;
      if (frameId !== undefined) {
        jsonrpcIdToFrameId.delete(replyId!);
        registrar.resolveMessage(frameId, message);
      }
    });
    const serverTransport = canned.transport;
    await canned.ready;

    // The registrar puts outbound agent→client frames on the "wire". The WS
    // hop is replaced by this in-memory relay into the canned MCP server.
    // レジストラは エージェント→クライアント 方向のフレームを「回線」に載せる。WS の区間は、
    // 作り置き MCP サーバーへのこのインメモリ中継で置き換えている。
    const registrar = new ClientMcpRegistrar({
      sendFrame: (frame: ClientMcpFrame) => {
        const payload = frame.payload as { id?: string | number };
        if (payload.id !== undefined) {
          jsonrpcIdToFrameId.set(payload.id, frame.id);
        }
        serverTransport.handleMessage(frame.payload);
      },
    });

    registrar.registerServer('chrome-tools');

    // The agent side: a real MCP Client over the SDK control transport, wired
    // to the registrar's sendSdkMcpMessage. This is exactly what McpClient
    // constructs for an isSdkMcpServerConfig server.
    // エージェント側: SDK 制御トランスポート上の本物の MCP Client を、レジストラの sendSdkMcpMessage に
    // つなぐ。これは McpClient が isSdkMcpServerConfig なサーバーに対して組み立てるものとまったく同じ。
    const transport = new SdkControlClientTransport({
      serverName: 'chrome-tools',
      sendMcpMessage: registrar.sendSdkMcpMessage,
    });
    const client = new Client({ name: 'agent', version: '0.0.1' });

    // connect() performs the MCP `initialize` handshake over the channel.
    // connect() はこのチャネル上で MCP の `initialize` ハンドシェイクを行う。
    await client.connect(transport);

    // tools/list → the canned catalog.
    // tools/list → 作り置きのツール一覧が返る。
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain('chrome_read_page');

    // tools/call → the client-hosted executor result.
    // tools/call → クライアント側で実行されたツールの結果が返る。
    const result = await client.callTool({
      name: 'chrome_read_page',
      arguments: { selector: '#main' },
    });
    expect(result.content).toEqual([
      { type: 'text', text: 'page-text-for:#main' },
    ]);

    expect(registrar.pendingCount()).toBe(0);
    await client.close();
    registrar.close();
  });

  // 【補足】登録されていないサーバー名への送信は即座に失敗すること（応答の来ない宛先で待ち続けない）。
  it('rejects sends for unregistered servers', async () => {
    const registrar = new ClientMcpRegistrar({ sendFrame: () => {} });
    await expect(
      registrar.sendSdkMcpMessage('ghost', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      } as JSONRPCMessage),
    ).rejects.toThrow(/not registered/);
  });

  // 【補足】応答待ちのリクエストがある状態でサーバーを登録解除すると、その Promise が reject され、
  // 保留件数が 0 に戻ること。これが無いと、クライアント切断時にツール呼び出しが永遠に待ち続ける。
  it('rejects pending requests on unregister', async () => {
    const registrar = new ClientMcpRegistrar({
      // Never resolve — simulate a silent client.
      // 決して応答しない — 黙ったままのクライアントを模す。
      sendFrame: () => {},
    });
    registrar.registerServer('chrome-tools');
    const inflight = registrar.sendSdkMcpMessage('chrome-tools', {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/list',
    } as JSONRPCMessage);
    expect(registrar.pendingCount()).toBe(1);
    registrar.unregisterServer('chrome-tools');
    await expect(inflight).rejects.toThrow(/unregistered/);
    expect(registrar.pendingCount()).toBe(0);
  });

  // 【補足】close(理由) で全サーバーの保留中リクエストが、その理由（例: ソケット切断）付きで reject されること。
  it('rejects all pending on close', async () => {
    const registrar = new ClientMcpRegistrar({ sendFrame: () => {} });
    registrar.registerServer('a');
    registrar.registerServer('b');
    const p1 = registrar.sendSdkMcpMessage('a', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    } as JSONRPCMessage);
    const p2 = registrar.sendSdkMcpMessage('b', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    } as JSONRPCMessage);
    registrar.close('socket gone');
    await expect(p1).rejects.toThrow(/socket gone/);
    await expect(p2).rejects.toThrow(/socket gone/);
    expect(registrar.pendingCount()).toBe(0);
  });

  // 【補足】応答しないクライアントに対し、messageTimeoutMs（ここでは 20ms に短縮）経過でタイムアウトすること。
  it('times out a silent client', async () => {
    const registrar = new ClientMcpRegistrar({
      sendFrame: () => {},
      messageTimeoutMs: 20,
    });
    registrar.registerServer('slow');
    await expect(
      registrar.sendSdkMcpMessage('slow', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      } as JSONRPCMessage),
    ).rejects.toThrow(/did not respond/);
  });
});
