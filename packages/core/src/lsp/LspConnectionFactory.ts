/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LSP（Language Server Protocol）サーバーとの通信路を作る。
// - JsonRpcConnection: LSP の「Content-Length ヘッダー + JSON 本文」形式で JSON-RPC 2.0 メッセージを
//   送受信する最小実装。リクエスト/応答の対応付け（id）、タイムアウト、サーバーからの通知・リクエストの振り分けを行う。
// - LspConnectionFactory: 子プロセス（stdio）または TCP / UNIX ソケットで LSP サーバーに接続し、
//   JsonRpcConnection を返す。
// 呼び出し元: packages/core/src/lsp/lsp-server-manager.ts（サーバーの起動・接続）。
// LspJsonRpcError は packages/core/src/lsp/native-lsp-service.ts が「メソッド未実装（-32601）」の判定に使う。
// vscode-jsonrpc 等の外部ライブラリを使わず自前実装している。

import * as cp from 'node:child_process';
import * as net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { DEFAULT_LSP_REQUEST_TIMEOUT_MS } from './constants.js';
import type { JsonRpcMessage, LspProcessDiagnostics } from './types.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('LSP');
// 【補足】LSP サーバーの標準エラー出力のうち、診断用に保持する末尾の最大バイト数（8 KiB）。
const MAX_STDERR_TAIL_BYTES = 8192;

// 【補足】文字列を UTF-8 で末尾 maxBytes バイトに切り詰める。切断位置がマルチバイト文字の途中に
// なった場合、toString('utf8') がその断片を置換文字（U+FFFD）に変えることがある。
function trimTail(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.byteLength <= maxBytes) {
    return value;
  }
  return buffer.subarray(buffer.byteLength - maxBytes).toString('utf8');
}

/**
 * A JSON-RPC error reply from the server. The numeric `code` is kept because
 * the message text alone cannot tell "this server does not implement the
 * method" (-32601) apart from a request that was understood and failed, and
 * callers must not excuse the second as they may the first. A reply that
 * carries no numeric code yields `undefined` here, which matches no code and
 * so keeps the caller's fail-closed behaviour.
 *
 * 日本語
 * サーバーからの JSON-RPC のエラー応答です。メッセージの文面だけでは、サーバーがメソッドを実装していない場合（-32601）と、理解したリクエストが失敗した場合を区別できないため、数値の `code` を保持します。呼び出し元は前者を許容しても、後者を同じように扱ってはいけません。数値のコードがない応答では `undefined` となり、どのコードにも一致せず、呼び出し元が安全側に失敗する挙動を保ちます。
 */
export class LspJsonRpcError extends Error {
  constructor(
    message: string,
    readonly code: number | undefined,
  ) {
    super(message);
    this.name = 'LspJsonRpcError';
  }
}

// 【補足】応答待ちリクエスト 1 件分。Promise の resolve/reject とタイムアウト用タイマーを保持し、
// 応答（同じ id）が届いたら routeMessage() が取り出して解決する。
interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timer: NodeJS.Timeout;
}

// 【補足】JSON-RPC 2.0 over LSP ベースプロトコルの接続。書き込み関数（writer）と後始末関数（disposer）を
// 外から受け取るので、stdio でもソケットでも同じクラスを使える（依存性注入）。
// - 送信: writeMessage() が `Content-Length: N\r\n\r\n{json}` を書く
// - 受信: handleData() がバイトバッファからヘッダーと本文を切り出し、routeMessage() で
//   「自分のリクエストへの応答」「サーバーからのリクエスト」「通知」に振り分ける
// constructor の `private readonly writer` は TypeScript のパラメータプロパティ（フィールド宣言を兼ねる）。
class JsonRpcConnection {
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private disposed = false;
  private pendingRequests = new Map<string | number, PendingRequest>();
  private notificationHandlers: Array<(notification: JsonRpcMessage) => void> =
    [];
  private requestHandlers: Array<
    (request: JsonRpcMessage) => Promise<unknown>
  > = [];

  constructor(
    private readonly writer: (data: string) => void,
    private readonly disposer?: () => void,
  ) {}

  listen(readable: NodeJS.ReadableStream): void {
    readable.on('data', (chunk: Buffer) => this.handleData(chunk));
    readable.on('error', (error) =>
      this.disposePending(
        error instanceof Error ? error : new Error(String(error)),
      ),
    );
  }

