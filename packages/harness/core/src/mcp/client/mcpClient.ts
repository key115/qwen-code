/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Session-agnostic MCP connection.
//
// One McpClient owns exactly one transport connection to one MCP server and is
// safe to share across sessions in a process: it holds no session id, no
// elicitation bridge, and writes to no registry. It connects, discovers and
// caches tools/prompts/resources, invokes them, refreshes on `list_changed`, and
// reports every change outward through a single listener. Deciding which tools a
// session may see, gating servers, writing registries, and elicitation are the
// SessionMcpManager's job — this class is only the connection and its catalog.
//
// 日本語
// セッションに依存しない MCP 接続。
//
// 1 つの McpClient は、1 つの MCP サーバーへのちょうど 1 本の transport 接続を所有し、
// プロセス内の複数セッションで安全に共有できる。セッション ID も elicitation のブリッジも持たず、
// どのレジストリにも書き込まない。行うのは、接続、ツール/プロンプト/リソースの発見（discovery）と
// キャッシュ、それらの呼び出し、`list_changed` 通知を受けたときの再取得、そしてすべての変化を
// 1 つのリスナー経由で外へ報告することだけ。どのツールをセッションに見せるか、サーバーのゲート、
// レジストリへの書き込み、elicitation は SessionMcpManager の仕事であり、このクラスは
// 「接続とそのカタログ」だけを扱う。
//
// 【補足】このファイルの役割と全体像:
// - 生成元: mcpManager.ts（プロセス全体の接続プール）。sessionMcpManager/ がセッション単位で利用する。
// - 接続処理そのものは connector/connectMcpServer.ts の connectToMcpServer() に委譲する。
// - 状態遷移: DISCONNECTED → CONNECTING → CONNECTED（または AUTH_REQUIRED で待機 / 失敗で DISCONNECTED）。
// - 重要な並行制御:
//   * connectGeneration（世代番号）: connect/disconnect のたびに増やし、古い非同期処理が
//     後から状態を書き換えるのを防ぐ（「古い試行は身を引く」）。
//   * connectPromise / reconnectPromise / sessionRecovery: 進行中の Promise を共有し、
//     同時に呼ばれても接続処理が 1 本だけ走るようにする（Java の synchronized の代わり）。
//   * emitQueue: リスナーへのイベント配送順を保証する Promise チェーン。
// - ネットワーク系（HTTP/SSE/WebSocket）の接続が切れたときは、次のツール呼び出し時に
//   遅延再接続（ensureConnected）する。stdio（子プロセス）は自動では復活させない。

import type {
  Client,
  McpSubscription,
  ServerCapabilities,
} from '@modelcontextprotocol/client';
import type { Transport  } from '@modelcontextprotocol/client';
import { SdkHttpError, SseError } from '@modelcontextprotocol/client';
import { ReadResourceResultSchema } from '@modelcontextprotocol/core';
import { type GetPromptResult, type ListResourcesResult, type ReadResourceResult, type Resource } from '@modelcontextprotocol/client';

import type { MCPServerConfig } from '../mcpServerConfig.js';
import { runLogger } from '../../utils/runLogger.js';
import { getMcpErrorMessage } from '../errors.js';
import type { McpAuthorizationRequiredError } from '../authorization.js';
import {
  findAuthRequiredError,
  findAuthorizationActionError,
} from '../authError.js';
import type { McpConnector } from '../connector/types.js';
import { connectToMcpServer } from '../connector/connectMcpServer.js';
import { mcpServerKeyId, type McpServerKey } from '../server-key.js';
import {
  discoverTools,
  type DiscoveredMCPTool,
  type McpToolCaller,
} from '../tools/mcp-tool.js';
import {
  discoverPrompts,
  invokeMcpPrompt,
  type DiscoveredMCPPrompt,
} from '../tools/mcp-prompt.js';
import { discoverResources } from '../tools/mcp-resource.js';
import type { McpClientContext } from '../mcpClientContext.js';
import type { McpElicitationHandler } from '../elicitation.js';
import {
  mcpClientRequiresOAuth,
  mcpServerRequiresOAuth,
} from '../oauthState.js';
import { resolveMcpRequestTimeoutMs } from '../tools/mcp-timeouts.js';
import { mcpModelContext } from '../tools/mcp-model-context.js';
import { raceWithAbortSignal } from '../../utils/abort-race.js';
import type {
  McpClientCallMetadataProvider,
  McpClientConnectRequest,
  McpClientEvent,
  McpClientInit,
  McpClientListener,
} from './types.js';

/**
 * Enum representing the connection status of an MCP server.
 *
 * 日本語
 * MCP サーバーの接続状態を表す列挙型。
 * 【補足】TypeScript の文字列 enum。値が文字列なのでログや UI にそのまま出せる。
 */
export enum MCPServerStatus {
  /** Server is disconnected or experiencing errors （切断中、またはエラーが発生している） */
  DISCONNECTED = 'disconnected',
  /** Server is actively disconnecting （切断処理の最中） */
  DISCONNECTING = 'disconnecting',
  /** Server is in the process of connecting （接続処理の最中） */
  CONNECTING = 'connecting',
  /** Server is connected and ready to use （接続済みで利用可能） */
  CONNECTED = 'connected',
  /** Server needs authorization before it can connect; parked, not failed. （接続前に認可が必要。失敗ではなく「保留（park）」状態） */
  AUTH_REQUIRED = 'auth_required',
  /** Server is blocked by the settings allow/exclude lists. （設定の許可リスト/除外リストによってブロックされている） */
  BLOCKED = 'blocked',
  /** Server is disabled by settings or session enablement. （設定またはセッション単位の有効化設定で無効になっている） */
  DISABLED = 'disabled',
}

export type McpClientTransportType =
  | 'sse'
  | 'streamable_http'
  | 'websocket'
  | 'stdio'
  | 'unknown';

// 【補足】サーバー設定から通信方式（transport）を推定する。主にログ出力と遅延再接続の可否判定に使う。
// 判定の優先順位:
// 1. config.type が明示されていればそれを使う。
// 2. httpUrl があれば http、command があれば stdio（子プロセス起動）、url があれば http。
// 3. どれでもなければ unknown。
// その後、内部表記（'ws', 'http'）を外向きの名前（'websocket', 'streamable_http'）に変換する。
export function inferMcpTransportType(
  config: MCPServerConfig,
): McpClientTransportType {
  const type =
    config.type ??
    (config.httpUrl
      ? 'http'
      : config.command
        ? 'stdio'
        : config.url
          ? 'http'
          : 'unknown');

  switch (type) {
    case 'sse':
      return 'sse';
    case 'ws':
      return 'websocket';
    case 'stdio':
      return 'stdio';
    case 'http':
      return 'streamable_http';
    default:
      return 'unknown';
  }
}

// 【補足】SDK の Client.callTool() の戻り値（Promise の中身）の型を取り出している。
// ReturnType<F> は関数の戻り値型、Awaited<P> は Promise を剥がした型。SDK の型を手で写さずに済む。
export type McpCallToolResult = Awaited<ReturnType<Client['callTool']>>;

