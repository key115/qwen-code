/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）の WebSocket 上で、クライアント
// （Chrome 拡張など）がホストする MCP サーバーとやり取りするための「1 接続あたり」の処理を担う。
// `mcp_register` / `mcp_message` / `mcp_unregister` フレームを解釈し、相関（correlation）管理は
// packages/core/src/tools/client-mcp-registrar.ts の ClientMcpRegistrar に、エージェント側への
// 登録・削除は注入された ClientMcpServerProvider（実装は client-mcp-sender-registry.ts の
// createClientMcpServerProvider）に委譲する。
// 主な利用箇所: packages/cli/src/serve/acp-http/index.ts の WS ハンドラ（`new ClientMcpWsConnection(...)`
// を接続ごとに生成し、handleFrame の結果を `mcp_registered` などの応答フレームに変換する）。

/**
 * Client-hosted MCP over the daemon WS (issue #5626, Phase 2 "reverse tool
 * channel").
 *
 * A connected WS client (the Chrome extension) hosts an MCP server (its
 * browser tools) that the daemon's agent calls. The agent's MCP client side is
 * the existing `SdkControlClientTransport`; this module is the daemon-WS glue
 * that carries the same `mcp_message` JSON-RPC frames over the WS rather than
 * the SDK subprocess control plane.
 *
 * Per-connection lifecycle:
 *   - `mcp_register { server }`     → register an SDK-type runtime MCP server
 *                                     whose `sendSdkMcpMessage` pushes
 *                                     `mcp_message` frames down THIS WS.
 *   - `mcp_message { id, server, payload }` (client→daemon) → resolve the
 *                                     correlated pending request.
 *   - `mcp_unregister { server }`   → remove the runtime server + reject
 *                                     pending.
 *   - WS close                      → tear down all of the connection's
 *                                     servers + reject pending.
 *
 * Wiring status (see the architecture note in `05-daemon-direct-architecture.md`
 * and the PR notes): the WS framing + correlation is fully wired through the
 * real `ClientMcpRegistrar` / `SdkControlClientTransport` round-trip. The deep
 * hookup into the agent's live `McpClientManager` is injected via a
 * {@link ClientMcpServerProvider}. In the current daemon the `McpClientManager`
 * lives in the ACP child process while this WS lives in the parent, so the
 * provider is wired only when one is supplied (the round-trip test supplies a
 * real in-process manager). When absent, registration is rejected with a
 * structured `not_wired` error so the contract stays honest.
 *
 * 日本語
 * デーモン WS 上のクライアントホスト型 MCP（issue #5626、Phase 2「逆方向ツールチャネル」）。
 *
 * 接続した WS クライアント（Chrome 拡張）が MCP サーバー（ブラウザ操作ツール）をホストし、
 * デーモンのエージェントがそれを呼び出す。エージェント側の MCP クライアントは既存の
 * `SdkControlClientTransport` であり、このモジュールは、同じ `mcp_message` JSON-RPC フレームを
 * SDK サブプロセスの制御プレーンではなく WS 上で運ぶためのデーモン WS 側の接着層である。
 *
 * 接続ごとのライフサイクル:
 *   - `mcp_register { server }`     → SDK 型のランタイム MCP サーバーを登録する。その
 *                                     `sendSdkMcpMessage` は `mcp_message` フレームをこの WS へ送る。
 *   - `mcp_message { id, server, payload }`（クライアント→デーモン）→ 相関付けられた
 *                                     保留中リクエストを解決する。
 *   - `mcp_unregister { server }`   → ランタイムサーバーを削除し、保留中を reject する。
 *   - WS のクローズ                 → その接続のサーバーをすべて破棄し、保留中を reject する。
 *
 * 配線状況（`05-daemon-direct-architecture.md` のアーキテクチャノートと PR ノートを参照）:
 * WS のフレーミングと相関は、本物の `ClientMcpRegistrar` / `SdkControlClientTransport` の往復を
 * 通じて完全に配線済み。エージェントの稼働中 `McpClientManager` への深い接続は
 * {@link ClientMcpServerProvider} として注入される。現在のデーモンでは `McpClientManager` は
 * ACP 子プロセスにあり、この WS は親プロセスにあるため、プロバイダーは渡された場合にのみ配線される
 * （往復テストは本物のプロセス内マネージャーを渡す）。無い場合は、契約を正直に保つため、
 * 登録を構造化された `not_wired` エラーで拒否する。
 *
 * 【注意: 実装との差異】【推測】上記の「テストだけがプロバイダーを渡す」という含みは古い可能性がある。
 * 現在は packages/cli/src/serve/acp-http/index.ts が `clientMcpOverWs` 有効時に
 * client-mcp-sender-registry.ts の createClientMcpServerProvider で本番用プロバイダーを生成して渡しており、
 * 親子プロセス間は `client_mcp/message` 拡張メソッドで中継される。`not_wired` になるのは
 * プロバイダーが未指定（機能無効）の場合。
 */

