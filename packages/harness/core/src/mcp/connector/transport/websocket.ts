/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: WebSocket で MCP サーバーへ接続するトランスポート。
// 設定で type: 'ws' のサーバーに対し、../websocketConnector.ts が生成する。
// JSON-RPC メッセージを 1 メッセージ = 1 WebSocket テキストフレームとして送受信する。
import type { Transport  } from '@modelcontextprotocol/client';
import type { JSONRPCMessage } from '@modelcontextprotocol/client';

/**
 * Options for the WebSocket client transport.
 *
 * 日本語: WebSocket クライアントトランスポートのオプション。
 */
export interface WebSocketClientTransportOptions {
  /** Additional headers to send with the WebSocket upgrade request. （WebSocket のアップグレードリクエストに付ける追加ヘッダー） */
  // 【注意: 実装との差異】コンストラクタは options を `_options` として受け取るだけで使っておらず、
  // このヘッダーは実際には送信されない（start() 内のコメント参照）。
  headers?: Record<string, string>;
}

/**
 * A WebSocket-based MCP transport implementing the SDK's Transport interface.
 *
 * Uses the Node.js built-in WebSocket API (available since Node.js 21,
 * behind --experimental-websocket in Node.js 20).
 *
 * 日本語
 * SDK の Transport インターフェースを実装した、WebSocket ベースの MCP トランスポート。
 *
 * Node.js 組み込みの WebSocket API を使う（Node.js 21 以降で利用可能。Node.js 20 では
 * --experimental-websocket フラグが必要）。
 * 【補足】Transport の onclose/onerror/onmessage は、利用側（MCP Client）が代入する
 * コールバック用プロパティ。`?.()` で未設定なら呼ばない。
 */
export class WebSocketClientTransport implements Transport {
  private ws: WebSocket | undefined;
  private readonly url: URL;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(url: string | URL, _options?: WebSocketClientTransportOptions) {
    this.url = typeof url === 'string' ? new URL(url) : url;
  }

  async start(): Promise<void> {
    if (this.ws) {
      throw new Error('WebSocket transport already started');
    }

    // 【補足】'open' イベントが来たら resolve、接続前の 'error' なら reject する Promise を返す。
    // つまり await start() は「接続が確立するまで待つ」意味になる。
    return new Promise<void>((resolve, reject) => {
      // Node.js built-in WebSocket (from undici) does not support custom
      // headers in the constructor. If headers are needed, they should be
      // passed via query parameters or a token-based auth scheme.
      // For maximum compatibility, we pass headers as a subprotocol-based
      // workaround is not standard, so we simply create the WebSocket
      // without custom headers and rely on URL-based auth (query params)
      // or the server's own auth mechanism.
      //
      // Note: If you need header-based auth for WebSocket MCP servers,
      // consider using the `ws` npm package which supports custom headers.
      //
      // 日本語
      // Node.js 組み込みの WebSocket（undici 由来）はコンストラクタでのカスタムヘッダー指定に
      // 対応していない。ヘッダーが必要ならクエリパラメータやトークンベースの認証方式で渡すべき。
      // サブプロトコルを使ってヘッダーを渡す回避策は標準的でないため、互換性を最優先して
      // カスタムヘッダーなしで WebSocket を作り、URL ベースの認証（クエリパラメータ）か
      // サーバー独自の認証方式に頼る。
      //
      // 注意: WebSocket MCP サーバーでヘッダーベースの認証が必要な場合は、カスタムヘッダーに
      // 対応した npm パッケージ `ws` の利用を検討すること。
      const ws = new WebSocket(this.url.toString());

      ws.addEventListener(
        'open',
        () => {
          this.ws = ws;
          resolve();
        },
        { once: true },
      );

      ws.addEventListener(
        'error',
        (event) => {
          const error = new Error(`WebSocket connection error: ${event.type}`);
          if (!this.ws) {
            // Connection phase error
            // 日本語: 接続確立前のエラー（start() の Promise を失敗させる）
            reject(error);
          } else {
            this.onerror?.(error);
          }
        },
        { once: true },
      );

      // 【補足】受信した各フレームを JSON-RPC メッセージとしてパースし onmessage へ渡す。
      // パースできない場合は onerror へ通知するだけで接続は維持する。
      ws.addEventListener('message', (event) => {
        try {
          const data =
            typeof event.data === 'string' ? event.data : String(event.data);
          const message = JSON.parse(data) as JSONRPCMessage;
          this.onmessage?.(message);
        } catch (parseError) {
          this.onerror?.(
            new Error(
              `Failed to parse WebSocket message: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
            ),
          );
        }
      });

      ws.addEventListener(
        'close',
        () => {
          this.ws = undefined;
          this.onclose?.();
        },
        { once: true },
      );
    });
  }

  // 【補足】先に this.ws を undefined にして二重 close や close 中の send を防ぎ、
  // 'close' イベント・既にクローズ済み・3 秒のタイムアウトのいずれか早いもので resolve する。
  async close(): Promise<void> {
    const ws = this.ws;
    if (!ws) {
      return;
    }
    this.ws = undefined;

    return new Promise<void>((resolve) => {
      ws.addEventListener(
        'close',
        () => {
          resolve();
        },
        { once: true },
      );

      // If already closed, resolve immediately
      // 日本語: 既に閉じていれば即座に resolve する
      if (ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }

      ws.close();

      // Timeout to avoid hanging forever
      // 日本語: 永久に待ち続けないためのタイムアウト
      setTimeout(() => {
        resolve();
      }, 3000);
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not connected');
    }
    this.ws.send(JSON.stringify(message));
  }
}
