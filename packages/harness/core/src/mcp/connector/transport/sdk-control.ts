/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview SDK MCP transport — CLI side.
 *
 * Bridges an in-process MCP server hosted by the SDK (e.g. registered via
 * `createSdkMcpServer({tools})` in the SDK consumer) to a normal MCP
 * `Client` running inside the CLI process.
 *
 * Every JSON-RPC request the client wants to send is wrapped in a
 * `control_request{subtype:'mcp_message', server_name, message}` envelope
 * and shipped over stdout to the SDK process. The SDK runs the message
 * against its `McpServer` instance and replies with
 * `control_response{response: { mcp_response: <JSONRPCMessage> }}`. The
 * caller-supplied `sendMcpMessage` callback handles the request/response
 * correlation (typically via `PendingRequestManager`).
 *
 * 日本語
 * SDK MCP トランスポート（CLI 側）。
 *
 * SDK がホストするインプロセス MCP サーバー（例: SDK 利用側で
 * `createSdkMcpServer({tools})` によって登録されたもの）と、CLI プロセス内で動く通常の
 * MCP `Client` とを橋渡しする。
 *
 * クライアントが送りたい JSON-RPC リクエストはすべて
 * `control_request{subtype:'mcp_message', server_name, message}` という封筒（envelope）に
 * 包まれ、標準出力経由で SDK プロセスへ送られる。SDK はそのメッセージを自身の `McpServer`
 * インスタンスで処理し、`control_response{response: { mcp_response: <JSONRPCMessage> }}` で
 * 返信する。リクエストとレスポンスの対応付け（correlation）は、呼び出し側が渡す
 * `sendMcpMessage` コールバックが担う（通常は `PendingRequestManager` を利用）。
 *
 * 【補足】全体像:
 *   CLI 内 MCP Client → SdkControlClientTransport.send() → sendMcpMessage（stdout へ書き出し）
 *   → SDK プロセスの McpServer が処理 → stdin に control_response → Promise が解決
 *   → onmessage(response) で Client に返す。
 *   ネットワークや子プロセスを使わず、既存の CLI⇔SDK 間の制御チャネルに相乗りするのがポイント。
 *   このトランスポートは ../sdkHostedConnector.ts からも生成される。
 */

import { Client } from '@modelcontextprotocol/client';
import type { Transport  } from '@modelcontextprotocol/client';
import type { JSONRPCMessage } from '@modelcontextprotocol/client';

import {
  createSdkMcpServerConfig,
  type MCPServerConfig,
  type McpToolRuntimeOverride,
} from '../../../config/config.js';
import type { DiscoveredMCPTool, McpToolCaller } from '../../tools/mcp-tool.js';
import { discoverTools } from '../../tools/mcp-tool.js';
import type { McpClientContext } from '../../mcpClientContext.js';
import { runLogger } from '../../../utils/runLogger.js';
import { BRAND_FIXED_CLI_BIN } from '../../../config/brand.js';

/**
 * Callback used by {@link SdkControlClientTransport} to ship a JSON-RPC
 * message to the SDK process and await its response. Implementations
 * typically build a `control_request{subtype:'mcp_message'}` envelope and
 * resolve when the matching `control_response` arrives on stdin.
 *
 * 日本語
 * {@link SdkControlClientTransport} が JSON-RPC メッセージを SDK プロセスへ送り、その応答を
 * 待つために使うコールバック。実装は通常 `control_request{subtype:'mcp_message'}` の封筒を作り、
 * 対応する `control_response` が stdin に届いた時点で resolve する。
 * 【補足】TypeScript の関数型エイリアス（Java の関数型インターフェースに相当）。
 */
export type SendMcpMessageCallback = (
  serverName: string,
  message: JSONRPCMessage,
) => Promise<JSONRPCMessage>;

/**
 * CLI-side transport for an SDK-hosted MCP server.
 *
 * Implements the MCP `Transport` interface but does not own a socket or a
 * subprocess — every `send()` is a request/response round-trip over the
 * structured-IO control protocol, completed by `sendMcpMessage`.
 *
 * 日本語
 * SDK ホスト型 MCP サーバー用の CLI 側トランスポート。
 *
 * MCP の `Transport` インターフェースを実装するが、ソケットもサブプロセスも持たない。
 * `send()` のたびに、構造化 IO（structured-IO）の制御プロトコル上で 1 往復の
 * リクエスト／レスポンスを行い、`sendMcpMessage` がそれを完了させる。
 */
export class SdkControlClientTransport implements Transport {
  private isClosed = false;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(
    private readonly serverName: string,
    private readonly sendMcpMessage: SendMcpMessageCallback,
  ) {}

  async start(): Promise<void> {
    // No-op: the underlying transport is the parent process's stdio,
    // which is already open by the time we're constructed.
    // 日本語: 何もしない。実際の通信路は親プロセスの標準入出力で、このオブジェクトが
    // 生成される時点で既に開いているため。
  }