import {
  ClientMcpRegistrar,
  type ClientMcpFrame,
} from '@qwen-code/qwen-code-core';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { isValidServerName } from '../../runtime/validate-server-name.js';

/** WS frame discriminators owned by this module. （このモジュールが担当する WS フレームの種別値） */
// 【補足】`as const` を付けると各値がただの string ではなく 'mcp_register' などのリテラル型になり、
// オブジェクトも readonly になる（Java の enum 定数に近い使い方）。
export const CLIENT_MCP_FRAME_TYPES = {
  register: 'mcp_register',
  message: 'mcp_message',
  unregister: 'mcp_unregister',
} as const;

/**
 * Upper bound on client-hosted MCP servers per WS connection. Caps the runtime
 * MCP add/discovery a single client can drive so a misbehaving (or hostile)
 * client can't register an unbounded number of servers on one connection.
 *
 * 日本語
 * WS 接続 1 本あたりのクライアントホスト型 MCP サーバー数の上限。1 つのクライアントが引き起こせる
 * ランタイム MCP の追加・探索に上限を設け、誤動作する（あるいは悪意ある）クライアントが 1 接続で
 * 無制限にサーバーを登録できないようにする。
 */
const MAX_SERVERS_PER_CONNECTION = 10;

/** Inbound `mcp_register` frame from a client. （クライアントから届く `mcp_register` フレーム） */
export interface McpRegisterFrame {
  type: 'mcp_register';
  /** Logical server name; tools are discovered via the MCP handshake. （論理的なサーバー名。ツールは MCP ハンドシェイクで探索される） */
  server: string;
  /**
   * Optional session binding. When present the server is added to THAT live
   * session only: sibling sessions never discover it, sessions created later
   * never inherit it, and a call arriving from another session is rejected by
   * the sender registry. Omit it for the original workspace-wide registration,
   * which fans out to every active session and is copied onto every future one.
   *
   * 日本語
   * 任意のセッション束縛。指定すると、サーバーはその稼働中セッションにだけ追加される: 兄弟セッションは
   * 決してそれを発見せず、後で作られるセッションも継承せず、別のセッションから届いた呼び出しは
   * 送信者レジストリが拒否する。省略すると従来のワークスペース単位の登録となり、すべての稼働中
   * セッションに展開され、以後のすべてのセッションにもコピーされる。
   */
  sessionId?: string;
}

/** Bidirectional `mcp_message` frame (request/response correlated by `id`). （双方向の `mcp_message` フレーム。リクエストとレスポンスは `id` で対応付けられる） */
export interface McpMessageFrame {
  type: 'mcp_message';
  id: string;
  server: string;
  payload: JSONRPCMessage;
}

/** Inbound `mcp_unregister` frame from a client. （クライアントから届く `mcp_unregister` フレーム） */
export interface McpUnregisterFrame {
  type: 'mcp_unregister';
  server: string;
}

/**
 * Where a client-hosted server is registered. `{ sessionId }` binds it to one
 * live session; `undefined` keeps the workspace-wide registration.
 *
 * 日本語
 * クライアントホスト型サーバーの登録先。`{ sessionId }` なら 1 つの稼働中セッションに束縛し、
 * `undefined` ならワークスペース単位の登録のままとする。
 */
export interface ClientMcpServerScope {
  sessionId?: string;
}

/**
 * Injection point for the deep wiring into the agent's live MCP stack. An
 * implementation registers an SDK-type runtime MCP server whose discovery /
 * tool calls route through `sendSdkMcpMessage`, and tears it down on
 * unregister / WS close.
 *
 * 日本語
 * エージェントの稼働中 MCP スタックへの深い配線のための注入ポイント。実装は、探索や
 * ツール呼び出しが `sendSdkMcpMessage` を経由する SDK 型のランタイム MCP サーバーを登録し、
 * unregister や WS クローズ時にそれを破棄する。
 *
 * 【補足】本番実装は client-mcp-sender-registry.ts の createClientMcpServerProvider()。
 * インターフェースにしておくことで、テストでは偽物（fake）を注入できる（Java の DI と同じ考え方）。
 */
