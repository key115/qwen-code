/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ブラウザ拡張などの「クライアント側」がホストする MCP サーバーを、
// WebSocket（WS）経由でエージェントのツールとして使えるようにする「逆方向ツールチャネル」の
// 親プロセス側の接着層。
// - ClientMcpSenderRegistry: サーバー名 → 送信関数の対応表（デーモンにつき 1 つ）。
//   生成元は packages/cli/src/serve/run-qwen-serve.ts と packages/cli/src/serve/server.ts。
// - createClientMcpServerProvider: WS 接続（client-mcp-ws.ts の ClientMcpWsConnection）に
//   注入されるプロバイダーを作る。呼び出し元は packages/cli/src/serve/acp-http/index.ts と
//   packages/cli/src/serve/server.ts。
// 下の英語 JSDoc にある「Wire」図が、拡張 → デーモン → 子プロセス → デーモン → 拡張 の往復全体を示す。

/**
 * Reverse tool channel — parent-side sender registry + provider (issue #5626,
 * Phase 2).
 *
 * The daemon WS (parent process) holds a per-connection `ClientMcpRegistrar`
 * that carries `mcp_message` JSON-RPC frames down to the extension. But the
 * agent's `McpClientManager` — where the matching `sendSdkMcpMessage` binds —
 * runs in the `qwen --acp` CHILD process. The child reaches back up via the
 * `qwen/control/client_mcp/message` ext-method, which `BridgeClient.extMethod`
 * answers by looking up a sender for the named server.
 *
 * This module is the glue:
 *   - `ClientMcpSenderRegistry` is the process-scoped map `serverName →
 *     sendSdkMcpMessage` shared between the bridge (`clientMcpSender` option)
 *     and the WS provider (below). The serve layer creates ONE per daemon.
 *   - `createClientMcpServerProvider` builds the `ClientMcpServerProvider` the
 *     WS connection injects. On `mcp_register` it (1) records the WS
 *     registrar's `sendSdkMcpMessage` in the registry, then (2) asks the bridge
 *     to add an SDK-type runtime MCP server in the child. The child's manager
 *     spawns an `SdkControlClientTransport` whose `sendMcpMessage` is the
 *     session-scoped `client_mcp/message` ext-method — which the bridge routes
 *     back through the registry to the WS. Tool discovery happens entirely
 *     inside that handshake; the returned `toolCount` is what the child
 *     reported.
 *
 * Wire (full round-trip):
 *   extension --WS--> daemon: mcp_register{server}
 *   provider: registry.set(server, wsRegistrar.sendSdkMcpMessage)
 *   provider: bridge.addRuntimeMcpServer(server, {type:'sdk', __clientMcpOverWs}, clientId)
 *     -> parent->child ext: workspaceMcpRuntimeAdd
 *     -> child: addRuntimeMcpServer(sdk-type) -> SdkControlClientTransport
 *     -> child agent runs MCP initialize/tools/list:
 *          child: sendSdkMcpMessage(server, jsonrpc)
 *          -> child->parent ext: client_mcp/message{server, payload}
 *          -> BridgeClient.extMethod -> registry.get(server) -> wsRegistrar
 *          -> daemon --WS--> extension: mcp_message{id, server, payload}
 *          -> extension --WS--> daemon: mcp_message{id, payload: result}
 *          -> wsRegistrar.resolveMessage -> ext result -> child agent
 *     -> child returns toolCount -> provider acks `mcp_registered`
 *
 * 日本語
 * 逆方向ツールチャネル —— 親プロセス側の送信者レジストリとプロバイダー（issue #5626、Phase 2）。
 *
 * デーモンの WS（親プロセス）は接続ごとに `ClientMcpRegistrar` を持ち、`mcp_message`
 * JSON-RPC フレームを拡張機能（extension）へ運ぶ。しかしエージェントの `McpClientManager`
 * —— 対応する `sendSdkMcpMessage` が結び付けられる場所 —— は `qwen --acp` の「子」プロセスで
 * 動いている。子は `qwen/control/client_mcp/message` 拡張メソッド（ext-method）を使って親へ
 * 呼び返し、`BridgeClient.extMethod` が指定サーバー名の送信者を引いて応答する。
 *
 * このモジュールはその接着剤（glue）である:
 *   - `ClientMcpSenderRegistry` はプロセス単位のマップ `serverName → sendSdkMcpMessage`。
 *     bridge（`clientMcpSender` オプション）と WS プロバイダー（下記）で共有される。
 *     serve 層がデーモンにつき 1 つだけ生成する。
 *   - `createClientMcpServerProvider` は WS 接続が注入する `ClientMcpServerProvider` を作る。
 *     `mcp_register` を受けると、(1) WS registrar の `sendSdkMcpMessage` をレジストリに記録し、
 *     (2) bridge に子プロセス内へ SDK 型のランタイム MCP サーバーを追加するよう依頼する。
 *     子のマネージャーは `SdkControlClientTransport` を生成し、その `sendMcpMessage` は
 *     セッション単位の `client_mcp/message` 拡張メソッドになる —— bridge はそれを
 *     レジストリ経由で WS へ戻すようにルーティングする。ツール探索（tool discovery）は
 *     すべてこのハンドシェイクの中で行われ、返される `toolCount` は子が報告した値である。
 *
 * 通信経路（往復全体）: 上の図のとおり。拡張 → デーモンへの mcp_register から始まり、
 * 子が MCP の initialize/tools/list を実行する間、子 → 親 → WS → 拡張 → WS → 親 → 子 の
 * 往復が発生し、最後に子が toolCount を返してプロバイダーが `mcp_registered` を応答する。
 *
 * 【補足】Java 的に言えば、親子プロセス間の RPC と WS 上の RPC を「サーバー名」をキーに
 * 中継するルーティングテーブルがこのレジストリである。
 */

