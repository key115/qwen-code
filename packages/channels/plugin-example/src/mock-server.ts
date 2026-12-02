/**
 * Mock Platform Server — programmatic API for integration tests.
 *
 * Provides a createMockServer() function that starts HTTP + WebSocket servers
 * and returns a handle for sending messages and cleaning up.
 *
 * Architecture:
 *   Test code calls server.sendMessage("Hello")
 *     → HTTP handler creates messageId, pushes via WebSocket to connected channel
 *     → Channel processes → responds via WebSocket
 *     → Server resolves the pending promise with agent response text
 *
 * 日本語
 * モックのプラットフォームサーバー — 結合テスト向けのプログラム API。
 *
 * HTTP サーバーと WebSocket サーバーを起動し、メッセージ送信と後片付けのためのハンドルを返す
 * createMockServer() 関数を提供する。
 *
 * 構成:
 *   テストコードが server.sendMessage("Hello") を呼ぶ
 *     → HTTP ハンドラーが messageId を生成し、接続中のチャネルへ WebSocket でプッシュ
 *     → チャネルが処理 → WebSocket で応答
 *     → サーバーが保留中の Promise をエージェントの応答テキストで resolve する
 *
 * 【補足】このファイルの役割: 実在のチャットプラットフォームの代わりになるテスト用サーバー。
 * 使用箇所: integration-tests/channel-plugin.test.ts、integration-tests/cli/qwen-serve-channel-workers.test.ts、
 * 手動起動用の start-server.ts。【注意: 実装との差異】上の図では HTTP ハンドラー経由と書かれているが、
 * handle.sendMessage() は HTTP を通らず直接 WebSocket に送る。HTTP の POST /message は curl 等の外部から使う別経路。
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

export interface MockServerHandle {
  /** Port the HTTP server is listening on （HTTP サーバーが待ち受けているポート） */
  httpPort: number;
  /** Port the WebSocket server is listening on （WebSocket サーバーが待ち受けているポート） */
  wsPort: number;
  /** WebSocket URL for channels to connect to （チャネルが接続する WebSocket の URL） */
  wsUrl: string;
  /** Send a message through the full pipeline and wait for the agent response （メッセージを全経路に流し、エージェントの応答を待つ） */
  sendMessage(
    text: string,
    options?: { senderId?: string; senderName?: string; chatId?: string },
  ): Promise<string>;
  /** Wait for a plugin channel to connect （プラグインチャネルが接続してくるのを待つ） */
  waitForConnection(timeoutMs?: number): Promise<void>;
  /** Shut down both servers and reject pending requests （両サーバーを停止し、保留中のリクエストを reject する） */
  close(): Promise<void>;
}

export interface MockServerOptions {
  /** HTTP port (0 = random available port) （HTTP ポート。0 なら空いているポートを自動割り当て） */
  httpPort?: number;
  /** WebSocket port (0 = random available port) （WebSocket ポート。0 なら空いているポートを自動割り当て） */
  wsPort?: number;
  /** Timeout for agent responses in ms (default: 120000) （エージェント応答のタイムアウト（ミリ秒、既定 120000 = 2 分）） */
  responseTimeoutMs?: number;
}

