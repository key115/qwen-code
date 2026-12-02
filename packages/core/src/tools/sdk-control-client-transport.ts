/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SdkControlClientTransport - MCP Client transport for SDK MCP servers
 *
 * This transport enables CLI's MCP client to connect to SDK MCP servers
 * through the control plane. Messages are routed:
 *
 * CLI MCP Client → SdkControlClientTransport → sendMcpMessage() →
 * control_request (mcp_message) → SDK → control_response → onmessage → CLI
 *
 * Unlike StdioClientTransport which spawns a subprocess, this transport
 * communicates with SDK MCP servers running in the SDK process.
 *
 * 日本語
 * SdkControlClientTransport — SDK MCP サーバー用の MCP クライアントトランスポート。
 *
 * このトランスポートにより、CLI の MCP クライアントがコントロールプレーン（control plane）を経由して
 * SDK MCP サーバーに接続できる。メッセージの経路は次のとおり:
 *
 * CLI MCP クライアント → SdkControlClientTransport → sendMcpMessage() →
 * control_request (mcp_message) → SDK → control_response → onmessage → CLI
 *
 * サブプロセスを起動する StdioClientTransport と異なり、このトランスポートは
 * SDK プロセス内で動作する SDK MCP サーバーと通信する。
 *
 * 【補足】このファイルの役割: SDK（TypeScript/Python SDK 等）利用者が自分のプロセス内に定義した
 * MCP サーバー（type: 'sdk'）を、CLI 側の MCP クライアントから通常の MCP サーバーと同じように扱うための
 * アダプター。packages/core/src/tools/mcp-client.ts のトランスポート生成処理（type: 'sdk' の分岐）で
 * new される。sendMcpMessage コールバックの実体は CLI 側の
 * packages/cli/src/nonInteractive/control/controllers/sdkMcpController.ts や、デーモン経由なら
 * packages/cli/src/serve/acp-http/client-mcp-sender-registry.ts が提供する。
 * 「リクエストを送ると、対応するレスポンスが Promise で返る」RPC 形式のコールバックを、
 * MCP SDK の Transport インターフェース（send() と onmessage の非同期メッセージ形式）に変換している点が要点。
 */

