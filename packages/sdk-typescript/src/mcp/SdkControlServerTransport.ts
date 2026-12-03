/**
 * SdkControlServerTransport - bridges MCP Server with Query's control plane
 *
 * Implements @modelcontextprotocol/sdk Transport interface to enable
 * SDK-embedded MCP servers. Messages flow bidirectionally:
 *
 * MCP Server → send() → Query → control_request (mcp_message) → CLI
 * CLI → control_request (mcp_message) → Query → handleMessage() → MCP Server
 *
 * 日本語
 * SdkControlServerTransport — MCP サーバーと Query のコントロールプレーン（control plane）をつなぐ橋渡し役。
 *
 * @modelcontextprotocol/sdk の Transport インターフェースを実装し、SDK 内に埋め込んだ
 * （SDK-embedded）MCP サーバーを動かせるようにする。メッセージは双方向に流れる:
 *
 * MCP サーバー → send() → Query → control_request (mcp_message) → CLI
 * CLI → control_request (mcp_message) → Query → handleMessage() → MCP サーバー
 *
 * 【補足】このファイルの役割: 通常の MCP トランスポートは stdio や HTTP で別プロセスと通信するが、
 * ここでは「SDK 利用者のプロセス内にある MCP サーバー」と「子プロセスの CLI」の間を、
 * CLI との制御メッセージ（control_request）経由で中継する。実ネットワーク通信は持たず、
 * 送信は sendToQuery コールバックに委譲し、受信は Query 側から handleMessage() を呼んでもらう。
 * 【注意】このファイル（src/mcp/）は src/daemon-mcp/SdkControlServerTransport.ts と同一内容のコピー。
 * 実際に Query.ts（src/query/Query.ts）が import しているのは daemon-mcp 側で、
 * こちらは現在どこからも import されていない（2026-12 時点の Grep 結果）。
 */

import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { SdkLogger } from '../utils/logger.js';

// 【補足】Query へメッセージを渡すコールバックの型。戻り値の Promise が解決したら送信完了とみなす。
export type SendToQueryCallback = (message: JSONRPCMessage) => Promise<void>;

/** 【補足】コンストラクタ引数。sendToQuery は送信先、serverName はログ表示・エラーメッセージ用の名前。 */
export interface SdkControlServerTransportOptions {
  sendToQuery: SendToQueryCallback;
  serverName: string;
}

// 【補足】MCP SDK の Transport インターフェースを「構造的に」満たすクラス。
// TypeScript は Java と違い implements を書かなくても、同じ形（メソッド・プロパティ）を持てば
// その型として扱える（構造的型付け / structural typing）。McpServer.connect() に渡される。
export class SdkControlServerTransport {
  sendToQuery: SendToQueryCallback;
  private serverName: string;
  private started = false;
  private logger;

  // 【補足】以下 3 つは MCP SDK（Protocol クラス）が connect() 時に代入するコールバック。
  // `?:` は「未設定のこともある」任意プロパティ。トランスポートは受信・エラー・切断を
  // これらを呼んで MCP サーバー側へ通知する。
  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;

  constructor(options: SdkControlServerTransportOptions) {
    this.sendToQuery = options.sendToQuery;
    this.serverName = options.serverName;
    this.logger = SdkLogger.createLogger(
      `SdkControlServerTransport:${options.serverName}`,
    );
  }

  // 【補足】McpServer.connect() から呼ばれる。実際の接続処理は不要なので、フラグを立てるだけ。
  async start(): Promise<void> {
    this.started = true;
    this.logger.debug('Transport started');
  }

  // 【補足】MCP サーバーが応答・通知を送るときに MCP SDK から呼ばれる。
  // start() 前の送信はプログラミングミスなので例外にする。送信失敗時は onerror で
  // MCP サーバーにも知らせたうえで、呼び出し元にも例外を再送出（rethrow）する。
  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.started) {
      throw new Error(
        `SdkControlServerTransport (${this.serverName}) not started. Call start() first.`,
      );
    }

    try {
      this.logger.debug('Sending message to Query', message);
      await this.sendToQuery(message);
    } catch (error) {
      this.logger.error('Error sending message:', error);
      if (this.onerror) {
        this.onerror(error instanceof Error ? error : new Error(String(error)));
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (!this.started) {
      return; // Already closed （すでに閉じている）
    }

    this.started = false;
    this.logger.debug('Transport closed');

    // Notify MCP Server
    // MCP サーバーに通知する
    if (this.onclose) {
      this.onclose();
    }
  }

  // 【補足】CLI から届いた MCP メッセージ（リクエスト等）を MCP サーバーへ渡す入口。
  // Query.ts が control_request（mcp_message）を受け取ったときに呼ぶ。
  // 閉じたトランスポート宛てのメッセージは警告ログを出して捨てる。
  handleMessage(message: JSONRPCMessage): void {
    if (!this.started) {
      this.logger.warn('Received message for closed transport');
      return;
    }

    this.logger.debug('Handling message from CLI', message);
    if (this.onmessage) {
      this.onmessage(message);
    } else {
      this.logger.warn('No onmessage handler set');
    }
  }

  // 【補足】Query 側で検知したエラー（タイムアウト等）を MCP サーバーへ通知するための入口。
  handleError(error: Error): void {
    this.logger.error('Transport error:', error);
    if (this.onerror) {
      this.onerror(error);
    }
  }

  isStarted(): boolean {
    return this.started;
  }

  getServerName(): string {
    return this.serverName;
  }
}