import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { ClientMcpMessageSender } from '@qwen-code/acp-bridge/bridgeOptions';
import {
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  type ClientMcpOverWsRuntimeConfig,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { ClientMcpServerProvider } from './client-mcp-ws.js';

/** The `sendSdkMcpMessage`-shaped callback a WS connection registers. （WS 接続が登録する、`sendSdkMcpMessage` と同じ形のコールバック） */
export type WsClientMcpSender = (
  serverName: string,
  message: JSONRPCMessage,
) => Promise<JSONRPCMessage>;

/**
 * Process-scoped registry mapping an advertised client-hosted MCP server name
 * to the WS connection's `sendSdkMcpMessage`. One instance per daemon, shared
 * by the bridge (read side, via {@link ClientMcpSenderRegistry.lookup}) and the
 * WS provider (write side).
 *
 * Server names are unique per daemon: the WS layer rejects a second
 * `mcp_register` for a name on the same connection (`already_registered`), and
 * the bridge's `addRuntimeMcpServer` reconciles a cross-connection collision by
 * replacing the runtime server. `set` therefore last-writer-wins; the matching
 * `addRuntimeMcpServer` already tore down the prior server's transport.
 *
 * Each entry remembers its OWNER (the registering connection's stable client
 * id). `delete` is ownership-scoped: a disconnecting connection only removes
 * the entry if it still owns it. Otherwise connection A's teardown could delete
 * a same-named entry that connection B re-registered after A — silently
 * breaking B's live tools.
 *
 * 日本語
 * クライアントがホストする MCP サーバー名（広告されたもの）を、その WS 接続の
 * `sendSdkMcpMessage` に対応付けるプロセス単位のレジストリ。デーモンにつき 1 インスタンスで、
 * bridge（読み取り側。{@link ClientMcpSenderRegistry.lookup} 経由）と WS プロバイダー
 * （書き込み側）で共有される。
 *
 * サーバー名はデーモン内で一意: WS 層は同じ接続上で同名の 2 回目の `mcp_register` を
 * （`already_registered` で）拒否し、bridge の `addRuntimeMcpServer` は接続をまたいだ衝突を
 * ランタイムサーバーの置き換えで調停する。したがって `set` は「最後に書いた者が勝つ」
 * （last-writer-wins）。対応する `addRuntimeMcpServer` が既に以前のサーバーの
 * トランスポートを破棄している。
 *
 * 各エントリは所有者（登録した接続の安定したクライアント ID）を覚えている。`delete` は
 * 所有者単位で、切断中の接続は自分がまだ所有している場合にのみエントリを削除する。
 * そうしないと、接続 A の後始末が、A の後に接続 B が同名で再登録したエントリを消してしまい、
 * B の稼働中のツールを黙って壊してしまう。
 *
 * 【補足】内部には 2 系統のマップがある:
 *   - `senders`: ワークスペース単位（全セッション共通）の登録。serverName → {sender, owner}。
 *   - `sessionSenders`: セッション単位の登録。serverName → (sessionId → {sender, owner, ...})。
 *   - `sessionScopedServerNames`: セッション単位で登録された名前の予約集合。この名前は
 *     ワークスペース単位の送信者へフォールバックさせない（lookup 参照）ための印。
 */
export class ClientMcpSenderRegistry {
  private readonly senders = new Map<
    string,
    { sender: WsClientMcpSender; owner: string }
  >();
  private readonly sessionSenders = new Map<
    string,
    Map<
      string,
      {
        sender: (payload: unknown) => Promise<unknown>;
        owner: string;
        registration?: object;
        release?: () => void;
      }
    >
  >();
  private readonly sessionScopedServerNames = new Set<string>();

  /**
   * Record a server's WS sender, owned by `owner` (the registering
   * connection's stable client id). Idempotent; last writer wins and takes
   * ownership, so the new owner's `delete` is the one that takes effect.
   *
   * 日本語
   * サーバーの WS 送信者を、`owner`（登録した接続の安定したクライアント ID）の所有として記録する。
   * 冪等（idempotent）。最後に書いた者が勝って所有権も得るため、有効になるのは新しい所有者の `delete` である。
   */
  set(serverName: string, sender: WsClientMcpSender, owner: string): void {
    this.senders.set(serverName, { sender, owner });
  }

  /**
   * Forget a server's WS sender — but only when `owner` still owns the entry.
   * Idempotent. The ownership guard stops a disconnecting connection from
   * clobbering an entry a later connection re-registered under the same name.
   *
   * 日本語
   * サーバーの WS 送信者を忘れる —— ただし `owner` がまだそのエントリを所有している場合のみ。
   * 冪等。この所有権ガードにより、切断中の接続が、後から別の接続が同名で再登録したエントリを
   * 上書き削除（clobber）してしまうのを防ぐ。
   */
  delete(serverName: string, owner: string): void {
    if (this.senders.get(serverName)?.owner === owner) {
      this.senders.delete(serverName);
    }
  }

  /** Whether `owner` currently owns the entry for `serverName`. （`owner` が現在 `serverName` のエントリを所有しているか） */
  owns(serverName: string, owner: string): boolean {
    return this.senders.get(serverName)?.owner === owner;
  }

  // 【補足】セッション単位の送信者を登録する。同じ (serverName, sessionId) に既存エントリが
  // あれば、その `release`（イベント購読の中断など）を先に呼んでから置き換える。
  // `registration` は登録試行ごとの識別トークン（空オブジェクトの参照同一性で比較）で、
  // deleteSession で「古い登録のロールバックが新しい登録を消さない」ために使う。
  // 呼び出し元: 下の registerSessionScopedClientMcpServer()。
  setSession(
    serverName: string,
    sessionId: string,
    sender: (payload: unknown) => Promise<unknown>,
    owner: string,
    registration?: object,
    release?: () => void,
  ): void {
    let bySession = this.sessionSenders.get(serverName);
    if (!bySession) {
      bySession = new Map();
      this.sessionSenders.set(serverName, bySession);
    }
    bySession.get(sessionId)?.release?.();
    bySession.set(sessionId, { sender, owner, registration, release });
    this.sessionScopedServerNames.add(serverName);
  }

  // 【補足】(serverName, sessionId) のエントリを `owner` が所有しているか。`?.` は
  // オプショナルチェーンで、途中が undefined なら undefined を返し例外にならない（Java の null チェック連鎖の省略形）。
  ownsSession(serverName: string, sessionId: string, owner: string): boolean {
    return this.sessionSenders.get(serverName)?.get(sessionId)?.owner === owner;
  }

  /** Whether any connection currently owns a sender route for the session. （いずれかの接続がそのセッションへの送信ルートを現在所有しているか） */
  hasSession(serverName: string, sessionId: string): boolean {
    return this.sessionSenders.get(serverName)?.has(sessionId) === true;
  }

  // 【補足】セッション単位のエントリを削除する。所有者が一致し、かつ（指定されていれば）
  // registration トークンも一致した場合のみ削除し、`release` を呼んで true を返す。
  // 戻り値 true は「自分が消した＝子プロセス側のランタイムサーバーも片付ける責任がある」ことを意味し、
  // 呼び出し側はこれを見て removeSessionRuntimeMcpServer を呼ぶかどうか決める。
  deleteSession(
    serverName: string,
    sessionId: string,
    owner: string,
    registration?: object,
  ): boolean {
    const bySession = this.sessionSenders.get(serverName);
    const entry = bySession?.get(sessionId);
    if (entry?.owner !== owner) return false;
    // A registration token scopes a rollback to the registration that stored
    // it: a stale late-failing register must not delete the entry a newer
    // register of the same (server, session, connection) re-installed.
    // 登録トークンは、ロールバックの対象をそのトークンを保存した登録だけに限定する:
    // 遅れて失敗した古い登録処理が、同じ (サーバー, セッション, 接続) の新しい登録が
    // 再設置したエントリを削除してはならない。
    if (registration !== undefined && entry.registration !== registration) {
      return false;
    }
    bySession!.delete(sessionId);
    entry.release?.();
    if (bySession!.size === 0) {
      this.sessionSenders.delete(serverName);
      // Release the reservation too: keeping it would reject every later
      // workspace-wide registration of the name for the daemon's lifetime
      // while acking nothing, and the reservation's only purpose (blocking
      // cross-scope collisions) ends with the last session entry.
      // 予約も解除する: 残しておくと、何も応答（ack）しないまま、その名前の以後の
      // ワークスペース単位の登録がデーモンの生存期間中ずっと拒否されてしまう。予約の唯一の目的
      // （スコープをまたいだ衝突の阻止）は、最後のセッションエントリが消えた時点で終わる。
      this.sessionScopedServerNames.delete(serverName);
    }
    return true;
  }

  /** Currently-registered server names (tests / accounting). （現在登録されているサーバー名。テスト・集計用。ワークスペース単位のみでセッション単位は含まない） */
  serverNames(): string[] {
    return [...this.senders.keys()];
  }

  /**
   * The {@link ClientMcpMessageSender} the bridge consumes. Returns a
   * `(payload) => Promise<payload>` bound to the named server, or `undefined`
   * when no client currently hosts it. The bridge passes a `JSONRPCMessage` as
   * `payload`; we keep the public type `unknown` to match the bridge's
   * SDK-free contract.
   *
   * 日本語
   * bridge が利用する {@link ClientMcpMessageSender}。指定サーバーに束縛された
   * `(payload) => Promise<payload>` を返し、現在どのクライアントもそれをホストしていなければ
   * `undefined` を返す。bridge は `payload` として `JSONRPCMessage` を渡すが、bridge の
   * SDK 非依存な契約に合わせるため、公開型は `unknown` のままにしている。
   *
   * 【補足】アロー関数のクラスフィールドとして定義しているので `this` が常にこのインスタンスに
   * 束縛され、`registry.lookup` をそのまま bridge のオプション（`clientMcpSender`）に渡せる。
   * 返した関数を呼ぶ時点で解決する順序:
   *   1. context.sessionId があり、そのセッションの送信者があればそれを使う。
   *   2. セッション単位で予約された名前なのに送信者が無い／セッション文脈が無い場合は拒否する
   *      （他セッションの送信者やワークスペース単位の送信者へは決してフォールバックしない＝情報漏洩防止）。
   *   3. それ以外はワークスペース単位の送信者を使い、無ければ拒否する。
   * 注意: エントリの有無はこの関数「生成時」に一度取得されるが、sessionScopedServerNames は
   * 呼び出し時点の値を見る。
   */
  readonly lookup: ClientMcpMessageSender = (serverName: string) => {
    const entry = this.senders.get(serverName);
    const sessionEntries = this.sessionSenders.get(serverName);
    if (!entry && !sessionEntries) return undefined;
    return (payload, context) => {
      if (context?.sessionId) {
        const sessionEntry = sessionEntries?.get(context.sessionId);
        if (sessionEntry) return sessionEntry.sender(payload);
        if (this.sessionScopedServerNames.has(serverName)) {
          return Promise.reject(
            new Error(
              `No session-scoped MCP sender for '${serverName}' in session '${context.sessionId}'.`,
            ),
          );
        }
      }
      if (this.sessionScopedServerNames.has(serverName)) {
        return Promise.reject(
          new Error(
            `Session-scoped MCP server '${serverName}' requires a session context.`,
          ),
        );
      }
      if (!entry) {
        return Promise.reject(
          new Error(`No client MCP sender for '${serverName}'.`),
        );
      }
      return entry.sender(
        serverName,
        payload as JSONRPCMessage,
      ) as Promise<unknown>;
    };
  };
}

/**
 * Minimal slice of the bridge the provider needs: add / remove a runtime MCP
 * server in the live ACP child. Mirrors `HttpAcpBridge.addRuntimeMcpServer` /
 * `removeRuntimeMcpServer` so the provider stays decoupled from the full
 * bridge surface (and easy to fake in tests).
 *
 * 日本語
 * プロバイダーが必要とする bridge の最小限の部分: 稼働中の ACP 子プロセスにランタイム MCP
 * サーバーを追加／削除する。`HttpAcpBridge.addRuntimeMcpServer` / `removeRuntimeMcpServer` を
 * 写したもので、プロバイダーを bridge 全体の API から切り離しておける（テストでの偽装も容易になる）。
 *
 * 【補足】`subscribeEvents?` / `detachClient?` のメソッド名末尾の `?` はオプショナルメンバーで、
 * 実装側が持っていなくてもよい（Java のインターフェースの default メソッドとは異なり、
 * 呼び出し側は `bridge.subscribeEvents?.(...)` のように存在確認しつつ呼ぶ）。
 * 戻り値の `{ toolCount } | { skipped: true; reason }` はユニオン型で、追加できたか
 * スキップされたかのどちらかを表す。
 */
export interface ClientMcpBridge {
  subscribeEvents?(
    sessionId: string,
    options: { signal: AbortSignal },
  ): AsyncIterable<unknown>;
  detachClient?(sessionId: string): Promise<void>;
  addRuntimeMcpServer(
    name: string,
    config: Record<string, unknown>,
    originatorClientId: string,
  ): Promise<
    | { toolCount: number; [k: string]: unknown }
    | { skipped: true; reason: string; [k: string]: unknown }
  >;
  removeRuntimeMcpServer(
    name: string,
    originatorClientId: string,
  ): Promise<unknown>;
  /**
   * Session-scoped twins of the two above: add/remove a runtime MCP server in
   * ONE live session, without touching workspace bootstrap state, sibling
   * sessions, or sessions created later.
   *
   * 日本語
   * 上の 2 つのセッション単位版: 1 つの稼働中セッションにだけランタイム MCP サーバーを
   * 追加／削除し、ワークスペースの起動時状態、兄弟セッション、後で作られるセッションには触れない。
   */
  addSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    config: Record<string, unknown>,
    originatorClientId?: string,
  ): Promise<
    | { toolCount: number; [k: string]: unknown }
    | { skipped: true; reason: string; [k: string]: unknown }
  >;
  removeSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    originatorClientId?: string,
  ): Promise<unknown>;
}