export function createMockServer(
  options?: MockServerOptions,
): Promise<MockServerHandle> {
  const responseTimeoutMs = options?.responseTimeoutMs ?? 120_000;

  // 【補足】サーバー内部の状態（クロージャ変数として返却ハンドルのメソッドから参照される）:
  //   - pluginWs: 現在接続中のプラグインチャネル（1 つだけを想定。新しい接続が来たら置き換わる）
  //   - connectionResolver: waitForConnection() が待っている間の resolve 関数
  //   - pendingRequests: messageId → 応答待ちの情報（resolve/reject、タイムアウトタイマー、受信した断片）
  let pluginWs: WebSocket | null = null;
  let connectionResolver: (() => void) | null = null;

  const pendingRequests = new Map<
    string,
    {
      resolve: (result: { text: string; chunks: string[] }) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      chunks: string[];
    }
  >();

  // --- WebSocket server ---
  // --- WebSocket サーバー ---
  // 【補足】チャネルからのメッセージを処理する: 'chunk' は該当リクエストの断片として蓄積、
  // 'outbound' は最終応答としてタイマーを解除し保留中の Promise を resolve する。
  const wss = new WebSocketServer({ port: options?.wsPort ?? 0 });

  wss.on('connection', (ws) => {
    pluginWs = ws;

    if (connectionResolver) {
      connectionResolver();
      connectionResolver = null;
    }

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'chunk' && msg.messageId) {
          const pending = pendingRequests.get(msg.messageId);
          if (pending) {
            pending.chunks.push(msg.text);
          }
        } else if (msg.type === 'outbound' && msg.messageId) {
          const pending = pendingRequests.get(msg.messageId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingRequests.delete(msg.messageId);
            pending.resolve({ text: msg.text, chunks: pending.chunks });
          }
        }
      } catch {
        // ignore
        // 不正なメッセージは無視する
      }
    });

    ws.on('close', () => {
      if (pluginWs === ws) pluginWs = null;
    });
  });

  // --- HTTP server ---
  // --- HTTP サーバー ---
  // 【補足】エンドポイント:
  //   - GET /health: 稼働確認とプラグイン接続状態
  //   - POST /message: {senderId, text, senderName?, chatId?} を受け取りチャネルへ転送し、応答を待って
  //     {messageId, text, streaming: {chunks, bytes}} を返す（未接続 503、タイムアウト 504、不正入力 400）
  //   - それ以外: 404
  const httpServer = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          pluginConnected:
            pluginWs !== null && pluginWs.readyState === WebSocket.OPEN,
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/message') {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        try {
          const { senderId, senderName, chatId, text } = JSON.parse(body);
          if (!senderId || !text) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({ error: 'senderId and text are required' }),
            );
            return;
          }
          if (!pluginWs || pluginWs.readyState !== WebSocket.OPEN) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Plugin channel not connected' }));
            return;
          }

          const messageId = crypto.randomUUID();
          pluginWs.send(
            JSON.stringify({
              type: 'inbound',
              messageId,
              senderId,
              senderName: senderName || senderId,
              chatId: chatId || `dm-${senderId}`,
              text,
            }),
          );

          const responsePromise = new Promise<{
            text: string;
            chunks: string[];
          }>((resolve, reject) => {
            const timer = setTimeout(() => {
              pendingRequests.delete(messageId);
              reject(new Error('Timeout waiting for agent response'));
            }, responseTimeoutMs);
            pendingRequests.set(messageId, {
              resolve,
              reject,
              timer,
              chunks: [],
            });
          });

          responsePromise
            .then((result) => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  messageId,
                  text: result.text,
                  streaming: {
                    chunks: result.chunks.length,
                    bytes: result.chunks.reduce((n, c) => n + c.length, 0),
                  },
                }),
              );
            })
            .catch((err: Error) => {
              res.writeHead(504, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
            });
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  // Start both servers and return the handle
  // 両サーバーを起動してハンドルを返す
  // 【補足】WebSocketServer はコンストラクタで listen を開始するため、ここで address() からポートを得ている。
  // HTTP サーバーは listen のコールバックで実際のポート（0 指定時は自動割り当て値）を取得してから resolve する。
  return new Promise<MockServerHandle>((resolve, reject) => {
    const wsAddress = wss.address();
    if (!wsAddress || typeof wsAddress === 'string') {
      reject(new Error('WebSocket server failed to bind'));
      return;
    }
    const wsPort = wsAddress.port;

    httpServer.listen(options?.httpPort ?? 0, () => {
      const httpAddress = httpServer.address();
      if (!httpAddress || typeof httpAddress === 'string') {
        reject(new Error('HTTP server failed to bind'));
        return;
      }
      const httpPort = httpAddress.port;

      const handle: MockServerHandle = {
        httpPort,
        wsPort,
        wsUrl: `ws://localhost:${wsPort}`,

        // 【補足】テストコード用の送信。HTTP を経由せず直接 WebSocket で 'inbound' を送り、
        // 最終応答テキストで resolve する Promise を返す（タイムアウト時は reject）。
        async sendMessage(text, opts) {
          const senderId = opts?.senderId || 'test-user';
          const senderName = opts?.senderName || 'Test User';
          const chatId = opts?.chatId || `dm-${senderId}`;

          if (!pluginWs || pluginWs.readyState !== WebSocket.OPEN) {
            throw new Error('Plugin channel not connected');
          }

          const messageId = crypto.randomUUID();
          pluginWs.send(
            JSON.stringify({
              type: 'inbound',
              messageId,
              senderId,
              senderName,
              chatId,
              text,
            }),
          );

          return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
              pendingRequests.delete(messageId);
              reject(new Error('Timeout waiting for agent response'));
            }, responseTimeoutMs);
            pendingRequests.set(messageId, {
              resolve: (result) => resolve(result.text),
              reject,
              timer,
              chunks: [],
            });
          });
        },

        // 【補足】既に接続済みなら即座に返り、そうでなければ次の接続（'connection' イベント）まで待つ。
        async waitForConnection(timeoutMs = 10_000) {
          if (pluginWs && pluginWs.readyState === WebSocket.OPEN) return;
          return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              reject(new Error('Timeout waiting for channel connection'));
            }, timeoutMs);
            connectionResolver = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        },

        async close() {
          for (const [, pending] of pendingRequests) {
            clearTimeout(pending.timer);
            pending.reject(new Error('Server shutting down'));
          }
          pendingRequests.clear();

          await new Promise<void>((r) => {
            wss.close(() => r());
          });
          await new Promise<void>((r) => {
            httpServer.close(() => r());
          });
        },
      };

      resolve(handle);
    });
  });
}