export interface ClientMcpServerProvider {
  /**
   * Register a client-hosted MCP server. `sendSdkMcpMessage` is the callback
   * the agent's `SdkControlClientTransport` invokes; it MUST route to this
   * connection's WS. Resolves once the server is registered + discovered.
   *
   * 日本語
   * クライアントホスト型 MCP サーバーを登録する。`sendSdkMcpMessage` はエージェントの
   * `SdkControlClientTransport` が呼び出すコールバックで、必ずこの接続の WS へルーティングしなければ
   * ならない。サーバーの登録と探索が完了した時点で解決（resolve）する。
   *
   * 【補足】`onSessionClosed` はセッション単位登録のときに、対象セッションが終了したことを
   * 通知するためのコールバック（handleRegister 内で `session_closed` エラーフレームの送信に使う）。
   */
  registerClientMcpServer(
    serverName: string,
    sendSdkMcpMessage: (
      serverName: string,
      message: JSONRPCMessage,
    ) => Promise<JSONRPCMessage>,
    scope?: ClientMcpServerScope,
    onSessionClosed?: () => void,
  ): Promise<{ toolCount: number }>;
  /**
   * Remove a previously-registered client-hosted MCP server. Idempotent. The
   * scope must be the one it was registered with — a session-scoped server is
   * removed from that session, not from the workspace.
   *
   * 日本語
   * 以前に登録したクライアントホスト型 MCP サーバーを削除する。冪等。scope は登録時と同じもので
   * なければならない —— セッション単位のサーバーはワークスペースからではなく、そのセッションから削除される。
   */
  unregisterClientMcpServer(
    serverName: string,
    scope?: ClientMcpServerScope,
  ): Promise<void>;
}

/** A minimal sink for pushing frames down the owning WS. （所有する WS へフレームを送り出すための最小限の出口） */
// 【補足】送れるのは `mcp_message`（デーモン→クライアントの MCP リクエスト）か、
// `mcp_error`（例: セッション終了の通知）の 2 種類。実体は index.ts で `safeWsSend` を包んだ関数。
export type WsFrameSender = (
  frame:
    | McpMessageFrame
    | {
        type: 'mcp_error';
        server: string;
        code: string;
        message: string;
      },
) => void;

/** Outcome of handling one inbound client-MCP frame (for the WS reply). （受信した client-MCP フレーム 1 件の処理結果。WS 応答の生成に使う） */
// 【補足】`kind` を判別子（discriminant）とする判別可能ユニオン型（discriminated union）。
// `switch (result.kind)` や `if (result.kind === 'registered')` で分岐すると、TypeScript が各分岐で
// 使えるプロパティ（server, toolCount など）を自動で絞り込む（Java の sealed interface + パターンマッチに近い）。
export type ClientMcpHandleResult =
  | { kind: 'registered'; server: string; toolCount: number }
  | { kind: 'unregistered'; server: string }
  | { kind: 'message_resolved'; id: string }
  | { kind: 'ignored'; reason: string }
  | { kind: 'error'; code: string; message: string };

/**
 * Per-WS-connection holder for client-hosted MCP servers. One instance per
 * connection; disposed on WS close.
 *
 * 日本語
 * クライアントホスト型 MCP サーバーを WS 接続ごとに保持するクラス。接続 1 本につき 1 インスタンスで、
 * WS クローズ時に破棄（dispose）される。
 *
 * 【補足】状態:
 *   - registrar: リクエスト／レスポンスの相関と、この接続で広告されたサーバー名の集合を管理（core 側）。
 *   - disposed: 破棄済みフラグ。破棄後のフレームは `closed` エラーになる。
 *   - serverScopes / registerAttemptIds: 下記のとおり、登録スコープと登録試行の識別子。
 */