/**
 * Register a client-hosted server into ONE live session. Mirrors the channel
 * worker's production sequence (`serve/channel-worker-group.ts`): record the
 * session sender, add the session-scoped runtime server, then confirm this
 * connection still owns the route.
 *
 * Session scope is what keeps a browser-connected filesystem (or any other
 * client-hosted capability) out of sibling sessions: the workspace-scoped add
 * fans out to every active session AND is copied onto every session created
 * later (`acp-integration/acpAgent.ts`), so a channel-driven or background
 * session would otherwise inherit tools that read the connecting user's
 * machine. `ClientMcpSenderRegistry.lookup` additionally hard-rejects a call
 * whose `context.sessionId` has no sender for a session-scoped name.
 *
 * 日本語
 * クライアントがホストするサーバーを、1 つの稼働中セッションにだけ登録する。チャネルワーカーの
 * 本番シーケンス（`serve/channel-worker-group.ts`）を写したもので、セッションの送信者を記録し、
 * セッション単位のランタイムサーバーを追加し、最後にこの接続がまだルートを所有しているかを確認する。
 *
 * セッション単位にすることで、ブラウザ接続のファイルシステム（やその他クライアント側の能力）が
 * 兄弟セッションへ漏れないようにしている: ワークスペース単位の追加はすべての稼働中セッションに
 * 展開され、さらに後で作られる全セッションにもコピーされる（`acp-integration/acpAgent.ts`）ため、
 * チャネル経由やバックグラウンドのセッションが、接続ユーザーのマシンを読むツールを継承してしまう。
 * さらに `ClientMcpSenderRegistry.lookup` は、セッション単位の名前に対して `context.sessionId` に
 * 送信者が無い呼び出しを強制的に拒否する。
 *
 * 【補足】処理の流れ:
 *   1. 登録トークン `registration` と AbortController を用意する。
 *   2. bridge.subscribeEvents でセッションのイベントを購読し（セッションを保持する目的）、
 *      registry.setSession で送信者を登録する（release でその購読を中断し、detachClient する）。
 *   3. バックグラウンドの非同期ループでイベントを監視し、`session_closed` を受けたら
 *      レジストリと子プロセス側のサーバーを片付けて onSessionClosed を呼ぶ。
 *      `client_evicted`（このクライアントが追い出された）の場合は購読を張り直して監視を続ける。
 *   4. bridge.addSessionRuntimeMcpServer で子プロセスにサーバーを追加し、skipped／設定済み
 *      サーバーの上書き（shadowedSettings）／別登録による置き換え（supersede）を検査する。
 *   5. 失敗時は、自分がまだ所有していれば送信者と子側サーバーをロールバックして例外を再送出する。
 */