import {
  isJSONRPCRequest,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('MCP_SDK_TRANSPORT');

/**
 * Callback to send MCP messages to SDK via control plane
 * Returns the MCP response from the SDK
 *
 * 日本語
 * コントロールプレーン経由で MCP メッセージを SDK に送るコールバック。
 * SDK からの MCP レスポンスを返す。
 * 【補足】通知（notification）を送った場合も Promise は解決されるが、その値は MCP のレスポンスではなく
 * コントロールプレーン上の受領確認（ack）である（send() 内の処理を参照）。
 */
export type SendMcpMessageCallback = (
  serverName: string,
  message: JSONRPCMessage,
) => Promise<JSONRPCMessage>;

// 【補足】コンストラクタ引数。serverName は SDK 側で MCP サーバーを特定する名前、
// debugMode は互換性のためだけに残っている（コンストラクタ内のコメント参照）。
export interface SdkControlClientTransportOptions {
  serverName: string;
  sendMcpMessage: SendMcpMessageCallback;
  debugMode?: boolean;
}

/**
 * MCP Client Transport for SDK MCP servers
 *
 * Implements the @modelcontextprotocol/sdk Transport interface to enable
 * CLI's MCP client to connect to SDK MCP servers via the control plane.
 *
 * 日本語
 * SDK MCP サーバー用の MCP クライアントトランスポート。
 *
 * @modelcontextprotocol/sdk の Transport インターフェースを実装し、CLI の MCP クライアントが
 * コントロールプレーン経由で SDK MCP サーバーに接続できるようにする。
 * 【補足】`implements Transport` とは書いていないが、TypeScript は構造的型付け（structural typing）なので、
 * 必要なメソッド・プロパティ（start/send/close/onmessage 等）を持っていれば Transport として渡せる
 * （Java の名前的型付けとの違い）。
 */
export class SdkControlClientTransport {
  private serverName: string;
  private sendMcpMessage: SendMcpMessageCallback;
  private started = false;
  // 【補足】応答待ちの JSON-RPC リクエストを id で管理する表。値オブジェクトの cancelled フラグは、
  // notifications/cancelled を送った時点で true にされ、遅れて届いたレスポンスを捨てる判断に使う。
  private readonly pending = new Map<string | number, { cancelled: boolean }>();

  // Transport interface callbacks
  // （Transport インターフェースのコールバック。MCP SDK の Client が接続時に代入する）
  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;

  constructor(options: SdkControlClientTransportOptions) {
    this.serverName = options.serverName;
    this.sendMcpMessage = options.sendMcpMessage;
    // Note: debugMode option is preserved for API compatibility but no longer used
    // since debugLogger now always writes to the session logfile
    // 注: debugMode オプションは API 互換性のために残しているが、もう使われていない。
    // debugLogger が常にセッションのログファイルに書き込むようになったため。
  }

  /**
   * Start the transport
   * For SDK transport, this just marks it as ready - no subprocess to spawn
   *
   * 日本語
   * トランスポートを開始する。
   * SDK トランスポートでは準備完了の印を付けるだけ（起動すべきサブプロセスは無い）。
   * 【補足】2 回目以降の呼び出しは何もしない（冪等）。
   */
  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    this.started = true;
    debugLogger.debug(`Started for server '${this.serverName}'`);
  }

  /**
   * Send a message to the SDK MCP server via control plane
   *
   * Routes the message through the control plane and delivers
   * the response via onmessage callback.
   *
   * 日本語
   * コントロールプレーン経由で SDK MCP サーバーにメッセージを送る。
   *
   * メッセージをコントロールプレーンに流し、レスポンスを onmessage コールバックで配送する。
   *
   * 【補足】処理の流れ:
   * 1. 未開始なら例外。
   * 2. JSON-RPC リクエスト（id を持つもの）なら pending に登録する。
   * 3. 送るのが notifications/cancelled（キャンセル通知）なら、対象 requestId の pending に cancelled=true を立てる。
   * 4. sendMcpMessage() の完了を await し、元がリクエストかつ未キャンセルの場合だけ onmessage に渡す。
   * 5. 失敗時はキャンセル済みなら黙って終了、そうでなければ onerror に通知した上で再 throw する。
   * 6. finally で pending から自分のエントリを除去する（同じ id で新しいエントリに置き換わっていたら消さない）。
   */
  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.started) {
      throw new Error(
        `SdkControlClientTransport (${this.serverName}) not started. Call start() first.`,
      );
    }

    debugLogger.debug(
      `Sending message to '${this.serverName}': ${JSON.stringify(message)}`,
    );

    const request = isJSONRPCRequest(message)
      ? { id: message.id, cancelled: false }
      : undefined;
    if (request) this.pending.set(request.id, request);
    if ('method' in message && message.method === 'notifications/cancelled') {
      const id = message.params?.['requestId'];
      if (typeof id === 'string' || typeof id === 'number') {
        const pending = this.pending.get(id);
        if (pending) pending.cancelled = true;
      }
    }

    try {
      // Send message to SDK and wait for response
      // SDK にメッセージを送り、レスポンスを待つ
      const response = await this.sendMcpMessage(this.serverName, message);

      debugLogger.debug(
        `Received response from '${this.serverName}': ${JSON.stringify(response)}`,
      );

      // Control-plane notification acks and late cancelled replies are not MCP
      // responses: the SDK has no response handler for either of them.
      // コントロールプレーンの通知受領確認（ack）と、キャンセル後に遅れて届いた応答は MCP のレスポンスではない:
      // MCP SDK 側にはどちらに対応するレスポンスハンドラーも存在しない。
      // 【補足】そのため onmessage に渡すのは、元がリクエストでかつキャンセルされていない場合に限る。
      // 【推測】渡してしまうと MCP SDK の Client が「未知の id への応答」としてエラー扱いする。
      if (request && !request.cancelled) {
        this.onmessage?.(response);
      }
    } catch (error) {
      if (request?.cancelled) return;
      debugLogger.error(`Error sending to '${this.serverName}': ${error}`);

      if (this.onerror) {
        this.onerror(error instanceof Error ? error : new Error(String(error)));
      }

      throw error;
    } finally {
      if (request && this.pending.get(request.id) === request) {
        this.pending.delete(request.id);
      }
    }
  }

  /**
   * Close the transport
   *
   * 日本語
   * トランスポートを閉じる。【補足】開始済みの場合だけ started を落として onclose を呼ぶ。
   */
  async close(): Promise<void> {
    if (!this.started) {
      return;
    }

    this.started = false;
    debugLogger.debug(`Closed for server '${this.serverName}'`);

    if (this.onclose) {
      this.onclose();
    }
  }

  /**
   * Check if transport is started
   * （トランスポートが開始済みかを返す）
   */
  isStarted(): boolean {
    return this.started;
  }

  /**
   * Get server name
   * （サーバー名を返す）
   */
  getServerName(): string {
    return this.serverName;
  }
}