export type CallToolParams = {
  name: string;
  arguments?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

// 【補足】一覧の前後比較。追加された名前（added）と削除された名前（removed）を返す。
// list_changed で再取得したときのログ出力に使う。Set にしてから比較するので O(n)。
function catalogDelta(
  previous: readonly string[],
  next: readonly string[],
): { added: string[]; removed: string[] } {
  const previousSet = new Set(previous);
  const nextSet = new Set(next);
  return {
    added: next.filter((name) => !previousSet.has(name)),
    removed: previous.filter((name) => !nextSet.has(name)),
  };
}

// 【補足】ログ用に名前の配列を整形する。limit（既定 10）件を超えたら「…(+残り件数)」と省略する。
function formatNames(names: readonly string[], limit = 10): string {
  if (names.length === 0) return '';
  const visible = names.slice(0, limit).join(',');
  return names.length > limit ? `${visible},…(+${names.length - limit})` : visible;
}

// 【補足】リクエストの `_meta` のうち、SDK/プロトコル自身が管理するため外部から上書きさせない予約キー。
// progressToken は進捗通知の紐付け、related-task はタスク機能の関連付けに使われる。
const RESERVED_REQUEST_META_KEYS = new Set([
  'progressToken',
  'io.modelcontextprotocol/related-task',
]);

// 【補足】requestMetaProvider から受け取った `_meta` から予約キーを取り除く。
// 何も残らなければ undefined を返し、`_meta` 自体を送らないようにする。
function sanitizeRequestMeta(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const entries = Object.entries(meta).filter(
    ([key]) => !RESERVED_REQUEST_META_KEYS.has(key),
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

// 【補足】「サーバー側の MCP セッションが無効になった」ことを示すエラーかを判定する。
// Streamable HTTP ではサーバーが再起動するなどしてセッション ID が失効すると 404 が返る。
// これが true ならセッションを作り直して（再接続して）同じリクエストを再試行できる。
function isSessionInvalidError(error: unknown): boolean {
  if (error instanceof SdkHttpError) return error.status === 404;
  if ((error as { code?: unknown }).code === 404) return true;
  // Legacy SSE reports a rejected POST as a plain Error carrying the status
  // and the response body. A retired session and a stream that reconnected
  // without running initialize are both rejected before the request executes;
  // other 400s stay ordinary failures.
  // 旧来の SSE transport は、拒否された POST を「ステータスとレスポンス本文を含む普通の Error」として
  // 報告する。失効したセッションと、initialize を実行せずに再接続したストリームは、どちらも
  // リクエストの実行前に拒否される。それ以外の 400 は通常の失敗として扱う。
  // 【補足】型付きのエラーが無いため、やむを得ずメッセージ文字列で判定している。
  // -32002 は「サーバー未初期化」を表す JSON-RPC のエラーコード。
  const message = getMcpErrorMessage(error);
  if (!message.includes('Error POSTing to endpoint (HTTP 400)')) return false;
  return (
    message.includes('No active SSE session for sessionId=') ||
    message.includes('Server not initialized') ||
    /"code"\s*:\s*-32002\b/.test(message)
  );
}

/**
 * A failed `tools/list` is not an empty catalog. While the connection stays
 * up, re-discover on this backoff so a transient upstream failure heals.
 *
 * 日本語
 * `tools/list` の失敗は「ツールが 0 件」という意味ではない。接続が維持されている間は、
 * このバックオフ間隔（5 秒→20 秒→1 分→3 分→5 分）で再取得を試み、上流の一時的な障害から回復させる。
 * 【補足】`as const` で配列を読み取り専用のリテラル型にしている。5_000 の `_` は桁区切り（Java と同じ）。
 */
const TOOL_DISCOVERY_RETRY_DELAYS_MS = [
  5_000, 20_000, 60_000, 180_000, 300_000,
] as const;

/** Point-in-time protocol facts for one connected server. （接続中の 1 サーバーについて、ある時点でのプロトコル情報） */
// 【補足】source は情報の出どころ。旧プロトコルでは initialize の応答、新プロトコル（modern era）では
// discover の応答から得る。raw は応答の生データ（UI の詳細表示用）。
export interface McpConnectionInfo {
  readonly source: 'initialize' | 'discover';
  readonly capabilities: ServerCapabilities;
  readonly raw: Record<string, unknown>;
}

// 【補足】McpToolCaller を実装しているので、tools/mcp-tool.ts のツールオブジェクトから
// callTool() などを通じてこのクラスにツール実行を依頼できる。
export class McpClient implements McpToolCaller {
  private readonly serverKey: McpServerKey;
  private readonly oauthStateKey: string;
  private readonly serverName: string;
  private readonly serverConfig: MCPServerConfig;
  private readonly clientVersion: string;
  private readonly debugMode: boolean;
  private readonly hostContext: McpClientContext;
  private readonly listener: McpClientListener;
  private callMetadataProvider: McpClientCallMetadataProvider | undefined;
  private readonly requestMetaProvider:
    | (() => Record<string, unknown> | undefined)
    | undefined;
  private readonly elicitationHandler: McpElicitationHandler | undefined;

  private client: Client | undefined;
  private status: MCPServerStatus = MCPServerStatus.DISCONNECTED;
  private statusChangedAt = Date.now();
  private intentionalDisconnect = false;
  private connectAbortController: AbortController | undefined;
  /** Shared by every caller while one handshake is in flight. （ハンドシェイク実行中は、すべての呼び出し元がこの Promise を共有する） */
  private connectPromise: Promise<void> | undefined;
  /** The transport of the attempt in flight, closable while it is starting. （実行中の接続試行の transport。起動途中でも閉じられるよう保持する） */
  private connectingTransport: Transport | undefined;
  /** Bumped by every attempt and by disconnect; stale attempts stand down. （接続試行と切断のたびに増える世代番号。古い試行は自分が古いと気付いて手を引く） */
  private connectGeneration = 0;
  /** Orders this client's outward events; status must not overtake an attempt. （外向きイベントの順序を保証するキュー。状態イベントが試行の結果を追い越してはならない） */
  private emitQueue: Promise<void> = Promise.resolve();
  private lastStatusEvent:
    | { status: MCPServerStatus; reason: string | undefined; generation: number }
    | undefined;
  /** Remembered so a dropped network connection can be re-established lazily. （切れたネットワーク接続を後から遅延再接続できるよう、使ったコネクターを覚えておく） */
  private connector: McpConnector | undefined;
  private reconnectPromise: Promise<void> | undefined;
  /** One session rebuild at a time; callers share the in-flight attempt. （サーバーセッションの再構築は同時に 1 つだけ。呼び出し元は進行中の試行を共有する） */
  private sessionRecovery: Promise<boolean> | undefined;
  private subscription: McpSubscription | undefined;
  private subscriptionRetryTimer: NodeJS.Timeout | undefined;
  /** Set when the connection parked for host-brokered authorization. （ホスト仲介の認可待ちで接続が保留されたときに設定される） */
  private authorizationError: McpAuthorizationRequiredError | undefined;
  /** The error from the most recent failed connect, for diagnostics/UI. （直近で失敗した接続のエラー。診断・UI 表示用） */
  private lastConnectError: unknown;

  private tools: DiscoveredMCPTool[] = [];
  /** Why the last tool discovery failed, if it did. （直近のツール発見が失敗していれば、その理由） */
  private toolDiscoveryError: unknown;
  /** Bounded re-discovery after a failed `tools/list`; success clears it. （`tools/list` 失敗後の回数制限付き再取得タイマー。成功すると解除される） */
  private toolDiscoveryRetryTimer: NodeJS.Timeout | undefined;
  private toolDiscoveryRetryAttempt = 0;
  private promptList: DiscoveredMCPPrompt[] = [];
  private readonly promptDetails = new Map<string, GetPromptResult>();
  private resourceList: Resource[] = [];
  private readonly resourceDetails = new Map<string, ReadResourceResult>();

  // 【補足】refreshingX / pendingXRefresh の組は、list_changed 通知が連続したときの多重実行防止。
  // 再取得中に次の通知が来たら pending を立てておき、今の再取得が終わってからもう 1 回だけ実行する。
  private refreshingTools = false;
  private pendingToolRefresh = false;
  private refreshingPrompts = false;
  private pendingPromptRefresh = false;
  private refreshingResources = false;
  private pendingResourceRefresh = false;

  constructor(init: McpClientInit) {
    this.serverKey = init.serverKey;
    this.oauthStateKey = mcpServerKeyId(init.serverKey);
    this.serverName = init.serverName;
    this.serverConfig = init.serverConfig;
    this.clientVersion = init.clientVersion;
    this.debugMode = init.debugMode;
    this.hostContext = init.hostContext;
    this.listener = init.listener;
    this.callMetadataProvider = init.callMetadataProvider;
    this.requestMetaProvider = init.requestMetaProvider;
    this.elicitationHandler = init.elicitationHandler;
    runLogger.log(
      `[mcp-client] created server=${this.serverName} source=${this.serverKey.source} transport=${inferMcpTransportType(this.serverConfig)}`,
    );
  }

  // ── identity / status accessors ──────────────────────────────────────────
  // （識別情報・状態の取得メソッド群）

  getServerKey(): McpServerKey {
    return this.serverKey;
  }

  getServerName(): string {
    return this.serverName;
  }

  getServerConfig(): MCPServerConfig {
    return this.serverConfig;
  }

  getStatus(): MCPServerStatus {
    return this.status;
  }

  /** The attempt generation current listeners must compare events against. （現在の世代番号。リスナーはイベントの generation とこれを比べて古いイベントを捨てる） */
  getConnectGeneration(): number {
    return this.connectGeneration;
  }

  isConnected(): boolean {
    return this.status === MCPServerStatus.CONNECTED && this.client !== undefined;
  }

  getInstructions(): string | undefined {
    return this.client?.getInstructions();
  }

  /** Raw initialize result captured by the client; undefined until initialized. （クライアントが保持する initialize 応答の生データ。初期化前は undefined） */
  // 【補足】SDK のバージョンによってはこのメソッドが無いため、型を広げて `?.()` で「あれば呼ぶ」。
  getInitializeResult(): Record<string, unknown> | undefined {
    const client = this.client as
      | { getInitializeResult?: () => Record<string, unknown> | undefined }
      | undefined;
    return client?.getInitializeResult?.();
  }

  // 【補足】接続中サーバーのプロトコル情報を返す。プロトコル世代（era）で取得元が異なる:
  // - 'modern'（新しい MCP 仕様）: discover 応答をそのまま raw に入れる
  // - それ以外（旧来の initialize ハンドシェイク）: バージョン・capabilities 等から raw を組み立てる
  getServerInfo(): McpConnectionInfo | undefined {
    if (!this.client) return undefined;
    const era = this.client.getProtocolEra();
    const capabilities = this.client.getServerCapabilities() ?? {};
    const raw =
      era === 'modern'
        ? (this.client.getDiscoverResult() as
            | Record<string, unknown>
            | undefined)
        : {
            protocolVersion: this.client.getNegotiatedProtocolVersion(),
            capabilities,
            serverInfo: this.client.getServerVersion(),
            instructions: this.client.getInstructions(),
          };
    return {
      source: era === 'modern' ? 'discover' : 'initialize',
      capabilities,
      raw: raw ?? {},
    };
  }

  /** The authorization error that parked this connection, if any. （この接続を保留させた認可エラー。無ければ undefined） */
  getAuthorizationRequiredError():
    | McpAuthorizationRequiredError
    | undefined {
    return this.authorizationError;
  }

  /** The error from the most recent failed connect, for diagnostics/UI. （直近で失敗した接続のエラー。診断・UI 表示用） */
  getLastConnectError(): unknown {
    return this.lastConnectError;
  }

  getDiscoveredTools(): readonly DiscoveredMCPTool[] {
    return this.tools;
  }

  /** Why the last tool discovery failed; undefine once one succeeds. （直近のツール発見の失敗理由。成功すると undefined に戻る） */
  getToolDiscoveryError(): unknown {
    return this.toolDiscoveryError;
  }

  getDiscoveredPrompts(): readonly DiscoveredMCPPrompt[] {
    return this.promptList;
  }

  getDiscoveredResources(): readonly Resource[] {
    return this.resourceList;
  }

  // 【補足】サーバーが capabilities.extensions で指定 ID の拡張機能を宣言しているかを判定する。
  // hasOwnProperty.call() はプロトタイプ由来のキーを誤検出しないための定石。
  supportsExtension(extensionId: string): boolean {
    const extensions = this.client?.getServerCapabilities()?.extensions as
      | Record<string, unknown>
      | undefined;
    return extensions
      ? Object.prototype.hasOwnProperty.call(extensions, extensionId)
      : false;
  }

  setCallMetadataProvider(
    provider: McpClientCallMetadataProvider | undefined,
  ): void {
    this.callMetadataProvider = provider;
  }

  // ── connection lifecycle ─────────────────────────────────────────────────
  // （接続のライフサイクル管理）

  /**
   * Establishes the connection through the supplied connector. The connector is
   * resolved by the owner (which knows the transport-type → connector map); this
   * class only drives one server's connection.
   *
   * Concurrent callers share one in-flight attempt: sessions pool the same
   * client, so a second session registering the same server must await the
   * connection rather than start a competing handshake.
   *
   * 日本語
   * 渡されたコネクターを通して接続を確立する。コネクターは所有者が解決する（transport 種別 →
   * コネクターの対応表を知っているのは所有者）。このクラスは 1 サーバーの接続を進めるだけ。
   *
   * 同時に呼ばれた場合は、実行中の 1 つの試行を共有する。セッションは同じクライアントをプール共有
   * するので、2 つ目のセッションが同じサーバーを登録するときは、競合するハンドシェイクを始めずに
   * 既存の接続完了を待たなければならない。
   *
   * 【補足】処理の流れ:
   * 1. 実行中の connectPromise があればそれを返す（相乗り）。
   * 2. DISCONNECTED 以外（接続済み・認可待ちなど）なら例外。
   * 3. connectInternal() を開始して connectPromise に保存し、終わったら（成功・失敗問わず）消す。
   *    `this.connectPromise === attempt` の確認は、途中で disconnect() 等により別の試行に
   *    置き換わっていた場合に、新しい方を消してしまわないため。
   */
  async connect(
    connector: McpConnector,
    request: McpClientConnectRequest = {},
  ): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    if (this.status !== MCPServerStatus.DISCONNECTED) {
      throw new Error(
        `Can only connect when the client is disconnected, current state is ${this.status}`,
      );
    }
    const attempt = this.connectInternal(connector, request);
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectPromise === attempt) this.connectPromise = undefined;
    }
  }

  private async connectInternal(
    connector: McpConnector,
    request: McpClientConnectRequest,
  ): Promise<void> {
    const startedAt = Date.now();
    // 【補足】この試行の世代番号を確定する。以降、非同期処理の後で
    // `generation !== this.connectGeneration` なら「別の試行や切断に追い越された」と判断する。
    const generation = ++this.connectGeneration;
    const transport = inferMcpTransportType(this.serverConfig);
    // An action belongs to one connection attempt; a new attempt must not let
    // callers read the previous attempt's authorization.
    // 認可アクションは 1 回の接続試行に属する。新しい試行では、呼び出し元が前回の試行の認可情報を
    // 読めてはならない。
    this.authorizationError = undefined;
    this.intentionalDisconnect = false;
    // A new connection starts with a fresh discovery-retry budget.
    // 新しい接続では、ツール発見の再試行回数をリセットする。
    this.clearToolDiscoveryRetry();
    this.toolDiscoveryRetryAttempt = 0;
    this.connector = connector;
    this.setStatus(MCPServerStatus.CONNECTING);
    this.connectAbortController = new AbortController();
    runLogger.log(
      `[mcp-client] connect started server=${this.serverName} transport=${transport} allowAuthentication=${request.allowAuthentication !== false}`,
    );

    try {
      const client = await connectToMcpServer({
        clientVersion: this.clientVersion,
        serverName: this.serverName,
        serverKeyId: this.oauthStateKey,
        serverConfig: this.serverConfig,
        debugMode: this.debugMode,
        cliConfig: this.hostContext,
        connector,
        timeoutMs: resolveMcpRequestTimeoutMs(),
        signal: request.signal ?? this.connectAbortController.signal,
        allowAuthentication: request.allowAuthentication,
        elicitationHandler: this.elicitationHandler,
        // 【補足】transport が生成された時点で通知を受け、保持しておく。接続完了前に disconnect() が
        // 呼ばれても、この transport を閉じて起動途中の接続（子プロセスやソケット）を確実に止められる。
        onTransport: (transport) => {
          if (generation === this.connectGeneration) {
            this.connectingTransport = transport;
          }
        },
      });
      if (generation !== this.connectGeneration || this.intentionalDisconnect) {
        // A disconnect (or a newer attempt) owns the state now; never let this
        // attempt resurrect a connection it no longer owns.
        // 切断（またはより新しい試行）が既に状態の所有権を持っている。もう所有していない接続を、
        // この試行が復活させてはならない。
        // 【補足】接続できてしまったクライアントは閉じて捨て、呼び出し元には「置き換えられた」と伝える。
        await client.close().catch(() => {});
        throw new Error(
          `MCP server '${this.serverName}' connection attempt was superseded`,
        );
      }
      this.connectingTransport = undefined;
      this.client = client;
      this.authorizationError = undefined;
      this.lastConnectError = undefined;
      // 【補足】接続成功後の後処理: 切断・エラー時のハンドラーを仕込み、list_changed などの
      // 通知ハンドラーを登録し、CONNECTED を通知する。新プロトコルの購読（subscription）開始は
      // 待たずに裏で進める（`void` は Promise を意図的に待たないことを示す書き方）。
      this.wrapClientLifetimeHandlers(client);
      this.registerNotificationHandlers(client);
      this.setStatus(MCPServerStatus.CONNECTED);
      void this.openModernSubscription(client);
      runLogger.log(
        `[mcp-client] connect completed server=${this.serverName} transport=${transport} durationMs=${Date.now() - startedAt}`,
      );
    } catch (error) {
      const failed = this.client;
      this.client = undefined;
      this.closeSubscription();
      this.lastConnectError = error;
      if (failed) {
        await failed.close().catch(() => {});
      }
      if (generation !== this.connectGeneration) {
        // The attempt was stopped or replaced; its state is not ours to write.
        // この試行は停止されたか置き換えられた。状態を書き込む権利はこの試行には無い。
        throw error;
      }
      // 【補足】エラーの入れ子から認証関連のエラーを探す（authError.ts）。ホスト仲介の認可アクションを
      // 優先し、無ければ一般的な認証エラーを探す。OAuth が必要だと既に記録されている
      // （mcpClientRequiresOAuth）場合も認証待ちとして扱う。
      const authorizationAction = findAuthorizationActionError(error);
      const authRequiredError = authorizationAction ?? findAuthRequiredError(error);
      if (
        authRequiredError !== undefined ||
        mcpClientRequiresOAuth.has(this.oauthStateKey)
      ) {
        if (authorizationAction) {
          this.authorizationError = authorizationAction;
          runLogger.log(
            `[mcp-client] authorization action captured server=${this.serverName}`,
          );
        }
        // Park rather than fail: a 401 that still cannot complete OAuth (or an
        // auth attempt that failed later) must keep the server in AUTH_REQUIRED
        // so the session can mint the authenticate pseudo-tool.
        // 失敗ではなく保留にする。401 を受けたがまだ OAuth を完了できない場合（または後から認証の
        // 試みが失敗した場合）でも、サーバーを AUTH_REQUIRED に留めておく必要がある。そうすれば
        // セッションが「認証用の疑似ツール（authenticate pseudo-tool）」を生成でき、モデルや
        // ユーザーがそこから認証を始められる。
        // 【補足】ここでは例外を投げずに return する点に注意（呼び出し元から見ると connect() は成功扱い）。
        this.setStatus(MCPServerStatus.AUTH_REQUIRED, 'auth_required');
        runLogger.log(
          `[mcp-client] connect parked server=${this.serverName} transport=${transport} reason=auth_required durationMs=${Date.now() - startedAt}`,
        );
        return;
      }
      this.setStatus(MCPServerStatus.DISCONNECTED, 'connect_failed');
      runLogger.log(
        `[mcp-client] connect failed server=${this.serverName} transport=${transport} durationMs=${Date.now() - startedAt}`,
      );
      throw error;
    }
  }

  // 【補足】ユーザー操作などによる意図的な切断。intentionalDisconnect を立てるので、
  // 以後 ensureConnected() による自動再接続は行われない（再度 connect() が必要）。
  // 実行中の接続試行も、世代番号を進めて AbortController で中断し、起動途中の transport を閉じる。
  async disconnect(): Promise<void> {
    const startedAt = Date.now();
    const previousStatus = this.status;
    this.closeSubscription();
    this.clearToolDiscoveryRetry();
    this.toolDiscoveryRetryAttempt = 0;
    // A stopped attempt must not finish later and resurrect the connection.
    // 停止した試行が後から完了して接続を復活させてはならない。
    this.connectGeneration += 1;
    this.intentionalDisconnect = true;
    this.connectAbortController?.abort();
    const connecting = this.connectingTransport;
    this.connectingTransport = undefined;
    // A new connect may start immediately; the old attempt stands down.
    // 新しい connect() をすぐ始められるようにする。古い試行は身を引く。
    this.connectPromise = undefined;
    if (connecting) {
      await connecting.close().catch((error: unknown) => {
        runLogger.debug(
          `[mcp-client] closing connecting transport failed for '${this.serverName}': ${getMcpErrorMessage(error)}`,
        );
      });
    }
    const client = this.client;
    this.client = undefined;
    runLogger.log(
      `[mcp-client] disconnect started server=${this.serverName} status=${previousStatus}`,
    );
    if (
      this.status === MCPServerStatus.CONNECTED ||
      this.status === MCPServerStatus.CONNECTING
    ) {
      this.setStatus(MCPServerStatus.DISCONNECTING, 'user_disabled');
    }
    if (client) {
      try {
        await client.close();
      } catch (error) {
        runLogger.debug(
          `[mcp-client] close failed for '${this.serverName}': ${getMcpErrorMessage(error)}`,
        );
      }
    }
    this.setStatus(MCPServerStatus.DISCONNECTED, 'user_disabled');
    runLogger.log(
      `[mcp-client] disconnect completed server=${this.serverName} durationMs=${Date.now() - startedAt}`,
    );
  }

  /**
   * Drops a live connection without marking it intentionally disconnected, so
   * the owner may reconnect it later. Used when a delivery on the connection
   * failed and the socket can no longer be trusted.
   *
   * 日本語
   * 稼働中の接続を、意図的な切断とはマークせずに落とす。そのため所有者は後で再接続できる。
   * この接続上での送信が失敗し、ソケットをもう信頼できないときに使う。
   * 【補足】disconnect() と違い intentionalDisconnect を立てないので、次のツール呼び出しで
   * ensureConnected() が遅延再接続を試みる。sendNotification() の失敗時などに呼ばれる。
   */
  abortConnection(reason: string): void {
    if (this.status !== MCPServerStatus.CONNECTED) return;
    this.clearToolDiscoveryRetry();
    runLogger.log(
      `[mcp-client] abort connection server=${this.serverName} reason=${reason}`,
    );
    const client = this.client;
    this.client = undefined;
    this.setStatus(MCPServerStatus.DISCONNECTED, reason);
    void client?.close().catch(() => {});
  }

  /**
   * Lazily re-establishes a dropped network connection (before a tool call)
   * and refreshes the catalog. A stdio connection is not lazily
   * recoverable — a spawned process that died stays dead until an explicit
   * restart — and an AUTH_REQUIRED server stays parked until authorized.
   *
   * 日本語
   * 切れたネットワーク接続を（ツール呼び出しの直前に）遅延的に再確立し、カタログを更新する。
   * stdio 接続は遅延回復できない（起動した子プロセスが死んだら、明示的に再起動するまで死んだまま）。
   * また AUTH_REQUIRED のサーバーは認可されるまで保留のまま。
   *
   * 【補足】再接続しない条件: 意図的に切断された / DISCONNECTED 以外の状態 / コネクター未記憶 /
   * ネットワーク系でない transport。再接続中の Promise は reconnectPromise で共有する。
   */
  async ensureConnected(): Promise<void> {
    if (this.status === MCPServerStatus.CONNECTED && this.client) return;
    if (this.reconnectPromise) return this.reconnectPromise;
    if (this.intentionalDisconnect) {
      throw new Error(`MCP server '${this.serverName}' was disconnected`);
    }
    if (
      this.status !== MCPServerStatus.DISCONNECTED ||
      !this.connector ||
      !this.isNetworkTransport()
    ) {
      throw new Error(`MCP server '${this.serverName}' is not connected`);
    }
    const startedAt = Date.now();
    runLogger.log(
      `[mcp-client] lazy reconnect started server=${this.serverName} transport=${inferMcpTransportType(this.serverConfig)}`,
    );
    const reconnect = this.connect(this.connector).then(async () => {
      if (this.isConnected()) await this.discover();
    });
    this.reconnectPromise = reconnect;
    try {
      await reconnect;
      runLogger.log(
        `[mcp-client] lazy reconnect completed server=${this.serverName} durationMs=${Date.now() - startedAt}`,
      );
    } catch (error) {
      runLogger.log(
        `[mcp-client] lazy reconnect failed server=${this.serverName} durationMs=${Date.now() - startedAt}`,
      );
      throw error;
    } finally {
      if (this.reconnectPromise === reconnect) {
        this.reconnectPromise = undefined;
      }
    }
  }

  /**
   * Recovers a dropped connection on behalf of one call. Cancelling the call or
   * reaching the deadline ends only this wait; the reconnect itself is shared.
   *
   * 日本語
   * 1 回の呼び出しのために、切れた接続を回復させる。呼び出しのキャンセルや期限切れで終わるのは
   * 「この呼び出しの待機」だけで、再接続そのものは他の呼び出しと共有され続ける。
   *
   * 【補足】仕組み:
   * 1. タイムアウト用の AbortController（deadline）を作り、一定時間後に TimeoutError で中断させる。
   * 2. 呼び出し側の signal と deadline を AbortSignal.any() で合成し、どちらかで待機を打ち切る。
   * 3. raceWithAbortSignal() は「Promise の完了」と「中断」の早い方で終わるので、
   *    中断されても ensureConnected() 自体は裏で続き、他の待機者は結果を受け取れる。
   */
  async recoverConnection(signal?: AbortSignal): Promise<void> {
    const deadline = new AbortController();
    const timer = setTimeout(
      () =>
        deadline.abort(
          new DOMException(
            'MCP connection recovery timed out.',
            'TimeoutError',
          ),
        ),
      resolveMcpRequestTimeoutMs(),
    );
    try {
      await raceWithAbortSignal(
        // The connection outlives the call, so it must not capture the call's model context.
        // 接続は呼び出しより長生きするので、呼び出しのモデルコンテキストを取り込んではならない。
        // 【補足】mcpModelContext は AsyncLocalStorage（スレッドローカルの非同期版）。exit() でその外に出て
        // 再接続することで、特定の呼び出しのセッション情報が接続処理に紛れ込むのを防ぐ。
        mcpModelContext.exit(() => this.ensureConnected()),
        signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Sends a protocol notification on the live connection. The SDK notification
   * API takes no AbortSignal, so a timeout drops the connection rather than
   * leaving the caller wedged. The error is surfaced verbatim; callers that push
   * credentials are responsible for sanitizing before propagating.
   *
   * 日本語
   * 稼働中の接続でプロトコル通知（notification）を送る。SDK の通知 API は AbortSignal を受け取らない
   * ため、タイムアウトしたら接続ごと落とし、呼び出し元が固まったままにならないようにする。
   * エラーはそのまま返す。資格情報を送る呼び出し元は、エラーを伝播する前に自分でサニタイズする責任がある。
   *
   * 【補足】Promise.race() で「送信」と「タイムアウトで reject する Promise」を競争させている。
   * `Promise<never>` は決して正常完了しない Promise の型。finally でタイマーを必ず解除する。
   */
  async sendNotification(method: string, params: unknown): Promise<void> {
    const client = this.client;
    if (!client || this.status !== MCPServerStatus.CONNECTED) {
      throw new Error(
        `Cannot send '${method}' to '${this.serverName}': not connected`,
      );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.notification({
          method,
          params,
        } as Parameters<Client['notification']>[0]),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`notification '${method}' timed out`)),
            resolveMcpRequestTimeoutMs(),
          );
        }),
      ]);
    } catch (error) {
      this.abortConnection(`notification '${method}' failed`);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ── discovery + cache ────────────────────────────────────────────────────
  // （発見とキャッシュ）

  /** Discovers and caches all three catalogs, then announces each. （3 種類のカタログ（プロンプト・ツール・リソース）をすべて発見してキャッシュし、それぞれ通知する） */
  async discover(request: { signal?: AbortSignal } = {}): Promise<void> {
    await this.listPrompts(request);
    await this.discoverTools(request);
    await this.listResources(request);
  }

  // 【補足】tools/list を呼んでツール一覧を取得する。実処理は tools/mcp-tool.ts の discoverTools()。
  // 失敗時は onError で toolDiscoveryError に記録され、既存の一覧は維持したまま再試行を予約する。
  // `this.client!` の `!` は「ここでは undefined ではない」とコンパイラに伝える非 null アサーション
  // （直前の assertConnected() で保証している）。
  async discoverTools(
    request: { signal?: AbortSignal } = {},
  ): Promise<readonly DiscoveredMCPTool[]> {
    this.assertConnected();
    const startedAt = Date.now();
    this.toolDiscoveryError = undefined;
    const tools = await discoverTools(
      this.serverName,
      this.serverConfig,
      this.client!,
      this,
      this.hostContext,
      {
        signal: request.signal ?? this.connectAbortController?.signal,
        progressReporter: this.connector?.progressReporter,
        onError: (error) => {
          this.toolDiscoveryError = error;
        },
      },
    );
    if (this.toolDiscoveryError === undefined) {
      this.tools = tools;
      this.toolDiscoveryRetryAttempt = 0;
      this.clearToolDiscoveryRetry();
    } else {
      // Keep the catalog the session already has; ask again on the backoff.
      // セッションが既に持っているカタログは維持し、バックオフ間隔で再度問い合わせる。
      this.scheduleToolDiscoveryRetry();
    }
    runLogger.log(
      `[mcp-client] tools listed server=${this.serverName} count=${tools.length} durationMs=${Date.now() - startedAt}`,
    );
    return tools;
  }

  // 【補足】prompts/list を呼んでプロンプト一覧を取得する。一覧が変わり得るので、
  // getPrompt() 用の個別結果キャッシュ（promptDetails）もここで捨てる。
  async listPrompts(
    request: { signal?: AbortSignal } = {},
  ): Promise<readonly DiscoveredMCPPrompt[]> {
    this.assertConnected();
    const startedAt = Date.now();
    const prompts = await discoverPrompts(
      this.serverName,
      this.client!,
      this.hostContext,
      { signal: request.signal ?? this.connectAbortController?.signal },
    );
    this.promptList = prompts;
    this.promptDetails.clear();
    runLogger.log(
      `[mcp-client] prompts listed server=${this.serverName} count=${prompts.length} durationMs=${Date.now() - startedAt}`,
    );
    return prompts;
  }

  /**
   * One `resources/list` page, as the server returned it: `nextCursor` is
   * passed back for the next page. Unlike {@link listResources} this does not
   * walk the whole catalog or touch the cached one.
   *
   * 日本語
   * サーバーが返したままの `resources/list` の 1 ページ分。次のページを取るには `nextCursor` を
   * 渡し返す。{@link listResources} と違い、カタログ全体をたどらず、キャッシュにも触れない。
   * 【補足】UI でリソースをページ送りしながら表示するような用途向け（ページング API）。
   */
  async listResourcesPage(cursor?: string): Promise<ListResourcesResult> {
    this.assertConnected();
    return this.client!.listResources(cursor ? { cursor } : {}, {
      timeout: resolveMcpRequestTimeoutMs(),
    });
  }

  // 【補足】全ページをたどってリソース一覧を取得・キャッシュする（実処理は tools/mcp-resource.ts）。
  async listResources(
    request: { signal?: AbortSignal } = {},
  ): Promise<readonly Resource[]> {
    this.assertConnected();
    const startedAt = Date.now();
    const resources = await discoverResources(
      this.serverName,
      this.client!,
      this.hostContext,
      { signal: request.signal ?? this.connectAbortController?.signal },
    );
    this.resourceList = resources;
    this.resourceDetails.clear();
    runLogger.log(
      `[mcp-client] resources listed server=${this.serverName} count=${resources.length} durationMs=${Date.now() - startedAt}`,
    );
    return resources;
  }

  // ── invocation ───────────────────────────────────────────────────────────
  // （呼び出し処理）

  /**
   * Tool-call entry point and the {@link McpToolCaller} the discovered tools
   * call back through. Merges any contributed `_meta` (contributed keys win, so
   * a tool argument cannot spoof the provider's namespace).
   *
   * 日本語
   * ツール呼び出しの入口であり、発見済みツールがコールバックしてくる {@link McpToolCaller}。
   * 付与された `_meta` をマージする（付与側のキーが優先されるので、ツール引数が提供者の名前空間を
   * 偽装できない）。
   *
   * 【注意: 実装との差異】この JSDoc は内容的に下の callMcpTool() / applyCallMetadata() の説明で、
   * 直後の isNetworkTransport() の説明ではない（コメントの位置がずれている）。
   * isNetworkTransport() 自体は「設定が HTTP/SSE/WebSocket などネットワーク系の接続か」を判定し、
   * 遅延再接続やセッション再構築ができるかどうかの判断に使われる。
   */
  private isNetworkTransport(): boolean {
    return !!(
      this.serverConfig.url ||
      this.serverConfig.httpUrl ||
      this.serverConfig.type === 'http' ||
      this.serverConfig.type === 'sse' ||
      this.serverConfig.type === 'ws'
    );
  }

  /**
   * The server retired the session: a 404 on a request that carried the
   * session id, or a legacy SSE POST rejected before execution. Drop the
   * connection and rebuild it once; a retry of the current request is the
   * caller's decision.
   *
   * 日本語
   * サーバーがセッションを廃止した（セッション ID 付きのリクエストに 404 が返った、または旧 SSE の
   * POST が実行前に拒否された）。接続を落として 1 回だけ作り直す。今のリクエストを再試行するかは
   * 呼び出し元が決める。
   * 【補足】同時に複数のリクエストが 404 を受けても再構築は 1 回だけになるよう、sessionRecovery の
   * Promise を共有する。戻り値は再構築に成功したかどうか。
   */
  private recoverExpiredSession(): Promise<boolean> {
    if (this.sessionRecovery) return this.sessionRecovery;
    const run = this.rebuildSession().finally(() => {
      if (this.sessionRecovery === run) this.sessionRecovery = undefined;
    });
    this.sessionRecovery = run;
    return run;
  }

  // 【補足】セッション再構築の本体:
  // 1. 古いクライアントを外して購読を閉じ、DISCONNECTED（理由 session_expired）にする。
  // 2. 古いクライアントを閉じる（失敗してもデバッグログのみ）。
  // 3. ensureConnected() で遅延再接続（intentionalDisconnect は立てていないので再接続が走る）。
  private async rebuildSession(): Promise<boolean> {
    if (!this.connector || !this.isNetworkTransport()) return false;
    const stale = this.client;
    this.client = undefined;
    this.closeSubscription();
    this.setStatus(MCPServerStatus.DISCONNECTED, 'session_expired');
    await stale?.close().catch((error: unknown) => {
      runLogger.debug(
        `[mcp-client] closing expired session failed for '${this.serverName}': ${getMcpErrorMessage(error)}`,
      );
    });
    try {
      await this.ensureConnected();
      runLogger.log(
        `[mcp-client] session recovered server=${this.serverName}`,
      );
      return true;
    } catch (error) {
      runLogger.warn(
        `[mcp-client] session recovery failed server=${this.serverName}: ${getMcpErrorMessage(error)}`,
      );
      return false;
    }
  }

  // 【補足】MCP の tools/call を実行する。tools/mcp-tool.ts のツールから呼ばれる中心的なメソッド。
  // 流れ:
  // 1. セッション再構築中なら終わるのを待ち、未接続なら recoverConnection() で回復を試みる。
  // 2. callMetadataProvider（プロセス共通）と requestMeta（セッション単位）から `_meta` を組み立てる。
  // 3. client.callTool() を実行。
  // 4. 「セッション無効」エラーならリクエストは実行されていないので、セッションを作り直して 1 回だけ再試行する。
  //    （それ以外のエラーは、サーバー側で実行済みかもしれないので再試行しない＝副作用の二重実行を防ぐ）
  async callMcpTool(
    params: CallToolParams,
    options?: {
      timeout?: number;
      signal?: AbortSignal;
      /** Per-request `_meta`; overrides the session-level provider. （リクエスト単位の `_meta`。セッション単位の provider より優先される） */
      requestMeta?: Record<string, unknown>;
    },
  ): Promise<McpCallToolResult> {
    // A rebuild already in flight owns the connection state; wait for it
    // instead of reporting the transient gap as "not connected".
    // 実行中の再構築が接続状態を握っているので、一時的な切れ目を「未接続」と報告せず、その完了を待つ。
    if (this.sessionRecovery) await this.sessionRecovery;
    if (!this.isConnected()) await this.recoverConnection(options?.signal);
    const client = this.client;
    if (!client || this.status !== MCPServerStatus.CONNECTED) {
      throw new Error(`MCP server '${this.serverName}' is not connected`);
    }
    const startedAt = Date.now();
    runLogger.log(
      `[mcp-client] tool call started server=${this.serverName} tool=${params.name}`,
    );
    // 【補足】分割代入で requestMeta だけを取り出し、残り（timeout, signal）を callOptions にまとめて SDK に渡す。
    const { requestMeta: explicitRequestMeta, ...callOptions } = options ?? {};
    let effectiveParams: CallToolParams | undefined;
    try {
      const contributed = this.callMetadataProvider
        ? await this.callMetadataProvider(this)
        : undefined;
      effectiveParams = this.applyCallMetadata(
        params,
        contributed,
        explicitRequestMeta ?? this.requestMetaProvider?.(),
      );
      const result = await client.callTool(
        effectiveParams,
        callOptions,
      );
      runLogger.log(
        `[mcp-client] tool call completed server=${this.serverName} tool=${params.name} isError=${result.isError === true} durationMs=${Date.now() - startedAt}`,
      );
      return result;
    } catch (error) {
      runLogger.log(
        `[mcp-client] tool call failed server=${this.serverName} tool=${params.name} durationMs=${Date.now() - startedAt}`,
      );
      // A session-invalid rejection means the request did not run: rebuild the
      // connection and retry this request at most once.
      // 「セッション無効」による拒否はリクエストが実行されなかったことを意味する。
      // 接続を作り直し、このリクエストを最大 1 回だけ再試行する。
      if (
        effectiveParams &&
        isSessionInvalidError(error) &&
        (await this.recoverExpiredSession())
      ) {
        const refreshed = this.client;
        if (refreshed) {
          return refreshed.callTool(effectiveParams, callOptions);
        }
      }
      throw error;
    }
  }

  // 【補足】prompts/get でプロンプト本文を取得する。名前と引数の組を JSON 文字列にしたものを
  // キャッシュキーにして、同じ要求には再取得せずキャッシュを返す（list_changed で破棄される）。
  async getPrompt(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<GetPromptResult> {
    this.assertConnected();
    const cacheKey = JSON.stringify([name, args]);
    const cached = this.promptDetails.get(cacheKey);
    if (cached) {
      runLogger.log(
        `[mcp-client] prompt served from cache server=${this.serverName} prompt=${name}`,
      );
      return cached;
    }
    const result = await invokeMcpPrompt(
      this.serverName,
      this.client!,
      name,
      args,
      this.hostContext,
    );
    this.promptDetails.set(cacheKey, result);
    return result;
  }

  async getResource(
    uri: string,
    options?: {
      signal?: AbortSignal;
      /** Per-request `_meta`; overrides the session-level provider. （リクエスト単位の `_meta`。セッション単位の provider より優先される） */
      requestMeta?: Record<string, unknown>;
    },
  ): Promise<ReadResourceResult> {
    // 【補足】resources/read でリソースを読む。`_meta` が無い読み取りだけ URI 単位でキャッシュする。
    this.assertConnected();
    const startedAt = Date.now();
    const { requestMeta: explicitRequestMeta, ...callOptions } = options ?? {};
    const requestMeta = sanitizeRequestMeta(
      explicitRequestMeta ?? this.requestMetaProvider?.(),
    );
    // Context-bearing reads may be personalized by the server, so the shared
    // per-connection cache must not serve or store them.
    // コンテキスト（`_meta`）付きの読み取りはサーバーが利用者ごとに内容を変えるかもしれないので、
    // 接続単位で共有されるキャッシュから返したり保存したりしてはならない。
    // 【補足】これを怠ると、あるセッション向けの内容が別セッションに漏れる恐れがある。
    const cached = requestMeta ? undefined : this.resourceDetails.get(uri);
    if (cached) {
      runLogger.log(
        `[mcp-client] resource served from cache server=${this.serverName} uri=${uri}`,
      );
      return cached;
    }
    try {
      const result = await this.client!.request(
        {
          method: 'resources/read',
          params: { uri, ...(requestMeta ? { _meta: requestMeta } : {}) },
        },
        ReadResourceResultSchema,
        { timeout: resolveMcpRequestTimeoutMs(), ...callOptions },
      );
      if (!requestMeta) this.resourceDetails.set(uri, result);
      runLogger.log(
        `[mcp-client] resource read server=${this.serverName} uri=${uri} durationMs=${Date.now() - startedAt}`,
      );
      return result;
    } catch (error) {
      runLogger.log(
        `[mcp-client] resource read failed server=${this.serverName} uri=${uri} durationMs=${Date.now() - startedAt}`,
      );
      throw error;
    }
  }

  /** Alias for {@link getResource} — the session-facing read verb. （{@link getResource} の別名。セッション側から使う読み取り用の名前） */
  async readResource(
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadResourceResult> {
    return this.getResource(uri, options);
  }

  // ── internals ────────────────────────────────────────────────────────────
  // （内部で使うヘルパー群）

  // 【補足】ツール呼び出しパラメーターに `_meta` をマージする。スプレッドは後に書いたものが勝つので、
  // 優先順位は「ツール引数側の _meta < セッション単位の _meta < callMetadataProvider の付与分」。
  // 付与するものが何も無ければ元の params をそのまま返す。
  private applyCallMetadata(
    params: CallToolParams,
    contributed: Record<string, unknown> | undefined,
    requestMeta: Record<string, unknown> | undefined,
  ): CallToolParams {
    const sessionMeta = sanitizeRequestMeta(requestMeta);
    if (!sessionMeta && (!contributed || Object.keys(contributed).length === 0))
      return params;
    return {
      ...params,
      _meta: { ...params._meta, ...sessionMeta, ...contributed },
    };
  }

  private assertConnected(): void {
    if (this.status !== MCPServerStatus.CONNECTED || !this.client) {
      throw new Error(`MCP server '${this.serverName}' is not connected`);
    }
  }

  // 【補足】SDK クライアントの onclose / onerror ハンドラーを差し替える（既存ハンドラーも先に呼ぶ）。
  // - onclose: 意図しない切断（ネットワーク断・子プロセス終了）なら DISCONNECTED（理由 network）にする。
  //   これにより次のツール呼び出しで ensureConnected() による遅延再接続が可能になる。
  // - onerror: ログを出し、旧 SSE のストリーム再接続を検知したらセッションを作り直す。
  private wrapClientLifetimeHandlers(client: Client): void {
    const previousClose = client.onclose;
    client.onclose = () => {
      previousClose?.();
      this.closeSubscription();
      this.clearToolDiscoveryRetry();
      if (
        !this.intentionalDisconnect &&
        (this.status === MCPServerStatus.CONNECTED ||
          this.status === MCPServerStatus.CONNECTING)
      ) {
        this.client = undefined;
        this.setStatus(MCPServerStatus.DISCONNECTED, 'network');
      }
    };
    const previousError = client.onerror;
    client.onerror = (error: Error) => {
      previousError?.(error);
      runLogger.debug(
        `[mcp-client] transport error on '${this.serverName}': ${getMcpErrorMessage(error)}`,
      );
      // The legacy SSE transport reconnects its own EventSource, which gives
      // the server a new session id without re-running initialize. Rebuild the
      // MCP session instead of sending requests over the uninitialized stream.
      // 旧来の SSE transport は自力で EventSource を再接続するが、その際サーバーは initialize を
      // 再実行しないまま新しいセッション ID を払い出す。初期化されていないストリームにリクエストを
      // 送るのではなく、MCP セッションを作り直す。
      if (
        error instanceof SseError &&
        this.serverConfig.type === 'sse' &&
        this.client === client &&
        this.status === MCPServerStatus.CONNECTED &&
        !this.intentionalDisconnect
      ) {
        runLogger.log(
          `[mcp-client] SSE stream lost server=${this.serverName}; rebuilding session`,
        );
        void this.recoverExpiredSession();
      }
    };
  }

  // 【補足】サーバーが capabilities で対応を宣言している機能についてだけ、通知ハンドラーを登録する。
  // - notifications/*/list_changed: 一覧が変わった通知 → refreshTools() などで再取得してリスナーへ通知
  // - notifications/progress: ツール実行中の進捗 → progressReporter（client/progress.ts）へ転送
  private registerNotificationHandlers(client: Client): void {
    const capabilities = client.getServerCapabilities();
    if (capabilities?.tools) {
      client.setNotificationHandler(
        'notifications/tools/list_changed',
        async () => {
          runLogger.log(
            `[mcp-client] tools/list_changed received server=${this.serverName}`,
          );
          await this.refreshTools();
        },
      );
    }
    if (capabilities?.resources) {
      client.setNotificationHandler(
        'notifications/resources/list_changed',
        async () => {
          runLogger.log(
            `[mcp-client] resources/list_changed received server=${this.serverName}`,
          );
          await this.refreshResources();
        },
      );
    }
    if (capabilities?.prompts) {
      client.setNotificationHandler(
        'notifications/prompts/list_changed',
        async () => {
          runLogger.log(
            `[mcp-client] prompts/list_changed received server=${this.serverName}`,
          );
          await this.refreshPrompts();
        },
      );
    }
    if (this.connector?.progressReporter) {
      client.setNotificationHandler(
        'notifications/progress',
        async (notification) => {
          this.connector?.progressReporter?.handleProgress?.({
            params: notification.params,
          });
        },
      );
    }
  }

  /**
   * 2026-07-28 servers only deliver list_changed on a subscriptions/listen
   * stream the client opened; legacy connections keep unsolicited delivery.
   *
   * 日本語
   * 2026-07-28 版仕様のサーバーは、クライアントが開いた subscriptions/listen ストリーム上でしか
   * list_changed を送らない。旧来の接続では、要求しなくても通知が届く方式のまま。
   *
   * 【補足】処理の流れ:
   * 1. 新プロトコル（modern）でなければ何もしない。
   * 2. サーバーが対応している一覧だけをフィルターに入れて client.listen() で購読を開く。
   * 3. 購読を開いている間に接続が変わっていたら、開いた購読を閉じて終わる。
   * 4. 購読がサーバー側（'remote'）の都合で閉じられたら、1 秒後に開き直す（scheduleSubscriptionRetry）。
   */
  private async openModernSubscription(client: Client): Promise<void> {
    if (client.getProtocolEra() !== 'modern') return;
    const capabilities = client.getServerCapabilities();
    const filter = {
      ...(capabilities?.tools ? { toolsListChanged: true } : {}),
      ...(capabilities?.prompts ? { promptsListChanged: true } : {}),
      ...(capabilities?.resources ? { resourcesListChanged: true } : {}),
    };
    if (Object.keys(filter).length === 0) return;

    try {
      const subscription = await client.listen(filter);
      if (this.client !== client || !this.isConnected()) {
        await subscription.close().catch(() => {});
        return;
      }
      this.closeSubscription();
      this.subscription = subscription;
      void subscription.closed.then((reason) => {
        if (this.subscription === subscription) {
          this.subscription = undefined;
        }
        if (
          reason === 'remote' &&
          this.client === client &&
          this.isConnected()
        ) {
          this.scheduleSubscriptionRetry(client);
        }
      });
    } catch (error) {
      runLogger.warn(
        `[mcp-client] subscriptions/listen failed for '${this.serverName}': ${getMcpErrorMessage(error)}`,
      );
    }
  }

  // 【補足】購読の再オープンを 1 秒後に予約する（多重予約しない）。timer.unref() はこのタイマーが
  // Node.js プロセスの終了を妨げないようにする指定（残っていてもプロセスは終われる）。
  private scheduleSubscriptionRetry(client: Client): void {
    if (this.subscriptionRetryTimer) return;
    const timer = setTimeout(() => {
      this.subscriptionRetryTimer = undefined;
      if (this.client === client && this.isConnected()) {
        void this.openModernSubscription(client);
      }
    }, 1_000);
    timer.unref?.();
    this.subscriptionRetryTimer = timer;
  }

  private closeSubscription(): void {
    if (this.subscriptionRetryTimer) {
      clearTimeout(this.subscriptionRetryTimer);
      this.subscriptionRetryTimer = undefined;
    }
    const subscription = this.subscription;
    this.subscription = undefined;
    void subscription?.close().catch((error: unknown) => {
      runLogger.debug(
        `[mcp-client] subscription close failed for '${this.serverName}': ${getMcpErrorMessage(error)}`,
      );
    });
  }

  // 【補足】list_changed 通知や再試行タイマーから呼ばれ、ツール一覧を取り直してリスナーへ通知する。
  // 多重実行防止の仕組み（refreshPrompts / refreshResources も同じ形）:
  // 1. 既に再取得中なら pending フラグを立てて即 return。
  // 2. do...while ループで取得し、ループ中に pending が立っていたらもう 1 周する。
  // これにより、通知が何回連続しても「実行中 1 本 + 追加 1 回」に収まり、最新状態も取りこぼさない。
  private async refreshTools(): Promise<void> {
    if (this.refreshingTools) {
      this.pendingToolRefresh = true;
      return;
    }
    this.refreshingTools = true;
    try {
      do {
        this.pendingToolRefresh = false;
        if (!this.isConnected()) break;
        const previous = this.tools.map((tool) => tool.serverToolName);
        this.toolDiscoveryError = undefined;
        const tools = await discoverTools(
          this.serverName,
          this.serverConfig,
          this.client!,
          this,
          this.hostContext,
          {
            progressReporter: this.connector?.progressReporter,
            onError: (error) => {
              this.toolDiscoveryError = error;
            },
          },
        );
        if (this.toolDiscoveryError !== undefined) {
          // A failed refresh must not erase the catalog the session already
          // has; ask again on the backoff.
          // 再取得が失敗しても、セッションが既に持っているカタログを消してはならない。
          // バックオフ間隔で再度問い合わせる。
          this.scheduleToolDiscoveryRetry();
          break;
        }
        this.tools = tools;
        this.toolDiscoveryRetryAttempt = 0;
        this.clearToolDiscoveryRetry();
        const delta = catalogDelta(
          previous,
          tools.map((tool) => tool.serverToolName),
        );
        runLogger.log(
          `[mcp-client] tools changed server=${this.serverName} count=${tools.length} added=${delta.added.length} removed=${delta.removed.length}${
            delta.added.length > 0
              ? ` addedNames=${formatNames(delta.added)}`
              : ''
          }${
            delta.removed.length > 0
              ? ` removedNames=${formatNames(delta.removed)}`
              : ''
          }`,
        );
        await this.emit({
          type: 'tools',
          tools,
          generation: this.connectGeneration,
        });
      } while (this.pendingToolRefresh);
    } catch (error) {
      runLogger.debug(
        `[mcp-client] tool refresh failed for '${this.serverName}': ${getMcpErrorMessage(error)}`,
      );
    } finally {
      this.refreshingTools = false;
    }
  }

  /**
   * Re-discovers tools after a failed `tools/list` while the connection is
   * still up. A server that recovers on its own sends no list_changed, so this
   * is what brings its tools back to an open session.
   *
   * 日本語
   * 接続が維持されたまま `tools/list` が失敗した後に、ツールを再発見する。自力で回復したサーバーは
   * list_changed を送ってこないので、開いているセッションにツールを戻すのはこの処理である。
   * 【補足】TOOL_DISCOVERY_RETRY_DELAYS_MS の要素数（5 回）を使い切ったらそれ以上は予約しない。
   * 予約時の世代番号を覚えておき、発火時に再接続などで世代が変わっていたら何もしない。
   */
  private scheduleToolDiscoveryRetry(): void {
    if (this.toolDiscoveryRetryTimer || !this.isConnected()) return;
    const delay = TOOL_DISCOVERY_RETRY_DELAYS_MS[this.toolDiscoveryRetryAttempt];
    if (delay === undefined) return;
    const generation = this.connectGeneration;
    runLogger.log(
      `[mcp-client] tool discovery retry scheduled server=${this.serverName} attempt=${this.toolDiscoveryRetryAttempt + 1}/${TOOL_DISCOVERY_RETRY_DELAYS_MS.length} delayMs=${delay}`,
    );
    const timer = setTimeout(() => {
      this.toolDiscoveryRetryTimer = undefined;
      if (generation !== this.connectGeneration || !this.isConnected()) return;
      this.toolDiscoveryRetryAttempt += 1;
      runLogger.log(
        `[mcp-client] tool discovery retry started server=${this.serverName} attempt=${this.toolDiscoveryRetryAttempt}/${TOOL_DISCOVERY_RETRY_DELAYS_MS.length}`,
      );
      void this.refreshTools();
    }, delay);
    timer.unref?.();
    this.toolDiscoveryRetryTimer = timer;
  }

  private clearToolDiscoveryRetry(): void {
    if (!this.toolDiscoveryRetryTimer) return;
    clearTimeout(this.toolDiscoveryRetryTimer);
    this.toolDiscoveryRetryTimer = undefined;
  }

  private async refreshPrompts(): Promise<void> {
    if (this.refreshingPrompts) {
      this.pendingPromptRefresh = true;
      return;
    }
    this.refreshingPrompts = true;
    try {
      do {
        this.pendingPromptRefresh = false;
        if (!this.isConnected()) break;
        const previous = this.promptList.map((prompt) => prompt.name);
        const prompts = await discoverPrompts(
          this.serverName,
          this.client!,
          this.hostContext,
        );
        this.promptList = prompts;
        this.promptDetails.clear();
        const delta = catalogDelta(
          previous,
          prompts.map((prompt) => prompt.name),
        );
        runLogger.log(
          `[mcp-client] prompts changed server=${this.serverName} count=${prompts.length} added=${delta.added.length} removed=${delta.removed.length}`,
        );
        await this.emit({
          type: 'prompts',
          prompts,
          generation: this.connectGeneration,
        });
      } while (this.pendingPromptRefresh);
    } catch (error) {
      runLogger.debug(
        `[mcp-client] prompt refresh failed for '${this.serverName}': ${getMcpErrorMessage(error)}`,
      );
    } finally {
      this.refreshingPrompts = false;
    }
  }

  private async refreshResources(): Promise<void> {
    if (this.refreshingResources) {
      this.pendingResourceRefresh = true;
      return;
    }
    this.refreshingResources = true;
    try {
      do {
        this.pendingResourceRefresh = false;
        if (!this.isConnected()) break;
        const previous = this.resourceList.map((resource) => resource.uri);
        const resources = await discoverResources(
          this.serverName,
          this.client!,
          this.hostContext,
        );
        this.resourceList = resources;
        this.resourceDetails.clear();
        const delta = catalogDelta(
          previous,
          resources.map((resource) => resource.uri),
        );
        runLogger.log(
          `[mcp-client] resources changed server=${this.serverName} count=${resources.length} added=${delta.added.length} removed=${delta.removed.length}`,
        );
        await this.emit({
          type: 'resources',
          resources,
          generation: this.connectGeneration,
        });
      } while (this.pendingResourceRefresh);
    } catch (error) {
      runLogger.debug(
        `[mcp-client] resource refresh failed for '${this.serverName}': ${getMcpErrorMessage(error)}`,
      );
    } finally {
      this.refreshingResources = false;
    }
  }

  // 【補足】状態を変更し、ログ出力・OAuth 要否の記録・リスナー通知を行う。
  // - 同じ状態・理由・世代の通知が連続する場合は重複として無視する。
  // - CONNECTED になったら「OAuth が必要」の記録（oauthState.ts のグローバルな Map）を消し、
  //   AUTH_REQUIRED になったら記録する。この記録は UI の認証案内や次回接続時の判定に使われる。
  // - onStatusChanged()（サブクラス用フック）を同期的に呼んでから、emit() でキュー経由で通知する。
  private setStatus(status: MCPServerStatus, reason?: string): void {
    const generation = this.connectGeneration;
    if (
      this.status === status &&
      this.lastStatusEvent?.status === status &&
      this.lastStatusEvent.reason === reason &&
      this.lastStatusEvent.generation === generation
    ) {
      return;
    }
    this.lastStatusEvent = { status, reason, generation };
    const previousStatus = this.status;
    const now = Date.now();
    const previousDurationMs = now - this.statusChangedAt;
    this.status = status;
    this.statusChangedAt = now;
    if (status === MCPServerStatus.CONNECTED) {
      mcpServerRequiresOAuth.delete(this.serverName);
      mcpClientRequiresOAuth.delete(this.oauthStateKey);
    } else if (status === MCPServerStatus.AUTH_REQUIRED) {
      mcpServerRequiresOAuth.set(this.serverName, true);
      mcpClientRequiresOAuth.set(this.oauthStateKey, true);
    }
    runLogger.log(
      `[mcp-client] state server=${this.serverName} ${previousStatus}->${status}${
        reason ? ` reason=${reason}` : ''
      } previousStateDurationMs=${previousDurationMs}`,
    );
    this.onStatusChanged(previousStatus, status, reason);
    void this.emit({
      type: 'status',
      status,
      generation,
      ...(reason ? { reason } : {}),
    });
  }

  /** Synchronous host extension, after deduplication and before queued listeners. （ホストが拡張するための同期フック。重複除去の後、キューされたリスナーより前に呼ばれる） */
  // 【補足】既定では何もしない。サブクラスで override して使う（Java のテンプレートメソッドパターン）。
  // 引数名の先頭の `_` は「未使用でよい」ことを lint に伝える慣習。
  protected onStatusChanged(
    _previousStatus: MCPServerStatus,
    _status: MCPServerStatus,
    _reason?: string,
  ): void {}

  // 【補足】イベントを順番に配送するための Promise チェーン。
  // 前のイベントの配送が終わってから次を配送する（.then でつなぐ）。前の配送が失敗しても
  // .catch(() => undefined) でチェーンが途切れないようにしている。Java で言えば単一スレッドの
  // Executor にタスクを積むのに近い。
  private emit(event: McpClientEvent): Promise<void> {
    const queued = this.emitQueue
      .catch(() => undefined)
      .then(() => this.dispatch(event));
    this.emitQueue = queued;
    return queued;
  }

  // 【補足】リスナーを呼ぶ。リスナー側の例外はデバッグログに留め、クライアントの動作には影響させない。
  private async dispatch(event: McpClientEvent): Promise<void> {
    try {
      await this.listener(event);
    } catch (error) {
      runLogger.debug(
        `[mcp-client] listener failed for '${this.serverName}': ${getMcpErrorMessage(error)}`,
      );
    }
  }
}