async function registerSessionScopedClientMcpServer(
  registry: ClientMcpSenderRegistry,
  bridge: ClientMcpBridge,
  originatorClientId: string,
  serverName: string,
  sendSdkMcpMessage: WsClientMcpSender,
  sessionId: string,
  onSessionClosed?: () => void,
): Promise<{ toolCount: number }> {
  // Identity of THIS registration attempt, so the rollback below cannot tear
  // down a newer registration of the same (server, session) on this
  // connection: register frames dispatch off-queue, so a slow add can reject
  // after a reconnect's register already re-installed the route.
  // この登録試行そのものの識別子。下のロールバックが、この接続上の同じ (サーバー, セッション) の
  // より新しい登録を壊さないようにするためのもの: register フレームはキューを経由せずに処理されるので、
  // 遅い追加処理が、再接続後の register がルートを再設置した後に失敗（reject）することがある。
  // 【補足】`{}` は中身ではなく参照の同一性（Java の == 比較に相当）で識別するためのトークン。
  const registration = {};
  const controller = new AbortController();
  // A subscriber holds this live session without becoming a permission voter.
  // Keep the hold with the sender owner so supersession releases the old one.
  // 購読者はパーミッションの投票者にならずに、この稼働中セッションを保持（hold）する。
  // 保持を送信者の所有者と一緒に管理し、置き換え（supersession）時に古い保持が解放されるようにする。
  const events = bridge.subscribeEvents?.(sessionId, {
    signal: controller.signal,
  });
  registry.setSession(
    serverName,
    sessionId,
    (payload) =>
      sendSdkMcpMessage(
        serverName,
        payload as JSONRPCMessage,
      ) as Promise<unknown>,
    originatorClientId,
    registration,
    () => {
      controller.abort();
      void bridge.detachClient?.(sessionId).catch(() => {});
    },
  );
  // 【補足】`void (async () => { ... })()` は即時実行の非同期関数を「待たずに」起動するイディオム
  // （fire-and-forget）。`void` は戻り値の Promise を意図的に無視することを示し、末尾の
  // `.catch(() => {})` で未処理の Promise 拒否（unhandled rejection）を防いでいる。
  // `for await (const event of current)` は AsyncIterable を 1 件ずつ非同期に取り出すループで、
  // signal が abort されるとイテレーションが終わる。
  // ループの終了条件:
  //   - `session_closed` を受信 → sessionClosed=true で終了（後始末する）。
  //   - 自分で abort した（release された）→ 後始末せず終了（新しい所有者に任せる）。
  //   - ストリームが evicted 以外で終わった → セッションが閉じたとみなす。
  //   - `client_evicted` 後に終わった → 再購読して監視を続ける。
  if (events) {
    void (async () => {
      let current = events;
      let sessionClosed = false;
      try {
        while (!controller.signal.aborted) {
          let evicted = false;
          for await (const event of current) {
            const type =
              event !== null && typeof event === 'object'
                ? (event as { type?: unknown }).type
                : undefined;
            if (type === 'session_closed') {
              sessionClosed = true;
              break;
            }
            if (type === 'client_evicted') evicted = true;
          }
          if (sessionClosed || controller.signal.aborted) break;
          if (!evicted) {
            sessionClosed = true;
            break;
          }
          let replacement: typeof current | undefined;
          try {
            replacement = bridge.subscribeEvents?.(sessionId, {
              signal: controller.signal,
            });
          } catch {
            sessionClosed = true;
            break;
          }
          if (!replacement) break;
          current = replacement;
        }
      } finally {
        if (
          sessionClosed &&
          !controller.signal.aborted &&
          registry.deleteSession(
            serverName,
            sessionId,
            originatorClientId,
            registration,
          )
        ) {
          onSessionClosed?.();
          await bridge
            .removeSessionRuntimeMcpServer(
              sessionId,
              serverName,
              originatorClientId,
            )
            .catch(() => {});
        }
      }
    })().catch(() => {});
  }
  try {
    const runtimeConfig: ClientMcpOverWsRuntimeConfig = {
      type: 'sdk',
      [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true,
      // The user connected this server on purpose, for this session. Left
      // deferred, its tools sit behind tool_search and the agent has to guess
      // their names before it can use the bridge at all. The daemon's
      // chrome-devtools registration sets the same flag for the same reason.
      // ユーザーはこのサーバーを、このセッションのために意図的に接続した。遅延ロード（deferred）の
      // ままだとツールは tool_search の背後に隠れ、エージェントは bridge を使う前にツール名を
      // 推測しなければならない。デーモンの chrome-devtools 登録も同じ理由で同じフラグを設定している。
      alwaysLoadTools: true,
    };
    const result = await bridge.addSessionRuntimeMcpServer(
      sessionId,
      serverName,
      runtimeConfig,
      originatorClientId,
    );
    // 【補足】`result as { skipped?: boolean }` は型アサーション（Java のキャストに近いが
    // 実行時チェックは無い）。ユニオン型のどちらかを判別するために使っている。
    if ((result as { skipped?: boolean }).skipped) {
      throw new Error(
        `runtime MCP add skipped: ${(result as { reason?: string }).reason ?? 'unknown'}`,
      );
    }
    // Refuse to let a browser-hosted client shadow a server the user configured
    // in settings: the runtime overlay would otherwise reroute that server's
    // discovery and tool calls back through this WS client.
    // ブラウザがホストするクライアントが、ユーザーが設定ファイルで構成したサーバーを覆い隠す
    // （shadow する）ことを拒否する: そうしないとランタイムの上書き層が、そのサーバーの
    // ツール探索とツール呼び出しをこの WS クライアント経由に付け替えてしまう。
    if ((result as { shadowedSettings?: boolean }).shadowedSettings) {
      throw new Error(
        `client MCP server '${serverName}' conflicts with a configured MCP server`,
      );
    }
    // A peer may have re-registered the same (server, session) while we awaited.
    // await している間に、別の接続が同じ (サーバー, セッション) を再登録したかもしれない。
    if (!registry.ownsSession(serverName, sessionId, originatorClientId)) {
      // Dispose-during-add: the entry is gone entirely and our child-side add
      // just completed, so nothing else will remove the runtime server we
      // created. A peer-owned entry means the survivor's name-keyed child
      // server is the live one - leave it alone.
      // 追加中の破棄（dispose-during-add）: エントリは完全に消えており、子プロセス側の追加は
      // たった今完了したので、作成したランタイムサーバーを他に誰も削除しない。エントリが別の接続の
      // 所有なら、生き残った側の名前キーの子サーバーが稼働中のものなので、手を触れない。
      if (!registry.hasSession(serverName, sessionId)) {
        await bridge
          .removeSessionRuntimeMcpServer(
            sessionId,
            serverName,
            originatorClientId,
          )
          .catch(() => {});
      }
      throw new Error(
        `client MCP registration for '${serverName}' was superseded`,
      );
    }
    return { toolCount: (result as { toolCount: number }).toolCount };
  } catch (err) {
    // Owner-scoped on purpose: only tear the child-side server down while THIS
    // connection still owns the sender route. After a supersession the peer owns
    // the live tools, and removal is keyed by name — it would kill them.
    // 意図的に所有者単位にしている: この接続がまだ送信ルートを所有している間だけ、子プロセス側の
    // サーバーを破棄する。置き換え後は相手（peer）が稼働中のツールを所有しており、削除は名前を
    // キーに行われるため、それを壊してしまう。
    if (
      registry.deleteSession(
        serverName,
        sessionId,
        originatorClientId,
        registration,
      )
    ) {
      await bridge
        .removeSessionRuntimeMcpServer(
          sessionId,
          serverName,
          originatorClientId,
        )
        .catch(() => {});
    }
    throw err;
  }
}

/**
 * Build the `ClientMcpServerProvider` the WS connection injects. Wires the
 * per-connection registrar's sender into the shared registry and drives the
 * child-side runtime MCP add/remove through the bridge.
 *
 *
 * 日本語
 * WS 接続が注入する `ClientMcpServerProvider` を作る。接続ごとの registrar の送信者を共有
 * レジストリに結び付け、子プロセス側のランタイム MCP の追加／削除を bridge 経由で行う。
 *
 * 【補足】呼び出し元: packages/cli/src/serve/acp-http/index.ts と packages/cli/src/serve/server.ts
 * （WS 接続ごとに生成）。返すオブジェクトは client-mcp-ws.ts の ClientMcpWsConnection が
 * `mcp_register` / `mcp_unregister` / 切断時に呼ぶ。`scope.sessionId` があればセッション単位、
 * 無ければワークスペース単位（全セッション共通）で登録する。
 *
 * @param registry shared process-scoped sender registry (also passed to the
 *        bridge as `clientMcpSender`).
 *        （共有のプロセス単位送信者レジストリ。bridge にも `clientMcpSender` として渡される）
 * @param bridge the live ACP bridge (add/remove runtime MCP server).
 *        （稼働中の ACP bridge。ランタイム MCP サーバーの追加／削除を行う）
 * @param originatorClientId stable client id for this WS connection — used as
 *        the runtime-MCP mutation originator (audit / event attribution).
 *        （この WS 接続の安定したクライアント ID。ランタイム MCP 変更の発行者として使われる＝監査・イベントの帰属用）
 */
export function createClientMcpServerProvider(
  registry: ClientMcpSenderRegistry,
  bridge: ClientMcpBridge,
  originatorClientId: string,
): ClientMcpServerProvider {
  return {
    async registerClientMcpServer(
      serverName,
      sendSdkMcpMessage,
      scope,
      onSessionClosed,
    ) {
      if (scope?.sessionId !== undefined) {
        return registerSessionScopedClientMcpServer(
          registry,
          bridge,
          originatorClientId,
          serverName,
          sendSdkMcpMessage,
          scope.sessionId,
          onSessionClosed,
        );
      }
      // Record the sender FIRST so the child's discovery handshake — which the
      // bridge add triggers synchronously — can route `client_mcp/message`
      // frames back to this WS. Owned by this connection's client id so a peer
      // re-registering the same name can't be deleted by our teardown.
      // 送信者を「先に」記録する。bridge の追加が同期的に引き起こす子プロセスの探索ハンドシェイクが、
      // `client_mcp/message` フレームをこの WS へ戻せるようにするため。この接続のクライアント ID の
      // 所有にしておくことで、同名を再登録した相手のエントリが自分の後始末で消されないようにする。
      registry.set(serverName, sendSdkMcpMessage, originatorClientId);
      try {
        const runtimeConfig: ClientMcpOverWsRuntimeConfig = {
          // SDK-type so the child binds `SdkControlClientTransport`
          // (`isSdkMcpServerConfig`); the flag tells the child to KEEP the
          // type and bind `sendSdkMcpMessage` to the reverse ext-method.
          // SDK 型にすることで子は `SdkControlClientTransport` を結び付ける（`isSdkMcpServerConfig`）。
          // フラグは子に対して、型を保持したまま `sendSdkMcpMessage` を逆方向の拡張メソッドに
          // 結び付けるよう指示する。
          type: 'sdk',
          [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true,
        };
        const result = await bridge.addRuntimeMcpServer(
          serverName,
          runtimeConfig,
          originatorClientId,
        );
        if ((result as { skipped?: boolean }).skipped) {
          registry.delete(serverName, originatorClientId);
          throw new Error(
            `runtime MCP add skipped: ${(result as { reason?: string }).reason ?? 'unknown'}`,
          );
        }
        // Refuse to let a browser-hosted client shadow a server the user
        // configured in settings: the runtime overlay would otherwise reroute
        // that server's discovery and tool calls back through this WS client.
        // Roll back the child-side add (the catch below drops the sender route).
        // ブラウザがホストするクライアントが、ユーザーが設定で構成したサーバーを覆い隠すことを拒否する:
        // そうしないとランタイムの上書き層が、そのサーバーの探索とツール呼び出しをこの WS クライアント
        // 経由に付け替えてしまう。子プロセス側の追加をロールバックする（送信ルートは下の catch が削除する）。
        if ((result as { shadowedSettings?: boolean }).shadowedSettings) {
          await bridge
            .removeRuntimeMcpServer(serverName, originatorClientId)
            .catch(() => {});
          throw new Error(
            `client MCP server '${serverName}' conflicts with a configured MCP server`,
          );
        }
        return { toolCount: (result as { toolCount: number }).toolCount };
      } catch (err) {
        // Roll back the sender on any failure so a half-registered name can't
        // leak a dangling route.
        // 失敗時は必ず送信者をロールバックし、中途半端に登録された名前が宙ぶらりんのルートを残さないようにする。
        registry.delete(serverName, originatorClientId);
        throw err;
      }
    },
    async unregisterClientMcpServer(serverName, scope) {
      const sessionId = scope?.sessionId;
      if (sessionId !== undefined) {
        // Owner-scoped for the same reason as the workspace path below: a peer
        // that re-registered this (server, session) owns the live tools now.
        // 下のワークスペース経路と同じ理由で所有者単位: この (サーバー, セッション) を再登録した
        // 相手が、今は稼働中のツールを所有している。
        if (
          !registry.deleteSession(serverName, sessionId, originatorClientId)
        ) {
          return;
        }
        await bridge
          .removeSessionRuntimeMcpServer(
            sessionId,
            serverName,
            originatorClientId,
          )
          .catch(() => {});
        return;
      }
      // Only tear down if THIS connection still owns the route. A later
      // connection may have re-registered the same name (last-writer-wins), and
      // `Config.removeRuntimeMcpServer` is NOT owner-scoped — removing the
      // child server by name alone would kill the newer owner's live tools.
      // この接続がまだルートを所有している場合にのみ破棄する。後の接続が同名で再登録している
      // かもしれず（last-writer-wins）、`Config.removeRuntimeMcpServer` は所有者単位ではない ——
      // 名前だけで子サーバーを削除すると、新しい所有者の稼働中ツールを壊してしまう。
      if (!registry.owns(serverName, originatorClientId)) return;
      registry.delete(serverName, originatorClientId);
      // Best-effort: drop the child-side runtime server too. Idempotent on the
      // bridge (`not_present` skip).
      // ベストエフォート: 子プロセス側のランタイムサーバーも削除する。bridge 上では冪等
      // （存在しなければ `not_present` としてスキップされる）。
      await bridge
        .removeRuntimeMcpServer(serverName, originatorClientId)
        .catch(() => {});
    },
  };
}