export class ClientMcpWsConnection {
  private readonly registrar: ClientMcpRegistrar;
  private disposed = false;
  /**
   * The scope each server was registered with, so unregister / dispose tear
   * down the SAME registration. A session-scoped server removed without its
   * session id would either miss the session's copy or hit the workspace path.
   *
   * 日本語
   * 各サーバーが登録されたスコープ。unregister や dispose が「同じ」登録を破棄できるようにするため。
   * セッション単位のサーバーをセッション ID 無しで削除すると、セッション側のコピーを取り逃がすか、
   * ワークスペース経路を誤って叩いてしまう。
   */
  private readonly serverScopes = new Map<string, ClientMcpServerScope>();
  /**
   * Identity of the in-flight register per server name, so a stale late-failing
   * register cannot roll back the registrar advertisement and scope entry a
   * newer register of the same name on this connection installed.
   *
   * 日本語
   * サーバー名ごとの、処理中（in-flight）の register の識別子。遅れて失敗した古い register が、
   * この接続上で同名の新しい register が設置した registrar の広告やスコープエントリを
   * ロールバックしてしまわないようにする。
   */
  private readonly registerAttemptIds = new Map<string, object>();

  // 【補足】コンストラクタ引数に `private readonly` を付けると、同名のフィールド宣言と代入を
  // 省略できる（TypeScript の「パラメータプロパティ」。Java では明示的なフィールド＋代入が必要）。
  // registrar が送り出す core 側の ClientMcpFrame を、WS 用の `mcp_message` フレームに詰め替えて送る。
  constructor(
    private readonly sendFrame: WsFrameSender,
    private readonly provider: ClientMcpServerProvider | undefined,
  ) {
    this.registrar = new ClientMcpRegistrar({
      sendFrame: (frame: ClientMcpFrame) => {
        this.sendFrame({
          type: CLIENT_MCP_FRAME_TYPES.message,
          id: frame.id,
          server: frame.server,
          payload: frame.payload,
        });
      },
    });
  }

  /**
   * Route a parsed inbound frame. Returns a structured result the WS layer can
   * turn into an ack/error reply (or ignore). Never throws — protocol errors
   * are returned as `{ kind: 'error' }`.
   *
   * 日本語
   * パース済みの受信フレームを振り分ける。WS 層が ack／エラー応答に変換できる（あるいは無視できる）
   * 構造化された結果を返す。決して例外を投げない —— プロトコルエラーは `{ kind: 'error' }` として返す。
   *
   * 【補足】引数の各プロパティが `unknown` なのは、クライアントから届いた未検証の JSON だから。
   * 型の検証は各 handle* メソッド内で行う。
   */
  async handleFrame(frame: {
    type?: unknown;
    server?: unknown;
    id?: unknown;
    payload?: unknown;
    sessionId?: unknown;
  }): Promise<ClientMcpHandleResult> {
    if (this.disposed) {
      return { kind: 'error', code: 'closed', message: 'connection closed' };
    }
    switch (frame.type) {
      case CLIENT_MCP_FRAME_TYPES.register:
        return this.handleRegister(frame.server, frame.sessionId);
      case CLIENT_MCP_FRAME_TYPES.unregister:
        return this.handleUnregister(frame.server);
      case CLIENT_MCP_FRAME_TYPES.message:
        return this.handleMessage(frame.id, frame.payload);
      default:
        return {
          kind: 'ignored',
          reason: `unknown client-mcp frame type: ${String(frame.type)}`,
        };
    }
  }

  /** Whether a frame's `type` is one this module owns. （フレームの `type` がこのモジュールの担当か。index.ts が他の WS フレームと振り分けるのに使う） */
  static isClientMcpFrameType(type: unknown): boolean {
    return (
      type === CLIENT_MCP_FRAME_TYPES.register ||
      type === CLIENT_MCP_FRAME_TYPES.message ||
      type === CLIENT_MCP_FRAME_TYPES.unregister
    );
  }