  send(message: JsonRpcMessage): void {
    this.writeMessage(message);
  }

  onNotification(handler: (notification: JsonRpcMessage) => void): void {
    this.notificationHandlers.push(handler);
  }

  onRequest(handler: (request: JsonRpcMessage) => Promise<unknown>): void {
    this.requestHandlers.push(handler);
  }

  async initialize(params: unknown): Promise<unknown> {
    return this.sendRequest('initialize', params);
  }

  async shutdown(): Promise<void> {
    try {
      await this.sendRequest('shutdown', {});
    } catch (_error) {
      // Ignore shutdown errors – the server may already be gone.
      //
      // 日本語
      // サーバーがすでに終了している場合があるため、シャットダウン時のエラーを無視します。
    } finally {
      this.end();
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    return this.sendRequest(method, params);
  }

  end(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.disposePending();
    try {
      this.disposer?.();
    } catch (error) {
      debugLogger.warn('LSP disposer failed:', error);
    }
  }

  // 【補足】リクエストを送り、応答を待つ Promise を返す。id は 1 からの連番。
  // DEFAULT_LSP_REQUEST_TIMEOUT_MS（15 秒）以内に応答がなければ reject する。
  // 破棄済みの接続では例外にせず undefined で resolve する点に注意。
  private sendRequest(method: string, params: unknown): Promise<unknown> {
    if (this.disposed) {
      return Promise.resolve(undefined);
    }

    const id = this.nextId++;
    const payload: JsonRpcMessage = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    const requestPromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`LSP request timeout: ${method}`));
      }, DEFAULT_LSP_REQUEST_TIMEOUT_MS);

      this.pendingRequests.set(id, { resolve, reject, timer });
    });

    this.writeMessage(payload);
    return requestPromise;
  }

  // 【補足】サーバー → クライアント方向のリクエスト（例: workspace/configuration）に応答する。
  // 最後に登録されたハンドラーだけを使い、無ければ -32601（Method not found）、
  // ハンドラーが例外を投げたら -32603（Internal error）を返す。
  // なお現時点で packages/core/src 内に onRequest() を呼ぶ箇所は見当たらず、サーバーからの
  // リクエストには常に -32601 が返る（Grep での確認結果）。
  private async handleServerRequest(message: JsonRpcMessage): Promise<void> {
    const handler = this.requestHandlers[this.requestHandlers.length - 1];
    if (!handler) {
      this.writeMessage({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32601,
          message: `Method not supported: ${message.method}`,
        },
      });
      return;
    }

    try {
      const result = await handler(message);
      this.writeMessage({
        jsonrpc: '2.0',
        id: message.id,
        result: result ?? null,
      });
    } catch (error) {
      this.writeMessage({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32603,
          message: (error as Error).message ?? 'Internal error',
        },
      });
    }
  }

  // 【補足】受信チャンクをバッファに追加し、完全なメッセージが揃っている限りループで取り出す。
  // ヘッダーが不完全、または本文が Content-Length に満たなければ break して次のチャンクを待つ。
  private handleData(chunk: Buffer): void {
    if (this.disposed) {
      return;
    }

    // Content-Length counts UTF-8 bytes, so framing must stay in bytes: a
    // string accumulator would compare UTF-16 code units against it and cut
    // multi-byte characters at the wrong offset.
    //
    // 日本語
    // Content-Length は UTF-8 のバイト数なので、フレーム処理もバイト単位で行います。
    // 文字列に蓄積すると UTF-16 のコード単位と比較することになり、
    // 複数バイトの文字を誤った位置で切り分けます。
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        break;
      }

      const header = this.buffer.subarray(0, headerEnd).toString('utf8');
      const lengthMatch = /Content-Length:\s*(\d+)/i.exec(header);
      if (!lengthMatch) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }

      const contentLength = Number(lengthMatch[1]);
      const messageStart = headerEnd + 4;
      const messageEnd = messageStart + contentLength;

      if (this.buffer.byteLength < messageEnd) {
        break;
      }

      const body = this.buffer
        .subarray(messageStart, messageEnd)
        .toString('utf8');
      this.buffer = this.buffer.subarray(messageEnd);

      try {
        const message = JSON.parse(body);
        this.routeMessage(message);
      } catch {
        // ignore malformed messages
        //
        // 日本語
        // 形式が不正なメッセージは無視します。
      }
    }
  }

  // 【補足】受信メッセージの振り分け:
  //   - id あり・method なし → 自分が送ったリクエストへの応答（pendingRequests から取り出して resolve/reject）
  //   - id あり・method あり → サーバーからのリクエスト（handleServerRequest で応答）
  //   - id なし・method あり → 通知（登録済みの全ハンドラーに配る）
  private routeMessage(message: JsonRpcMessage): void {
    if (typeof message?.id !== 'undefined' && !message.method) {
      const pending = this.pendingRequests.get(message.id);
      if (!pending) {
        return;
      }
      clearTimeout(pending.timer);
      this.pendingRequests.delete(message.id);
      if (message.error) {
        pending.reject(
          new LspJsonRpcError(
            message.error.message || 'LSP request failed',
            message.error.code,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message?.method && typeof message.id !== 'undefined') {
      void this.handleServerRequest(message);
      return;
    }

    if (message?.method) {
      for (const handler of this.notificationHandlers) {
        try {
          handler(message);
        } catch {
          // ignore handler errors
          //
          // 日本語
          // ハンドラー内のエラーは無視します。
        }
      }
    }
  }

  private writeMessage(message: JsonRpcMessage): void {
    if (this.disposed) {
      return;
    }
    const json = JSON.stringify(message);
    const header = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n`;
    try {
      this.writer(header + json);
    } catch (error) {
      debugLogger.warn('LSP write failed:', error);
      this.end();
    }
  }

  // 【補足】応答待ちのリクエストをすべて reject して片付ける（接続終了・ストリームエラー時）。
  private disposePending(error?: Error): void {
    for (const [, pending] of Array.from(this.pendingRequests)) {
      clearTimeout(pending.timer);
      pending.reject(error ?? new Error('LSP connection closed'));
    }
    this.pendingRequests.clear();
  }
}

// 【補足】ファクトリが返す接続一式。stdio 接続なら process と processDiagnostics、
// ソケット接続なら socket が入る。
interface LspConnection {
  connection: JsonRpcConnection;
  process?: cp.ChildProcess;
  processDiagnostics?: LspProcessDiagnostics;
  socket?: net.Socket;
}

interface SocketConnectionOptions {
  host?: string;
  port?: number;
  path?: string;
}

// 【補足】LSP 接続を生成する static メソッドの集まり（インスタンス化しないユーティリティクラス）。
export class LspConnectionFactory {
  /**
   * 创建基于 stdio 的 LSP 连接
   *
   * 日本語
   * stdio（標準入出力）ベースの LSP 接続を作成する。
   *
   * 【補足】command を子プロセスとして起動し、stdin へ書き込み・stdout から読み取る。stderr は末尾
   * MAX_STDERR_TAIL_BYTES 分だけ processDiagnostics.stderrTail に保持し、終了コード・シグナルも記録する
   * （起動失敗やクラッシュの原因表示用）。'spawn' イベントが timeoutMs 以内に来なければ失敗とする。
   * 子プロセスの 'close' で接続も終了する。
   */
  static async createStdioConnection(
    command: string,
    args: string[],
    options?: cp.SpawnOptions,
    timeoutMs = 10000,
  ): Promise<LspConnection> {
    return new Promise((resolve, reject) => {
      const spawnOptions: cp.SpawnOptions = {
        stdio: 'pipe',
        ...options,
      };
      const processDiagnostics: LspProcessDiagnostics = {
        stderrTail: '',
      };
      const processInstance = cp.spawn(command, args, spawnOptions);

      const timeoutId = setTimeout(() => {
        reject(new Error('LSP server spawn timeout'));
        if (!processInstance.killed) {
          processInstance.kill();
        }
      }, timeoutMs);

      processInstance.once('error', (error) => {
        clearTimeout(timeoutId);
        reject(new Error(`Failed to spawn LSP server: ${error.message}`));
      });

      processInstance.once('spawn', () => {
        clearTimeout(timeoutId);

        if (!processInstance.stdout || !processInstance.stdin) {
          reject(new Error('LSP server stdio not available'));
          return;
        }

        const stderrDecoder = new StringDecoder('utf8');
        processInstance.stderr?.on('data', (chunk: Buffer) => {
          processDiagnostics.stderrTail = trimTail(
            processDiagnostics.stderrTail + stderrDecoder.write(chunk),
            MAX_STDERR_TAIL_BYTES,
          );
        });
        processInstance.stderr?.on('end', () => {
          processDiagnostics.stderrTail = trimTail(
            processDiagnostics.stderrTail + stderrDecoder.end(),
            MAX_STDERR_TAIL_BYTES,
          );
        });
        processInstance.stderr?.on('error', (err) => {
          debugLogger.warn(`LSP stderr stream error for ${command}:`, err);
        });

        const connection = new JsonRpcConnection(
          (payload) => processInstance.stdin?.write(payload),
          () => processInstance.stdin?.end(),
        );

        processInstance.stdin.on('error', (err) => {
          debugLogger.warn(`LSP stdin stream error for ${command}:`, err);
          connection.end();
        });

        connection.listen(processInstance.stdout);
        const recordProcessExit = (
          code: number | null,
          signal: NodeJS.Signals | null,
        ) => {
          processDiagnostics.exitCode = code;
          processDiagnostics.exitSignal = signal;
        };
        processInstance.once('exit', recordProcessExit);
        processInstance.once('close', (code, signal) => {
          recordProcessExit(code, signal);
          connection.end();
        });

        resolve({
          connection,
          process: processInstance,
          processDiagnostics,
        });
      });
    });
  }

  /**
   * 创建基于 TCP 的 LSP 连接
   *
   * 日本語
   * TCP ベースの LSP 接続を作成する（createSocketConnection への薄いラッパー）。
   */
  static async createTcpConnection(
    host: string,
    port: number,
    timeoutMs = 10000,
  ): Promise<LspConnection> {
    return LspConnectionFactory.createSocketConnection(
      { host, port },
      timeoutMs,
    );
  }

  /**
   * 创建基于 socket 的 LSP 连接（支持 TCP 或 unix socket）
   *
   * 日本語
   * ソケットベースの LSP 接続を作成する（TCP または UNIX ソケットに対応）。
   *
   * 【補足】path があれば UNIX ソケット、なければ host（既定 127.0.0.1）と port の TCP で接続する。
   * 'connect' が timeoutMs 以内に来なければ失敗。接続後はソケットの close / error で JSON-RPC 接続も終了する。
   */
  static async createSocketConnection(
    options: SocketConnectionOptions,
    timeoutMs = 10000,
  ): Promise<LspConnection> {
    return new Promise((resolve, reject) => {
      let socketOptions: { path: string } | { host: string; port: number };

      if (options.path) {
        socketOptions = { path: options.path };
      } else {
        if (!options.port) {
          reject(new Error('Socket transport requires port or path'));
          return;
        }
        socketOptions = {
          host: options.host ?? '127.0.0.1',
          port: options.port,
        };
      }

      const socket = net.createConnection(socketOptions);

      const timeoutId = setTimeout(() => {
        reject(new Error('LSP server connection timeout'));
        socket.destroy();
      }, timeoutMs);

      const onError = (error: Error) => {
        clearTimeout(timeoutId);
        reject(new Error(`Failed to connect to LSP server: ${error.message}`));
      };

      socket.once('error', onError);

      socket.on('connect', () => {
        clearTimeout(timeoutId);
        socket.off('error', onError);

        const connection = new JsonRpcConnection(
          (payload) => socket.write(payload),
          () => socket.destroy(),
        );
        connection.listen(socket);
        socket.once('close', () => connection.end());
        socket.once('error', () => connection.end());

        resolve({
          connection,
          socket,
        });
      });
    });
  }

  /**
   * 关闭 LSP 连接
   *
   * 日本語
   * LSP 接続を閉じる。
   *
   * 【補足】まず LSP の shutdown リクエストで正常終了を試み、その後に子プロセスの kill や
   * ソケットの破棄を行う（失敗してもログに残して続行する）。
   */
  static async closeConnection(lspConnection: LspConnection): Promise<void> {
    if (lspConnection.connection) {
      try {
        await lspConnection.connection.shutdown();
      } catch (e) {
        debugLogger.warn('LSP shutdown failed:', e);
      } finally {
        lspConnection.connection.end();
      }
    }

    if (lspConnection.process && !lspConnection.process.killed) {
      lspConnection.process.kill();
    }

    if (lspConnection.socket && !lspConnection.socket.destroyed) {
      lspConnection.socket.destroy();
    }
  }
}
