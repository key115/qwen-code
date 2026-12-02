/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SDK MCP Controller
 *
 * Handles MCP communication between CLI MCP clients and SDK MCP servers:
 * - Provides sendSdkMcpMessage callback for CLI → SDK MCP message routing
 * - mcp_server_status: Returns status of SDK MCP servers
 *
 * Message Flow (CLI MCP Client → SDK MCP Server):
 * CLI MCP Client → SdkControlClientTransport.send() →
 * sendSdkMcpMessage callback → control_request (mcp_message) → SDK →
 * SDK MCP Server processes → control_response → CLI MCP Client
 *
 * 日本語
 * SDK MCP Controller
 *
 * CLI 側の MCP クライアントと SDK 側の MCP サーバーの間の MCP 通信を扱う:
 * - CLI → SDK の MCP メッセージ転送用に sendSdkMcpMessage コールバックを提供する
 * - mcp_server_status: SDK MCP サーバーの状態を返す
 *
 * メッセージの流れ（CLI MCP クライアント → SDK MCP サーバー）:
 * CLI MCP クライアント → SdkControlClientTransport.send() →
 * sendSdkMcpMessage コールバック → control_request（mcp_message）→ SDK →
 * SDK MCP サーバーが処理 → control_response → CLI MCP クライアント
 */

// 【補足】このファイルの役割: 「SDK MCP サーバー」とは、SDK を使うホストアプリのプロセス内で動く MCP サーバー
// （ホストが独自ツールを提供する仕組み）のこと。CLI からは別プロセスなので、MCP の JSON-RPC メッセージを
// stdio の制御プロトコル（mcp_message）に包んで中継する。
// - SDK MCP サーバー名は initialize 時に systemController.ts が context.sdkMcpServers に登録する。
// - createSendSdkMcpMessage() は packages/cli/src/nonInteractive/session.ts で取得され、
//   Config 経由で MCP クライアント側のトランスポート（SdkControlClientTransport）に渡される。
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { BaseController } from './baseController.js';
import type {
  ControlRequestPayload,
  CLIControlMcpMessageRequest,
} from '../../types.js';

const MCP_REQUEST_TIMEOUT = 30_000; // 30 seconds （30 秒。SDK MCP サーバーへの 1 メッセージの応答待ち上限）

export class SdkMcpController extends BaseController {
  /**
   * Handle SDK MCP control requests from ControlDispatcher
   *
   * Note: mcp_message requests are NOT handled here. CLI MCP clients
   * send messages via the sendSdkMcpMessage callback directly, not
   * through the control dispatcher.
   *
   * 日本語
   * ControlDispatcher から届いた SDK MCP 関連の制御リクエストを処理する。
   *
   * 注: mcp_message リクエストはここでは処理しない。CLI の MCP クライアントは制御ディスパッチャーを経由せず、
   * sendSdkMcpMessage コールバックで直接メッセージを送る。
   */
  protected async handleRequestPayload(
    payload: ControlRequestPayload,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    switch (payload.subtype) {
      case 'mcp_server_status':
        return this.handleMcpStatus();

      default:
        throw new Error(`Unsupported request subtype in SdkMcpController`);
    }
  }

  /**
   * Handle mcp_server_status request
   *
   * Returns status of all registered SDK MCP servers.
   * SDK servers are considered "connected" if they are registered.
   *
   * 日本語
   * mcp_server_status リクエストを処理する。
   * 登録済みのすべての SDK MCP サーバーの状態を返す。
   * SDK サーバーは登録されていれば「接続済み（connected）」とみなす。
   */
  private async handleMcpStatus(): Promise<Record<string, unknown>> {
    const status: Record<string, string> = {};

    for (const serverName of this.context.sdkMcpServers) {
      // SDK MCP servers are "connected" once registered since they run in SDK process
      // SDK MCP サーバーは SDK プロセス内で動くため、登録された時点で「接続済み」とする
      status[serverName] = 'connected';
    }

    return {
      subtype: 'mcp_server_status',
      status,
    };
  }

  /**
   * Send MCP message to SDK server via control plane
   *
   *
   * 日本語
   * 制御プレーン経由で SDK サーバーへ MCP メッセージを送る。
   * 【補足】応答の response.mcp_response を MCP の JSON-RPC 応答として取り出し、無ければ例外にする。
   *
   * @param serverName - Name of the SDK MCP server（SDK MCP サーバー名）
   * @param message - MCP JSON-RPC message to send（送信する MCP JSON-RPC メッセージ）
   * @returns MCP JSON-RPC response from SDK server（SDK サーバーからの MCP JSON-RPC 応答）
   */
  private async sendMcpMessageToSdk(
    serverName: string,
    message: JSONRPCMessage,
  ): Promise<JSONRPCMessage> {
    this.debugLogger.debug(
      `[SdkMcpController] Sending MCP message to SDK server '${serverName}':`,
      JSON.stringify(message),
    );

    // Capture the current turn now. A later turn may become active while this
    // request is still pending, but interrupt must continue to target the turn
    // that created the request.
    // 現在のターンをこの時点で捕捉する。このリクエストが保留中の間に後続のターンがアクティブになることがあるが、
    // 中断（interrupt）は引き続き、このリクエストを作ったターンを対象にしなければならない。
    const signal = this.getTurnRequestAbortSignal();

    // Send control request to SDK with the MCP message
    // MCP メッセージを載せた制御リクエストを SDK に送る
    const response = await this.sendControlRequest(
      {
        subtype: 'mcp_message',
        server_name: serverName,
        message: message as CLIControlMcpMessageRequest['message'],
      },
      MCP_REQUEST_TIMEOUT,
      signal,
    );

    // Extract MCP response from control response
    // 制御応答から MCP の応答を取り出す
    const responsePayload = response.response as Record<string, unknown>;
    const mcpResponse = responsePayload?.['mcp_response'] as JSONRPCMessage;

    if (!mcpResponse) {
      throw new Error(
        `Invalid MCP response from SDK for server '${serverName}'`,
      );
    }

    this.debugLogger.debug(
      `[SdkMcpController] Received MCP response from SDK server '${serverName}':`,
      JSON.stringify(mcpResponse),
    );

    return mcpResponse;
  }

  /**
   * Create a callback function for sending MCP messages to SDK servers.
   *
   * This callback is used by McpClientManager/SdkControlClientTransport to send
   * MCP messages from CLI MCP clients to SDK MCP servers via the control plane.
   *
   *
   * 日本語
   * SDK サーバーへ MCP メッセージを送るためのコールバック関数を作る。
   *
   * このコールバックは McpClientManager / SdkControlClientTransport が使い、CLI の MCP クライアントから
   * SDK の MCP サーバーへ、制御プレーン経由で MCP メッセージを送る。
   * 【補足】アロー関数で包むことで this（このコントローラー）が束縛されたまま外部に渡せる。
   *
   * @returns A function that sends MCP messages to SDK and returns the response（MCP メッセージを SDK に送り、応答を返す関数）
   */
  createSendSdkMcpMessage(): (
    serverName: string,
    message: JSONRPCMessage,
  ) => Promise<JSONRPCMessage> {
    return (serverName: string, message: JSONRPCMessage) =>
      this.sendMcpMessageToSdk(serverName, message);
  }
}