  // 【補足】`mcp_register` の処理手順:
  //   1. サーバー名と sessionId を検証する（不正なら invalid_* エラー）。
  //   2. 同一接続での重複登録（already_registered）と上限超過（too_many_servers）を拒否する。
  //   3. プロバイダー未配線なら not_wired を返す。
  //   4. registrar に名前を広告し、スコープと試行識別子 `attempt` を記録してからプロバイダーに登録を依頼する。
  //   5. await 中に接続が破棄された／セッションが終了した場合は、自分の試行である限りロールバックする。
  private async handleRegister(
    server: unknown,
    sessionId: unknown,
  ): Promise<ClientMcpHandleResult> {
    if (!isValidServerName(server)) {
      return {
        kind: 'error',
        code: 'invalid_server_name',
        message:
          'server must be ≤256 chars, alphanumeric + underscore/hyphen, and not a reserved JS property name',
      };
    }
    let scope: ClientMcpServerScope | undefined;
    if (sessionId !== undefined) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return {
          kind: 'error',
          code: 'invalid_session_id',
          message: '`sessionId` must be a non-empty string when provided',
        };
      }
      scope = { sessionId };
    }
    if (this.registrar.hasServer(server)) {
      return {
        kind: 'error',
        code: 'already_registered',
        message: `server '${server}' is already registered on this connection`,
      };
    }
    // Cap the number of servers a single connection can register so a client
    // can't drive unbounded runtime-MCP add/discovery (DoS guard).
    // 1 接続が登録できるサーバー数に上限を設け、クライアントが無制限にランタイム MCP の
    // 追加・探索を引き起こせないようにする（DoS 対策）。
    if (this.registrar.serverCount() >= MAX_SERVERS_PER_CONNECTION) {
      return {
        kind: 'error',
        code: 'too_many_servers',
        message: `connection has reached the maximum of ${MAX_SERVERS_PER_CONNECTION} registered MCP servers`,
      };
    }
    if (!this.provider) {
      return {
        kind: 'error',
        code: 'not_wired',
        message:
          'client_mcp_over_ws is advertised but no McpClientManager provider is wired into this daemon process',
      };
    }
    // Advertise to the registrar BEFORE registering so the SDK discovery
    // handshake (which the provider triggers synchronously) can route frames.
    // 登録の「前に」registrar へ広告しておく。プロバイダーが同期的に引き起こす SDK の探索
    // ハンドシェイクがフレームをルーティングできるようにするため。
    this.registrar.registerServer(server);
    if (scope) this.serverScopes.set(server, scope);
    const attempt = {};
    this.registerAttemptIds.set(server, attempt);
    try {
      const { toolCount } = await this.provider.registerClientMcpServer(
        server,
        this.registrar.sendSdkMcpMessage,
        scope,
        () => {
          // 【補足】onSessionClosed コールバック: セッション単位登録の対象セッションが終了したとき、
          // まだこの登録が有効（破棄されておらず、スコープも同一）なら登録を解除し、
          // クライアントへ `session_closed` の mcp_error フレームで再接続を促す。
          if (this.disposed || this.serverScopes.get(server) !== scope) return;
          void this.handleUnregister(server);
          this.sendFrame({
            type: 'mcp_error',
            server,
            code: 'session_closed',
            message:
              'The approved session ended. Connect again to approve a new session.',
          });
        },
      );
      // The WS may have closed (dispose() ran) while we awaited the provider
      // round-trip. dispose() snapshots its server set before this register
      // resolves, so the provider would otherwise be left holding a zombie
      // runtime MCP server. Re-check and tear it back down.
      // プロバイダーとの往復を await している間に WS が閉じた（dispose() が実行された）かもしれない。
      // dispose() はこの register が解決する前にサーバー集合のスナップショットを取るので、そのままだと
      // プロバイダーにゾンビのランタイム MCP サーバーが残ってしまう。再確認して破棄し直す。
      if (this.disposed) {
        if (this.registerAttemptIds.get(server) === attempt) {
          this.registrar.unregisterServer(server);
          this.serverScopes.delete(server);
          this.registerAttemptIds.delete(server);
        }
        await this.provider.unregisterClientMcpServer(server, scope);
        return {
          kind: 'error',
          code: 'closed',
          message: 'connection disposed during register',
        };
      }
      // 【補足】登録中に onSessionClosed 経由で handleUnregister が走ると registrar から名前が消える。
      // その場合は登録失敗として下の catch へ回す。
      if (!this.registrar.hasServer(server)) {
        throw new Error('session ended during registration');
      }
      this.registerAttemptIds.delete(server);
      return { kind: 'registered', server, toolCount };
    } catch (err) {
      // Roll back the registrar advertisement on failure - scoped to THIS
      // attempt, so a stale late-failing register cannot undo a newer
      // register of the same name on this connection (which would leave the
      // survivor's route advertising a sender the registrar no longer knows).
      // 失敗時は registrar への広告をロールバックする —— ただし「この」試行に限定する。遅れて失敗した
      // 古い register が、この接続上の同名の新しい register を取り消してしまわないようにするため
      // （そうなると生き残った側のルートが、registrar がもう知らない送信者を広告し続けることになる）。
      if (this.registerAttemptIds.get(server) === attempt) {
        this.registrar.unregisterServer(server);
        this.serverScopes.delete(server);
        this.registerAttemptIds.delete(server);
      }
      if (this.disposed) {
        return {
          kind: 'error',
          code: 'closed',
          message: 'connection disposed during register',
        };
      }
      return {
        kind: 'error',
        code: 'register_failed',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async handleUnregister(
    server: unknown,
  ): Promise<ClientMcpHandleResult> {
    if (this.disposed) {
      return { kind: 'unregistered', server: String(server) };
    }
    if (!isValidServerName(server)) {
      return {
        kind: 'error',
        code: 'invalid_server_name',
        message: 'server name is invalid',
      };
    }
    const scope = this.serverScopes.get(server);
    const existed = this.registrar.unregisterServer(server);
    this.serverScopes.delete(server);
    if (existed && this.provider) {
      try {
        await this.provider.unregisterClientMcpServer(server, scope);
      } catch {
        // Best-effort teardown — the registrar already rejected pending.
        // ベストエフォートの破棄 —— 保留中のリクエストは registrar が既に reject 済み。
      }
    }
    // Idempotent on purpose: report `unregistered` whether or not the server
    // was actually registered on this connection. The post-condition (server
    // not registered here) holds either way, and a duplicate/retried unregister
    // must not surface as an error — the WS client only needs to know it's gone.
    // 意図的に冪等にしている: サーバーが実際にこの接続で登録されていたかに関わらず `unregistered` を報告する。
    // 事後条件（このサーバーはここに登録されていない）はどちらでも成り立ち、重複・再試行された
    // unregister をエラーとして見せてはならない —— WS クライアントが知りたいのは「無くなった」ことだけ。
    return { kind: 'unregistered', server };
  }

  // 【補足】クライアントからの `mcp_message`（デーモンが送った MCP リクエストへの応答）を処理する。
  // id で registrar の保留中リクエストを探して解決し、エージェント側で await されている
  // sendSdkMcpMessage の Promise を完了させる。該当が無い（タイムアウト済みなど）場合は ignored。
  private handleMessage(id: unknown, payload: unknown): ClientMcpHandleResult {
    if (typeof id !== 'string' || id.length === 0) {
      return {
        kind: 'error',
        code: 'invalid_id',
        message: '`id` must be a non-empty string',
      };
    }
    if (payload === null || typeof payload !== 'object') {
      return {
        kind: 'error',
        code: 'invalid_payload',
        message: '`payload` must be a JSON-RPC message object',
      };
    }
    const resolved = this.registrar.resolveMessage(
      id,
      payload as JSONRPCMessage,
    );
    return resolved
      ? { kind: 'message_resolved', id }
      : { kind: 'ignored', reason: `no pending request for id '${id}'` };
  }

  /** Currently-registered server names on this connection. （この接続で現在登録されているサーバー名） */
  registeredServers(): string[] {
    return this.registrar.registeredServers();
  }

  /** In-flight `mcp_message` round-trip count (for tests / accounting). （処理中の `mcp_message` 往復の件数。テスト・集計用） */
  pendingCount(): number {
    return this.registrar.pendingCount();
  }

  /**
   * Tear the connection down: reject pending, forget servers, and best-effort
   * remove each from the provider. Idempotent.
   *
   * 日本語
   * 接続を破棄する: 保留中を reject し、サーバーを忘れ、それぞれをプロバイダーからベストエフォートで
   * 削除する。冪等。
   *
   * 【補足】`Promise.allSettled` は全 Promise の完了を（成功・失敗を問わず）待つため、1 つの削除失敗で
   * 他の削除が中断されない。`this.provider!` の `!` は非 null アサーション（直前の if で確認済みだが、
   * コールバック内では型の絞り込みが効かないため明示している）。
   */
  async dispose(reason = 'client MCP WS connection closed'): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const servers = this.registrar.registeredServers();
    this.registrar.close(reason);
    if (this.provider) {
      await Promise.allSettled(
        servers.map((server) =>
          this.provider!.unregisterClientMcpServer(
            server,
            this.serverScopes.get(server),
          ),
        ),
      );
    }
    this.serverScopes.clear();
  }
}
