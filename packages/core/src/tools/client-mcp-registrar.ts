/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ClientMcpRegistrar - reverse tool channel for daemon-direct MCP servers
 * (issue #5626, Phase 2).
 *
 * A connected daemon client (e.g. the Chrome extension) cannot be a listening
 * MCP server, but it CAN host MCP tools that the daemon's agent reaches by
 * carrying `mcp_message` JSON-RPC frames over the client transport (the daemon
 * WS). This registrar reuses the SDK-MCP-server control-plane pattern
 * (`SdkControlClientTransport` + `sendSdkMcpMessage`) WITHOUT binding to the
 * SDK subprocess `Query` control plane.
 *
 * The registrar is transport-agnostic: it owns the per-server pending-request
 * correlation map and produces a `sendSdkMcpMessage(serverName, jsonrpc)`
 * callback. The caller wires `sendFrame` to push an `mcp_message` frame down
 * the actual wire (the daemon WS) and calls `resolveMessage` when the matching
 * response frame arrives. This keeps the wire format (WS vs. anything else) out
 * of core, while the `id`-correlation + timeout + teardown semantics live in
 * one tested place.
 *
 * Data flow (mirrors `docs/05-daemon-direct-architecture.md`):
 *   agent MCP client → SdkControlClientTransport.send
 *     → sendSdkMcpMessage('chrome-tools', jsonrpc)   (this registrar)
 *     → sendFrame({ id, server, payload: jsonrpc })  (caller: WS frame down)
 *     → client: MCP Server.handleMessage → tool executor
 *     → client: response frame { id, server, payload: jsonrpc-result }
 *     → resolveMessage(id, payload)                  (caller)
 *     → resolve the pending sendSdkMcpMessage promise → agent gets the result
 *
 * 日本語
 * ClientMcpRegistrar ―― デーモン直結型 MCP サーバーのための逆方向ツールチャネル
 * （issue #5626、フェーズ 2）。
 *
 * 接続済みのデーモンクライアント（例: Chrome 拡張機能）は待ち受け型の MCP サーバーにはなれないが、
 * クライアント側のトランスポート（デーモンの WebSocket）上で `mcp_message` JSON-RPC フレームを運ぶことで、
 * デーモンのエージェントから到達できる MCP ツールをホストすることはできる。このレジストラは
 * SDK-MCP サーバーの制御プレーン方式（`SdkControlClientTransport` + `sendSdkMcpMessage`）を再利用するが、
 * SDK サブプロセスの `Query` 制御プレーンには結び付けない。
 *
 * レジストラはトランスポート非依存である: サーバーごとの保留中リクエストの対応表（相関マップ）を持ち、
 * `sendSdkMcpMessage(serverName, jsonrpc)` コールバックを提供する。呼び出し側は `sendFrame` を
 * 実際の回線（デーモン WS）に `mcp_message` フレームを送る処理につなぎ、対応する応答フレームが届いたら
 * `resolveMessage` を呼ぶ。これにより回線の形式（WS かそれ以外か）を core の外に置きつつ、
 * `id` による相関・タイムアウト・後始末の意味論を、テスト済みの 1 か所にまとめている。
 *
 * データの流れ（`docs/05-daemon-direct-architecture.md` と同じ）:
 *   エージェントの MCP クライアント → SdkControlClientTransport.send
 *     → sendSdkMcpMessage('chrome-tools', jsonrpc)   （このレジストラ）
 *     → sendFrame({ id, server, payload: jsonrpc })  （呼び出し側: WS フレームを下りで送信）
 *     → クライアント: MCP Server.handleMessage → ツール実行器
 *     → クライアント: 応答フレーム { id, server, payload: jsonrpc-result }
 *     → resolveMessage(id, payload)                  （呼び出し側）
 *     → 保留中の sendSdkMcpMessage の Promise を解決 → エージェントが結果を受け取る
 *
 * 【補足】このファイルの役割: 上記のとおり、ブラウザ拡張などのクライアントが提供する MCP ツールを、
 * デーモン（`qwen serve`）のエージェントから通常の MCP サーバーと同様に呼べるようにする中継部品。
 * 生成元は packages/cli/src/serve/acp-http/client-mcp-ws.ts（WS 接続ごとに `new ClientMcpRegistrar(...)`）。
 * Java でいえば「リクエスト ID → CompletableFuture」の Map で非同期 RPC の応答を待ち合わせる仕組みに相当する。
 */

import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('CLIENT_MCP_REGISTRAR');

/** Default ceiling on a single in-flight `mcp_message` round-trip. （送信中の `mcp_message` 1 往復あたりの既定タイムアウト上限。30 秒） */
export const CLIENT_MCP_MESSAGE_TIMEOUT_MS = 30_000;

/**
 * The frame the registrar asks the caller to put on the wire. The caller is
 * responsible for serializing this into a `{ type: 'mcp_message', ... }` WS
 * frame (the `type` discriminator is owned by the WS layer, not core).
 *
 * 日本語
 * レジストラが呼び出し側に回線へ送るよう依頼するフレーム。呼び出し側はこれを
 * `{ type: 'mcp_message', ... }` という WS フレームにシリアライズする責任を持つ
 * （判別子 `type` は core ではなく WS 層が管理する）。
 */
export interface ClientMcpFrame {
  /** Correlation id; the response frame MUST echo it back. （相関 ID。応答フレームは必ずこれをそのまま返すこと） */
  id: string;
  /** Logical MCP server name the client advertised via `mcp_register`. （クライアントが `mcp_register` で通知した論理 MCP サーバー名） */
  server: string;
  /** The raw JSON-RPC MCP message to deliver to the client-hosted server. （クライアント側ホストのサーバーに届ける生の JSON-RPC MCP メッセージ） */
  payload: JSONRPCMessage;
}

/**
 * Caller-supplied sink that puts an outbound frame on the wire. Throwing (or
 * a rejected promise) fails the originating `sendSdkMcpMessage` call so the
 * agent's MCP client sees a transport error rather than hanging.
 *
 * 日本語
 * 送信フレームを回線に載せる、呼び出し側が提供する送り先（sink）。例外を投げる（または Promise が
 * reject される）と、元の `sendSdkMcpMessage` 呼び出しが失敗するので、エージェントの MCP クライアントは
 * 永久に待たされる代わりにトランスポートエラーを受け取る。
 * 【補足】戻り値が `void | Promise<void>` なので、同期関数でも非同期関数でも渡せる。
 */
export type ClientMcpFrameSink = (
  frame: ClientMcpFrame,
) => void | Promise<void>;

// 【補足】応答待ちのリクエスト 1 件分。Promise の resolve/reject 関数を保持しておき、応答フレーム到着
// （resolveMessage）・タイムアウト・送信失敗・登録解除のいずれかで決着させる。timer はタイムアウト用。
interface PendingRequest {
  resolve: (message: JSONRPCMessage) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  server: string;
}

export interface ClientMcpRegistrarOptions {
  /** Puts an outbound `mcp_message` frame on the wire. （送信用の `mcp_message` フレームを回線に載せる関数） */
  sendFrame: ClientMcpFrameSink;
  /** Per-message round-trip timeout. Defaults to {@link CLIENT_MCP_MESSAGE_TIMEOUT_MS}. （メッセージごとの往復タイムアウト。既定は {@link CLIENT_MCP_MESSAGE_TIMEOUT_MS}） */
  messageTimeoutMs?: number;
}

/**
 * Owns the request/response correlation for one wire (one daemon WS client).
 * A single registrar can host several named MCP servers from the same client
 * — `sendSdkMcpMessage` routes by `serverName`, and teardown is per-server or
 * wholesale (on WS close).
 *
 * 日本語
 * 1 本の回線（デーモン WS クライアント 1 つ）についてリクエスト/応答の相関を管理する。1 つのレジストラは
 * 同じクライアントの複数の名前付き MCP サーバーをホストできる ―― `sendSdkMcpMessage` は `serverName` で
 * 振り分け、後始末はサーバー単位または一括（WS 切断時）で行う。
 * 【補足】状態: pending（相関 ID → 応答待ち）、servers（登録済みサーバー名）、nextId（ID 採番）、closed（閉鎖済みか）。
 */
export class ClientMcpRegistrar {
  private readonly sendFrame: ClientMcpFrameSink;
  private readonly messageTimeoutMs: number;
  /** Pending in-flight requests, keyed by correlation id. （送信中で応答待ちのリクエスト。キーは相関 ID） */
  private readonly pending = new Map<string, PendingRequest>();
  /** Registered server names (advertised via `mcp_register`). （登録済みのサーバー名。`mcp_register` で通知されたもの） */
  private readonly servers = new Set<string>();
  private nextId = 1;
  private closed = false;

  constructor(options: ClientMcpRegistrarOptions) {
    this.sendFrame = options.sendFrame;
    this.messageTimeoutMs =
      options.messageTimeoutMs ?? CLIENT_MCP_MESSAGE_TIMEOUT_MS;
  }

  /**
   * Mark a server name as advertised by this client. Idempotent.
   *
   * 日本語
   * サーバー名を、このクライアントが通知したものとして記録する。冪等（何度呼んでも結果は同じ）。
   */
  registerServer(serverName: string): void {
    this.servers.add(serverName);
    debugLogger.debug(`Registered client MCP server '${serverName}'`);
  }

  /**
   * Drop a server name and reject any in-flight requests targeting it. Returns
   * `true` if the name was registered. Idempotent for unknown names.
   *
   * 日本語
   * サーバー名を削除し、そのサーバー宛ての送信中リクエストをすべて reject する。名前が登録されていれば
   * `true` を返す。未知の名前に対しては冪等。
   */
  unregisterServer(serverName: string): boolean {
    const existed = this.servers.delete(serverName);
    this.rejectPendingFor(
      (pending) => pending.server === serverName,
      new Error(`client MCP server '${serverName}' was unregistered`),
    );
    if (existed) {
      debugLogger.debug(`Unregistered client MCP server '${serverName}'`);
    }
    return existed;
  }

  /** True if the server name has been advertised and not torn down. （サーバー名が通知済みで、まだ後始末されていなければ true） */
  hasServer(serverName: string): boolean {
    return this.servers.has(serverName);
  }

  /** Snapshot of currently-registered server names. （現在登録中のサーバー名のスナップショット（コピーした配列）） */
  registeredServers(): string[] {
    return [...this.servers];
  }

  /** Count of currently-registered server names (for per-connection caps). （現在登録中のサーバー数。接続ごとの上限チェック用） */
  serverCount(): number {
    return this.servers.size;
  }

  /** Count of in-flight `mcp_message` round-trips (for tests / accounting). （送信中の `mcp_message` 往復の数。テスト・集計用） */
  pendingCount(): number {
    return this.pending.size;
  }

  /**
   * The `SendSdkMcpMessage`-shaped callback to hand to `McpClientManager`
   * (via `addRuntimeMcpServer` with an `isSdkMcpServerConfig`-true config).
   *
   * Sends the JSON-RPC message as an outbound frame and resolves when the
   * client returns the correlated response frame.
   *
   * 日本語
   * `McpClientManager` に（`isSdkMcpServerConfig` が true になる設定で `addRuntimeMcpServer` を通じて）渡す、
   * `SendSdkMcpMessage` 型のコールバック。
   *
   * JSON-RPC メッセージを送信フレームとして送り、クライアントが対応する応答フレームを返したら解決する。
   * 【補足】メソッドではなくアロー関数のプロパティとして定義しているのは、`this` を束縛したまま
   * コールバックとして他へ渡せるようにするため（JavaScript の通常メソッドは渡すと `this` が外れる）。
   * 処理の流れ: 閉鎖済み/未登録なら即 reject → 通知（応答なし）なら送信して即座にダミー ack で解決 →
   * リクエストならタイムアウト付きで pending に登録してから送信し、resolveMessage() を待つ。
   */
  readonly sendSdkMcpMessage = (
    serverName: string,
    message: JSONRPCMessage,
  ): Promise<JSONRPCMessage> => {
    if (this.closed) {
      return Promise.reject(
        new Error(`client MCP channel is closed (server '${serverName}')`),
      );
    }
    if (!this.servers.has(serverName)) {
      return Promise.reject(
        new Error(`client MCP server '${serverName}' is not registered`),
      );
    }

    const id = `cmcp-${this.nextId++}`;

    // Notifications (no JSON-RPC `id`, e.g. `notifications/initialized`) are
    // fire-and-forget: the client-hosted server never replies. The agent's
    // transport still `await`s `send()`, so we route the frame and resolve
    // immediately with a synthetic ack — mirroring the SDK `Query` control
    // plane (`Query.ts` handleMcpMessage notification branch). Awaiting a
    // response that will never arrive would otherwise hang the handshake.
    //
    // 日本語
    // 通知（JSON-RPC の `id` が無いもの。例: `notifications/initialized`）は送りっぱなし（fire-and-forget）で、
    // クライアント側のサーバーは返信しない。それでもエージェントのトランスポートは `send()` を `await` するので、
    // フレームを送ったうえで合成の ack（確認応答）ですぐに解決する ―― SDK の `Query` 制御プレーン
    // （`Query.ts` の handleMcpMessage の通知分岐）と同じ挙動。決して来ない応答を待つと、
    // ハンドシェイクが止まってしまう。
    // 【補足】sendFrame が Promise を返した場合（`then` 関数を持つかで判定 = thenable 判定）は、送信完了後に ack を返す。
    if (!isJsonRpcRequest(message)) {
      let sendResult: void | Promise<void>;
      try {
        sendResult = this.sendFrame({
          id,
          server: serverName,
          payload: message,
        });
      } catch (err) {
        return Promise.reject(asError(err));
      }
      const ack: JSONRPCMessage = {
        jsonrpc: '2.0',
        id: 0,
        result: {},
      } as JSONRPCMessage;
      if (
        sendResult &&
        typeof (sendResult as Promise<void>).then === 'function'
      ) {
        return (sendResult as Promise<void>).then(() => ack);
      }
      return Promise.resolve(ack);
    }

    return new Promise<JSONRPCMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `client MCP server '${serverName}' did not respond within ${this.messageTimeoutMs}ms (id=${id})`,
          ),
        );
      }, this.messageTimeoutMs);
      // Don't keep the event loop alive on the timeout alone.
      // タイムアウト用タイマーだけのためにイベントループを生かし続けない
      // （【補足】unref() すると、他に処理が無ければこのタイマーが残っていても Node.js プロセスは終了できる）。
      (timer as { unref?: () => void }).unref?.();

      this.pending.set(id, { resolve, reject, timer, server: serverName });

      // Put the frame on the wire. A synchronous throw or a rejected promise
      // must fail THIS request (not leak a pending entry).
      // フレームを回線に送る。同期的な例外や reject された Promise は、このリクエストを失敗させなければならない
      // （pending のエントリを取り残してはならない）。
      // 【補足】pending への登録を送信より先に行うのは、応答が非常に速く返ってきても取りこぼさないため【推測】。
      let sendResult: void | Promise<void>;
      try {
        sendResult = this.sendFrame({
          id,
          server: serverName,
          payload: message,
        });
      } catch (err) {
        this.failPending(id, asError(err));
        return;
      }
      if (
        sendResult &&
        typeof (sendResult as Promise<void>).then === 'function'
      ) {
        (sendResult as Promise<void>).catch((err: unknown) => {
          this.failPending(id, asError(err));
        });
      }
    });
  };

  /**
   * Deliver a response frame from the client. Resolves the matching pending
   * request. Unknown ids are ignored (late response after timeout, or a
   * client→daemon-initiated request the daemon doesn't track — see the
   * architecture note: server→client requests are rare and out of MVP scope).
   *
   * Returns `true` if a pending request was resolved.
   *
   * 日本語
   * クライアントからの応答フレームを受け渡す。対応する保留中リクエストを解決する。未知の id は無視する
   * （タイムアウト後に遅れて届いた応答や、デーモンが追跡しない「クライアント→デーモン発」のリクエストなど ――
   * アーキテクチャ文書参照: サーバー→クライアント方向のリクエストはまれで、MVP の対象外）。
   *
   * 保留中リクエストを解決できたら `true` を返す。
   * 【補足】packages/cli/src/serve/acp-http/client-mcp-ws.ts が WS から応答フレームを受信したときに呼ぶ。
   */
  resolveMessage(id: string, payload: JSONRPCMessage): boolean {
    const pending = this.pending.get(id);
    if (!pending) {
      debugLogger.debug(`Dropping mcp_message with unknown id '${id}'`);
      return false;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(payload);
    return true;
  }

  /**
   * Tear the whole channel down (WS close). Rejects every pending request and
   * forgets all server names. Idempotent.
   *
   * 日本語
   * チャネル全体を閉じる（WS 切断時）。保留中のリクエストをすべて reject し、すべてのサーバー名を忘れる。冪等。
   * 【補足】closed を立てた後は sendSdkMcpMessage() が即座に reject するようになる。
   */
  close(reason = 'client MCP channel closed'): void {
    if (this.closed) return;
    this.closed = true;
    this.servers.clear();
    this.rejectPendingFor(() => true, new Error(reason));
  }

  // 【補足】指定 ID の保留中リクエストを、タイマー解除のうえで reject する（送信失敗時用）。
  private failPending(id: string, error: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  // 【補足】条件（predicate）に合う保留中リクエストをまとめて reject する。反復中に Map を変更するので、
  // `[...this.pending.entries()]` で先に配列へコピーしてから回している。
  private rejectPendingFor(
    predicate: (pending: PendingRequest) => boolean,
    error: Error,
  ): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      if (!predicate(pending)) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

// 【補足】catch した値（JavaScript では Error 以外も throw できる）を Error に正規化する。
function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * A JSON-RPC message is a request (expects a response) when it carries both a
 * `method` and a non-null `id`. Responses/results have an `id` but no
 * `method`; notifications have a `method` but no `id`. Mirrors the request
 * test in the SDK `Query` control plane.
 *
 * 日本語
 * JSON-RPC メッセージは、`method` と null でない `id` の両方を持つときにリクエスト（応答を期待するもの）である。
 * 応答/結果は `id` を持つが `method` は持たない。通知は `method` を持つが `id` は持たない。
 * SDK の `Query` 制御プレーンにおけるリクエスト判定と同じ。
 */
function isJsonRpcRequest(message: JSONRPCMessage): boolean {
  const m = message as { method?: unknown; id?: unknown };
  return typeof m.method === 'string' && m.id !== undefined && m.id !== null;
}