  async send(message: JSONRPCMessage): Promise<void> {
    // 【補足】送信は「応答が返るまで await する同期的な往復」。失敗時は onerror に通知したうえで
    // 呼び出し元（MCP Client）にも例外を再送出する。
    if (this.isClosed) {
      throw new Error('SdkControlClientTransport is closed');
    }

    let response: JSONRPCMessage;
    try {
      response = await this.sendMcpMessage(this.serverName, message);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.onerror?.(err);
      throw err;
    }

    // The MCP Client expects responses (and notifications) to arrive via
    // onmessage. Notifications from the server side would also flow here.
    // 日本語: MCP Client はレスポンス（と通知）が onmessage 経由で届くことを期待している。
    // サーバー側からの通知もここを通ることになる。
    this.onmessage?.(response);
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    this.onclose?.();
  }
}

/**
 * Result of {@link setupSdkMcpClients}.
 *
 * 日本語: {@link setupSdkMcpClients} の戻り値。
 */
export interface SdkMcpClientSetupResult {
  /** Tools discovered from each connected SDK MCP server, ready for the registry. （接続できた各 SDK MCP サーバーから検出したツール。ツールレジストリへそのまま登録できる） */
  tools: DiscoveredMCPTool[];
  /** Per-server connection record (for status/disconnect bookkeeping). （サーバーごとの接続記録。状態表示や切断処理の管理用） */
  connections: SdkMcpConnection[];
}

// 【補足】1 サーバー分の接続情報。cleanup() で MCP Client を閉じる（失敗しても警告ログのみ）。
export interface SdkMcpConnection {
  serverName: string;
  config: MCPServerConfig;
  client: Client;
  transport: SdkControlClientTransport;
  cleanup: () => Promise<void>;
}

interface SetupOptions {
  clientVersion: string;
  cliConfig: McpClientContext;
  toolOverridesByServer?: Record<
    string,
    Record<string, McpToolRuntimeOverride>
  >;
}

/**
 * Connect an MCP `Client` to each named SDK-hosted server, then discover its
 * tools so they can be merged into the CLI's tool registry.
 *
 * Failures for any individual server are logged and skipped — the rest still come up.
 *
 * 日本語
 * 指定された各 SDK ホスト型サーバーに MCP `Client` を接続し、そのツールを検出して
 * CLI のツールレジストリへ統合できるようにする。
 *
 * 個々のサーバーの失敗はログに出してスキップし、他のサーバーは引き続き接続される。
 *
 * 【補足】処理の流れ（サーバーごとに並行実行）:
 *   1. SdkControlClientTransport と MCP Client を作り connect（initialize ハンドシェイク）
 *   2. SDK サーバー用の設定（ツール上書き設定込み）を作成
 *   3. サーバーが tools 機能を持っていれば discoverTools() でツール一覧を取得
 *   4. 接続記録とツールを返す
 * Promise.allSettled は全 Promise の成否をまとめて待つ（1 つが失敗しても他を中断しない）。
 * 結果配列は serverNames と同じ順序なので、index でサーバー名を対応付けている。
 * 【推測】リポジトリ内に本番コードからの呼び出しは見当たらず、現在は主に
 * ../sdkHostedConnector.ts 経由の接続が使われている。
 */
export async function setupSdkMcpClients(
  serverNames: string[],
  sendMcpMessage: SendMcpMessageCallback,
  options: SetupOptions,
): Promise<SdkMcpClientSetupResult> {
  const tools: DiscoveredMCPTool[] = [];
  const connections: SdkMcpConnection[] = [];

  const results = await Promise.allSettled(
    serverNames.map(async (serverName) => {
      const startedAt = Date.now();
      runLogger.log('[SdkMcp]', {
        server: serverName,
        phase: 'connect',
        event: 'started',
      });
      const transport = new SdkControlClientTransport(
        serverName,
        sendMcpMessage,
      );
      const client = new Client(
        {
          name: `${BRAND_FIXED_CLI_BIN}-sdk-bridge`,
          version: options.clientVersion,
        },
        {
          capabilities: {},
        },
      );

      await client.connect(transport);

      const config = createSdkMcpServerConfig(
        options.toolOverridesByServer?.[serverName],
      );
      // 【補足】検出したツールが実行時に呼ぶ関数。この Client 経由で tools/call を送る。
      const toolCaller: McpToolCaller = {
        callMcpTool: (params, callOpts) =>
          client.callTool(
            params as Parameters<Client['callTool']>[0],
            callOpts,
          ),
      };

      let discovered: DiscoveredMCPTool[] = [];
      const capabilities = client.getServerCapabilities();
      if (capabilities?.tools) {
        discovered = await discoverTools(
          serverName,
          config,
          client,
          toolCaller,
          options.cliConfig,
        );
      }

      const connection: SdkMcpConnection = {
        serverName,
        config,
        client,
        transport,
        cleanup: async () => {
          try {
            await client.close();
          } catch (error) {
            runLogger.warn(
              `[SdkMcp] Error closing client for "${serverName}":`,
              error,
            );
          }
        },
      };

      runLogger.log('[SdkMcp]', {
        server: serverName,
        phase: 'connect',
        event: 'finished',
        durationMs: Date.now() - startedAt,
        status: 'connected',
        tools: discovered.length,
      });
      return { connection, discoveredTools: discovered };
    }),
  );

  for (const [index, result] of results.entries()) {
    const name = serverNames[index];
    if (result.status === 'fulfilled') {
      connections.push(result.value.connection);
      tools.push(...result.value.discoveredTools);
    } else {
      runLogger.warn(
        `[SdkMcp] Failed to connect SDK MCP server "${name}":`,
        result.reason,
      );
    }
  }

  return { tools, connections };
}
