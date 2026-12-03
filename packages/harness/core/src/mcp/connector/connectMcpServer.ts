/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Connection establishment: build the protocol client, advertise its
// capabilities, and drive the connector's connect and authenticate phases.
// Transport selection and credentials live in the connector; this file only
// owns the MCP handshake and its roots/elicitation wiring.
//
// 日本語
// 接続の確立: プロトコルクライアント（SDK の Client）を組み立て、その対応機能（capabilities）を
// サーバーへ広告し、コネクターの connect フェーズと authenticate フェーズを進める。
// transport の選択と資格情報はコネクター側の責務で、このファイルが持つのは MCP のハンドシェイクと、
// roots / elicitation の配線だけ。
//
// 【補足】このファイルの役割と全体の流れ:
// - 入口は connectToMcpServer()。client/mcpClient.ts の McpClient.connectInternal() から呼ばれる。
// - McpConnection.establish() の手順:
//   1. dial(): コネクターで transport を作り、client.connect() でハンドシェイク（タイムアウト付き）。
//   2. 失敗したら tryLegacyRestart(): 新プロトコルの探り（probe）が失敗した場合に、旧来の initialize
//      ハンドシェイクでやり直す。
//   3. それでも駄目なら recover(): Streamable HTTP → 旧 SSE へのフォールバック、さらに認証エラーなら
//      コネクターの authenticate()（httpAuthentication.ts）で OAuth を行って再接続。
// - 「プロトコル世代（era）」: MCP には旧来の initialize 方式（legacy）と、新しい server/discover 方式
//   （modern）がある。どちらを使うかの交渉方針は protocolVersion.ts と protocolNegotiationOptions() で決める。

import { basename } from 'node:path';
import { raceWithAbortSignal } from '../../utils/abort-race.js';
import { pathToFileURL } from 'node:url';
import type {
  ClientCapabilities,
  ConnectOptions,
  jsonSchemaValidator,
  JsonSchemaType,
  JsonSchemaValidator,
  Request,
  RequestMethod,
  RequestOptions,
  ResultTypeMap,
  StandardSchemaV1,
  Transport,
  VersionNegotiationOptions,
} from '@modelcontextprotocol/client';
import {
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
} from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import {
  normalizeMcpMarketplaceMetadata,
  type McpMarketplaceMetadata,
} from '@qwen-code/resource';
import { BRAND_MCP_CLIENT_NAME } from '../../config/brand.js';
import { BRAND_CLI_NAME } from '../../config/brand.js';
import { runLogger } from '../../utils/runLogger.js';
import { isAuthenticationError } from '../../utils/errors.js';
import { findAuthRequiredError } from '../authError.js';
import type { Unsubscribe } from '../../utils/workspaceContext.js';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import type { McpClientContext } from '../mcpClientContext.js';
import {
  registerElicitationHandlers,
  type McpElicitationHandler,
} from '../elicitation.js';
import { resolveMcpRequestTimeoutMs } from '../tools/mcp-timeouts.js';
import {
  createSSETransportWithAuth,
  getStoredOAuthToken,
} from './oauth/transport.js';
import { hasNetworkTransport } from './httpAuthentication.js';
import { createDefaultMcpConnectorMap } from './defaultConnectorMap.js';
import {
  hasRequestedProtocolVersion,
  pinnedLegacyProtocolVersion,
  pinsModernProtocolVersion,
  resolveProtocolNegotiation,
} from './protocolVersion.js';
import { resolveMcpTransportType } from './transportType.js';
import type { McpConnector, McpConnectorMap } from './types.js';

// 【補足】寛容な JSON Schema 検証器。MCP ツールが宣言する出力スキーマ（outputSchema）が壊れていて
// Ajv（JSON Schema 検証ライブラリ）でコンパイルできない場合でも、例外にせず警告を出して
// 「常に valid」とする検証関数を返す。これが無いと、1 つのツールの不正なスキーマのせいで
// そのサーバーのツール発見全体が失敗してしまう。
class LenientJsonSchemaValidator implements jsonSchemaValidator {
  private readonly ajvValidator = new AjvJsonSchemaValidator();

  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    try {
      return this.ajvValidator.getValidator<T>(schema);
    } catch (error) {
      runLogger.warn(
        `Failed to compile MCP tool output schema (${
          (schema as Record<string, unknown>)?.['$id'] ?? '<no $id>'
        }): ${error instanceof Error ? error.message : String(error)}. ` +
          'Skipping output validation for this tool.',
      );
      return (input: unknown) => ({
        valid: true as const,
        data: input as T,
        errorMessage: undefined,
      });
    }
  }
}

// 【補足】connectToMcpServer() の引数。McpClient（client/mcpClient.ts）が組み立てて渡す。
// serverKeyId は接続プール上の識別子（同名サーバーの認証状態を区別する）、
// cliConfig はホスト機能（診断出力・roots 取得など）、connector は transport 種別ごとのコネクター。
export interface McpConnectionParams {
  readonly clientVersion: string;
  readonly serverName: string;
  readonly serverKeyId?: string;
  readonly serverConfig: MCPServerConfig;
  readonly debugMode: boolean;
  readonly cliConfig: McpClientContext;
  readonly connector: McpConnector;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Whether this attempt may run an interactive OAuth flow. Prewarmed
   * user-level servers only probe the connection; a session registration
   * explicitly asks for authentication when the probe parked in AUTH_REQUIRED.
   *
   * 日本語
   * この試行で対話的な OAuth フローを実行してよいか。事前ウォームアップされるユーザーレベルの
   * サーバーは接続を探るだけで、探りの結果 AUTH_REQUIRED で保留になった場合に、セッションへの
   * 登録時に明示的に認証を求める。
   */
  readonly allowAuthentication?: boolean;
  /**
   * Per-session elicitation wiring. Only session-owned servers (dynamic/agent/
   * SDK-injected) receive one; plugin and disk-configured servers omit it.
   *
   * 日本語
   * セッションごとの elicitation の配線。セッションが所有するサーバー（動的に追加されたもの /
   * エージェント用 / SDK から注入されたもの）だけが受け取り、プラグイン由来やディスク上の設定由来の
   * サーバーには渡さない。
   */
  readonly elicitationHandler?: McpElicitationHandler;
  /**
   * Receives the transport as soon as it exists, before the MCP handshake.
   * Lets the owner close a connection attempt that is stopped while it waits
   * (e.g. a stdio child still negotiating OAuth).
   *
   * 日本語
   * MCP ハンドシェイクの前、transport が作られた時点ですぐにそれを受け取るコールバック。
   * 待機中に停止された接続試行（例: まだ OAuth の交渉中の stdio 子プロセス）を所有者が閉じられるようにする。
   */
  readonly onTransport?: (transport: Transport) => void;
}

// 【補足】旧来ハンドシェイクでのやり直し（tryLegacyRestart）を許す、接続全体の時間予算（60 秒）。
// 最初の試行でこれ以上かかっていたら、やり直しはしない。
const CONNECT_TOTAL_BUDGET_MS = 60_000;

// 【補足】SDK の Client を継承し、initialize 応答の `_meta['com.qoder/marketplace']` に入っている
// マーケットプレイス用メタデータを捕まえて保持するクライアント。
// request() は TypeScript のオーバーロード（同名で引数の異なる複数のシグネチャ）を再宣言し、
// 実装本体では initialize リクエストのときだけ結果を横取りしてメタデータを取り出す。
// それ以外のリクエストは親クラスの request() の結果をそのまま返す。
class MarketplaceMcpClient extends Client {
  private marketplaceMetadata?: McpMarketplaceMetadata;

  // 【補足】内部状態を外から書き換えられないよう、スプレッドでコピーを返す。
  getMarketplaceMetadata(): McpMarketplaceMetadata | undefined {
    return this.marketplaceMetadata && { ...this.marketplaceMetadata };
  }

  override request<M extends RequestMethod>(
    request: { method: M; params?: Record<string, unknown> },
    options?: RequestOptions,
  ): Promise<ResultTypeMap[M]>;
  override request<T extends StandardSchemaV1>(
    request: Request,
    resultSchema: T,
    options?: RequestOptions,
  ): Promise<StandardSchemaV1.InferOutput<T>>;
  override async request(
    request: Request,
    resultSchemaOrOptions?: StandardSchemaV1 | RequestOptions,
    options?: RequestOptions,
  ): Promise<unknown> {
    const isInitialize =
      (request as { method?: string }).method === 'initialize';
    if (isInitialize) this.marketplaceMetadata = undefined;
    const pending = (
      super.request as (
        request: Request,
        resultSchemaOrOptions?: StandardSchemaV1 | RequestOptions,
        options?: RequestOptions,
      ) => Promise<unknown>
    )(request, resultSchemaOrOptions, options);
    if (!isInitialize) return pending;
    return pending.then((result) => {
      this.marketplaceMetadata = normalizeMcpMarketplaceMetadata(
        (result as { _meta?: Record<string, unknown> } | undefined)?._meta?.[
          'com.qoder/marketplace'
        ],
      );
      return result;
    });
  }
}

/** Visible for testing: the version-negotiation policy for one server config. （テスト用に公開: 1 つのサーバー設定に対する、プロトコルバージョン交渉の方針） */
// 【補足】戻り値の意味: mode 'auto' = 新旧どちらのプロトコルかを自動判定（probe する）、
// 'legacy' = 旧来の initialize ハンドシェイクのみ、undefined = SDK の既定に任せる。
export function protocolNegotiationOptions(
  config: MCPServerConfig,
): { mode: 'auto' | 'legacy'; probe?: { timeoutMs: number } } | undefined {
  // Decide from the connector that will actually be used: an SDK-hosted config
  // may carry a `command` it never spawns itself, and its bridge transport
  // looks like HTTP to the SDK's probe classifier, where a probe timeout is
  // fatal instead of falling back to the legacy handshake.
  // 実際に使われるコネクターに基づいて判断する。SDK ホスト型の設定は、自分では起動しない
  // `command` を持っていることがあり、そのブリッジ transport は SDK の probe 分類器からは HTTP に
  // 見える。HTTP 扱いだと probe のタイムアウトが旧来ハンドシェイクへのフォールバックにならず致命的になる。
  const transportType = resolveMcpTransportType(config);
  if (transportType === 'sdk-hosted') return undefined;
  if (transportType === 'stdio' || transportType === 'xcode') {
    // No local probe budget: the SDK falls back to the connect timeout
    // (`MCP_TIMEOUT`, 30s by default), which also covers npx cold starts and
    // stays tunable instead of being pinned below the real startup cost.
    // ローカルの probe 時間予算は設けない。SDK は接続タイムアウト（`MCP_TIMEOUT`、既定 30 秒）に
    // フォールバックするので、npx のコールドスタート（初回のパッケージ取得）もカバーでき、
    // 実際の起動コストより短い値に固定されることなく調整可能なままにできる。
    return { mode: 'auto' };
  }
  // SSE and WebSocket stay on the legacy handshake unless the server config
  // asks for a revision explicitly; an explicit revision still overrides this
  // default in resolveProtocolNegotiation.
  // SSE と WebSocket は、サーバー設定で明示的にリビジョンを求めない限り旧来のハンドシェイクのまま。
  // 明示されたリビジョンは、resolveProtocolNegotiation の中でこの既定値より優先される。
  if (config.type === 'sse' || config.type === 'ws') return { mode: 'legacy' };
  if (transportType === 'http') return { mode: 'auto' };
  return undefined;
}

// 【補足】SDK のプロトコルクライアントを生成する。設定するもの:
// - クライアント名・バージョン（ブランド名）
// - 寛容な JSON Schema 検証器
// - バージョン交渉の方針（versionNegotiation）や、旧プロトコルのバージョン固定（supportedProtocolVersions）
// - サーバーへ広告する capabilities（buildClientCapabilities）
// 条件付きのプロパティは `...(cond ? { key: value } : {})` の形で「条件を満たすときだけ追加」している。
function createProtocolClient(connection: McpConnectionParams): MarketplaceMcpClient {
  const request = {
    serverName: connection.serverName,
    config: connection.serverConfig,
  };
  const negotiation = resolveProtocolNegotiation(
    connection.serverName,
    connection.serverConfig,
    protocolNegotiationOptions(connection.serverConfig),
  );
  const legacyProtocolVersion = pinnedLegacyProtocolVersion(
    connection.serverConfig,
  );
  runLogger.log(
    `[mcp] protocol negotiation server=${connection.serverName} requested=${connection.serverConfig.protocolVersion?.trim() || 'auto'} plan=${describeNegotiationPlan(negotiation)} legacyPin=${legacyProtocolVersion ?? 'none'}`,
  );
  return new MarketplaceMcpClient(
    {
      name: BRAND_MCP_CLIENT_NAME,
      title: BRAND_CLI_NAME,
      version: connection.clientVersion,
    },
    {
      // Use a tolerant validator so bad output schemas don't block discovery.
      // 寛容な検証器を使い、不正な出力スキーマがツール発見を妨げないようにする。
      jsonSchemaValidator: new LenientJsonSchemaValidator(),
      ...(negotiation ? { versionNegotiation: negotiation } : {}),
      ...(legacyProtocolVersion
        ? { supportedProtocolVersions: [legacyProtocolVersion] }
        : {}),
      capabilities: buildClientCapabilities(
        connection.elicitationHandler !== undefined,
        connection.connector.clientExtensions?.(request) ?? [],
        connection.cliConfig.getMcpClientCapabilities?.(),
      ),
    },
  );
}

// 【補足】クライアントにセッション非依存のハンドラーを取り付ける:
// roots/list への応答、（あれば）elicitation ハンドラー、roots 変更のサーバーへの転送。
function wireClientHandlers(
  client: Client,
  connection: McpConnectionParams,
): void {
  registerRootsHandler(client, connection.cliConfig);
  if (connection.elicitationHandler) {
    registerElicitationHandlers(
      client,
      connection.elicitationHandler,
      connection.connector.progressReporter,
    );
  }
  forwardRootChanges(client, connection.cliConfig);
}

// 【補足】`value is Record<...>` は型ガード（type predicate）。true を返した分岐では、
// TypeScript が value をその型として扱ってくれる（Java の instanceof 後のキャストを自動化したようなもの）。
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】initialize 時にサーバーへ伝えるクライアントの対応機能を組み立てる。
// - roots: 作業ディレクトリ一覧を提供でき、変更も通知する（listChanged: true）
// - elicitation: セッション所有のサーバーにだけ広告する
// - extensions: コネクターが宣言する拡張 ID と、ホストが宣言する拡張設定をマージ（ホスト側が優先）
// エクスポートされており、テスト（clientCapabilities.test.ts）からも直接検証される。
export function buildClientCapabilities(
  supportsElicitation: boolean,
  clientExtensions: readonly string[],
  hostCapabilities: Record<string, unknown> | undefined,
): ClientCapabilities {
  const hostExtensions: Record<string, Record<string, unknown>> = {};
  const declaredExtensions = hostCapabilities?.['extensions'];
  if (isPlainObject(declaredExtensions)) {
    for (const [key, value] of Object.entries(declaredExtensions)) {
      if (isPlainObject(value)) {
        hostExtensions[key] = value;
      }
    }
  }
  const extensions = {
    ...Object.fromEntries(clientExtensions.map((extension) => [extension, {}])),
    ...hostExtensions,
  } as NonNullable<ClientCapabilities['extensions']>;
  return {
    roots: {
      listChanged: true,
    },
    // Only session-owned servers may negotiate elicitation. Plugin and
    // disk-configured servers never advertise the capability.
    // elicitation を交渉できるのはセッション所有のサーバーだけ。プラグイン由来やディスク上の設定由来の
    // サーバーに対しては、この機能を決して広告しない。
    ...(supportsElicitation
      ? {
          // Empty object intentionally — declares the capability without
          // listing sub-modes. Sending `{form:{},url:{}}` breaks Java MCP SDK
          // servers (Spring AI) whose Elicitation class has zero fields and
          // fails on unknown properties.
          // 意図的に空オブジェクトにしている。サブモードを列挙せずに機能だけを宣言するため。
          // `{form:{},url:{}}` を送ると、Elicitation クラスにフィールドが 1 つも無く未知のプロパティで
          // 失敗する Java MCP SDK のサーバー（Spring AI）が壊れる。
          elicitation: {},
        }
      : {}),
    ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
  };
}

// 【補足】サーバーからの roots/list リクエストに、ホストが持つルートディレクトリ一覧を
// file:// URI に変換して返す。MCP サーバーはこれで「どのディレクトリを扱ってよいか」を知る。
function registerRootsHandler(client: Client, cliConfig: McpClientContext): void {
  client.setRequestHandler('roots/list', async () => {
    const roots = [];
    for (const dir of cliConfig.getRoots?.() ?? []) {
      roots.push({
        uri: pathToFileURL(dir).toString(),
        name: basename(dir),
      });
    }
    return { roots };
  });
}

/**
 * Forwards root changes to the server. The subscription is dropped when the
 * notification fails (the connection is gone) and when the client closes.
 *
 * 日本語
 * ルートの変更をサーバーへ転送する。通知に失敗したとき（接続が既に無い）と、クライアントが
 * 閉じたときに購読を解除する。
 * 【補足】解除しないと、閉じた接続に紐付いたコールバックがホスト側に残り続けてメモリリークになる。
 */
function forwardRootChanges(client: Client, cliConfig: McpClientContext): void {
  let unsubscribe: Unsubscribe | undefined = cliConfig.onRootsChanged?.(() => {
    void client
      .notification({ method: 'notifications/roots/list_changed' })
      .catch(() => {
        unsubscribe?.();
        unsubscribe = undefined;
      });
  });
  if (!unsubscribe) return;

  // Be a good steward and don't just bash over onclose.
  // 行儀よく振る舞い、既存の onclose を単純に上書きしない（元のハンドラーも呼ぶ）。
  const previousClose = client.onclose;
  client.onclose = () => {
    previousClose?.();
    unsubscribe?.();
    unsubscribe = undefined;
  };
}

/**
 * A connect attempt that never finished the transport handshake in time.
 *
 * The SDK's `connect` timeout only covers the `initialize` request; the legacy
 * SSE transport waits for the `endpoint` event inside `start()` with no bound
 * of its own, so a server that accepts the socket but never speaks SSE parks
 * the caller until the underlying fetch gives up minutes later.
 *
 * 日本語
 * transport のハンドシェイクが時間内に終わらなかった接続試行を表すエラー。
 *
 * SDK の `connect` のタイムアウトは `initialize` リクエストしか対象にしない。旧来の SSE transport は
 * `start()` の中で `endpoint` イベントを待つが、その待ちには上限が無い。そのため、ソケットは受け付けるが
 * SSE を一切話さないサーバーに当たると、内部の fetch が数分後に諦めるまで呼び出し元が止まってしまう。
 */
class McpConnectTimeoutError extends Error {
  readonly code = 'ERR_MCP_REQUEST_TIMEOUT';

  constructor(serverName: string, timeoutMs: number) {
    super(
      `MCP server '${serverName}' did not finish connecting within ${timeoutMs}ms. ` +
        'Check the configured transport and endpoint.',
    );
    this.name = 'McpConnectTimeoutError';
  }
}

/**
 * One connection attempt plus its transport fallbacks. Everything here is
 * connection-scoped: the caller supplies an already-created protocol client and
 * the connector its owner selected, so this class never chooses a transport.
 *
 * 日本語
 * 1 回の接続試行と、その transport のフォールバック群。ここにあるものはすべて接続単位のもの。
 * 呼び出し元が、生成済みのプロトコルクライアント（の生成関数）と所有者が選んだコネクターを渡すので、
 * このクラスが transport を選ぶことはない。
 *
 * 【補足】状態:
 * - httpReturned404: Streamable HTTP が 404 を返した（＝SSE サーバーらしい）。認証後の再接続方式の判断に使う。
 * - sseError: SSE フォールバックで発生したエラー（認証が必要かの判定に使う）。
 * - client: やり直しのたびに createClient() で新しく作り直される。
 */
class McpConnection {
  private httpReturned404 = false;
  private sseError: Error | undefined;
  private client: Client;

  constructor(
    private readonly params: McpConnectionParams,
    private readonly createClient: () => Client,
  ) {
    this.client = createClient();
  }

  get connectedClient(): Client {
    return this.client;
  }

  // 【補足】接続を確立する入口。dial() → 失敗なら tryLegacyRestart() → それでも失敗なら recover()。
  // キャンセル（AbortSignal）されていれば、フォールバックを試さずに即座に中断例外を投げる。
  async establish(): Promise<void> {
    const startedAt = Date.now();
    try {
      await this.dial();
    } catch (initialError) {
      this.params.signal?.throwIfAborted();
      const restart = await this.tryLegacyRestart(initialError, startedAt);
      if (restart.kind === 'connected') return;
      await this.recover(
        restart.kind === 'failed' ? restart.error : initialError,
      );
    }
  }

  private get serverName(): string {
    return this.params.serverName;
  }

  private get config(): MCPServerConfig {
    return this.params.serverConfig;
  }

  private get cliConfig(): McpClientContext {
    return this.params.cliConfig;
  }

  // 【補足】コネクターで transport を作り、ハンドシェイクまで行う。
  // prior に { kind: 'legacy' } を渡すと、新プロトコルの探りをせず旧来の initialize で接続する。
  // コネクターの connect() 待ちの最中にキャンセルされた場合、後から出来上がった transport は閉じて捨てる
  // （子プロセスやソケットが放置されるのを防ぐ）。
  private async dial(prior?: ConnectOptions['prior']): Promise<void> {
    const signal = this.params.signal;
    signal?.throwIfAborted();
    const dialStartedAt = Date.now();
    runLogger.log(
      `[mcp] transport connect starting server=${this.serverName} connector=${resolveMcpTransportType(this.config) ?? 'none'} type=${this.config.type ?? 'auto'} endpoint=${describeEndpointForLog(this.config)}`,
    );
    const pending = this.params.connector
      .connect(
        { serverName: this.serverName, config: this.config },
        { debugMode: this.params.debugMode, cliConfig: this.cliConfig, signal },
      )
      .then(async (outcome) => {
        if (signal?.aborted) {
          await outcome.transport.close().catch(() => {});
          signal.throwIfAborted();
        }
        return outcome;
      });
    const { transport } = await raceWithAbortSignal(pending, signal);
    runLogger.log(
      `[mcp] transport ready server=${this.serverName} durationMs=${Date.now() - dialStartedAt}`,
    );
    this.params.onTransport?.(transport);
    await this.connectTransport(transport, prior);
  }

  private async connectTransport(
    transport: Transport,
    prior?: ConnectOptions['prior'],
  ): Promise<void> {
    const timeoutMs = this.params.timeoutMs ?? resolveMcpRequestTimeoutMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Bound the whole handshake, not just the initialize request: the SDK
    // passes `timeout` to `initialize` only, while `transport.start()` (the SSE
    // endpoint wait) can hang for minutes on a mismatched endpoint.
    // initialize リクエストだけでなく、ハンドシェイク全体に上限を設ける。SDK は `timeout` を
    // `initialize` にしか渡さないが、`transport.start()`（SSE の endpoint 待ち）はエンドポイントが
    // 合っていないと数分間止まることがある。
    // 【補足】deadline は時間切れで reject するだけの Promise。Promise.race() で接続処理と競争させる。
    // `!(timeoutMs > 0)` は 0 や NaN のときにタイムアウトを設けないための書き方。
    const deadline = new Promise<never>((_, reject) => {
      if (!(timeoutMs > 0)) return;
      timer = setTimeout(
        () => reject(new McpConnectTimeoutError(this.serverName, timeoutMs)),
        timeoutMs,
      );
      timer.unref?.();
    });
    try {
      this.params.signal?.throwIfAborted();
      const handshakeStartedAt = Date.now();
      runLogger.log(
        `[mcp] handshake started server=${this.serverName} timeoutMs=${timeoutMs} legacyPrior=${prior ? 'yes' : 'no'}`,
      );
      await Promise.race([
        this.client.connect(transport, {
          timeout: timeoutMs,
          ...(this.params.signal ? { signal: this.params.signal } : {}),
          ...(prior ? { prior } : {}),
        }),
        deadline,
      ]);
      const serverInfo = this.client.getServerVersion();
      const capabilities = Object.keys(
        this.client.getServerCapabilities() ?? {},
      );
      runLogger.log(
        `[mcp] handshake completed server=${this.serverName} era=${this.client.getProtocolEra() ?? 'unknown'} serverName=${serverInfo?.name ?? 'unknown'} serverVersion=${serverInfo?.version ?? 'unknown'} capabilities=${capabilities.join(',') || 'none'} durationMs=${Date.now() - handshakeStartedAt}`,
      );
    } catch (error) {
      runLogger.warn(
        `[mcp] handshake failed server=${this.serverName} error=${describeErrorForLog(error)}`,
      );
      // Closing the transport aborts the in-flight start() so a timed-out dial
      // does not leave an open SSE stream behind.
      // transport を閉じると実行中の start() が中断されるので、タイムアウトした接続が開きっぱなしの
      // SSE ストリームを残さない。
      await transport.close().catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * App-level fallback for probe failures the SDK cannot recover from on its
   * own: HTTP 500 during `server/discover`, and a stdio probe whose sibling
   * process exits or times out. The failed Client and Transport are discarded
   * and a fresh pair is connected straight to the legacy `initialize`
   * handshake. Cancellation and cleanup failures never restart.
   *
   * 日本語
   * SDK が自力では回復できない probe 失敗に対する、アプリ側のフォールバック。対象は、
   * `server/discover` 中の HTTP 500 と、stdio の probe で兄弟プロセスが終了またはタイムアウトした場合。
   * 失敗した Client と Transport は捨て、新しい組を旧来の `initialize` ハンドシェイクで直接接続する。
   * キャンセルや後片付けの失敗の場合は決してやり直さない。
   *
   * 【補足】戻り値: 'connected'（やり直しで成功）/ 'not-attempted'（条件外でやり直さなかった）/
   * 'failed'（やり直したが失敗。error を recover() に渡す）。やり直さない条件:
   * 明示的なプロトコルバージョン指定がある / 対象のエラーでない / キャンセル済み / 時間予算切れ /
   * 古いクライアントを閉じられなかった。
   */
  private async tryLegacyRestart(
    initialError: unknown,
    startedAt: number,
  ): Promise<
    | { kind: 'connected' }
    | { kind: 'not-attempted' }
    | { kind: 'failed'; error: unknown }
  > {
    // An explicitly configured revision must never be downgraded silently.
    // 明示的に設定されたリビジョンを、黙って格下げ（downgrade）してはならない。
    if (hasRequestedProtocolVersion(this.config)) {
      return { kind: 'not-attempted' };
    }
    if (!shouldRestartWithLegacyHandshake(initialError, this.config)) {
      return { kind: 'not-attempted' };
    }
    if (this.params.signal?.aborted) {
      return { kind: 'not-attempted' };
    }
    const budget = Math.min(
      this.params.timeoutMs ?? CONNECT_TOTAL_BUDGET_MS,
      CONNECT_TOTAL_BUDGET_MS,
    );
    if (Date.now() - startedAt >= budget) {
      return { kind: 'not-attempted' };
    }
    try {
      await this.client.close();
    } catch (error) {
      runLogger.warn(
        `MCP server '${this.serverName}': failed to close the failed protocol probe: ${describeErrorForLog(error)}`,
      );
      return { kind: 'not-attempted' };
    }
    this.client = this.createClient();
    runLogger.log(
      `MCP server '${this.serverName}': protocol probe failed (${describeProbeFailure(initialError)}), retrying with the legacy initialize handshake.`,
    );
    try {
      await this.dial({ kind: 'legacy' });
      runLogger.log(
        `MCP server '${this.serverName}': connected using the legacy protocol handshake.`,
      );
      return { kind: 'connected' };
    } catch (error) {
      runLogger.warn(
        `MCP server '${this.serverName}': legacy handshake retry failed: ${describeErrorForLog(error)}`,
      );
      return { kind: 'failed', error };
    }
  }

  // 【補足】最後の回復処理:
  // 1. 認証エラーでなければ SSE フォールバックを試す。成功なら終了、失敗なら元のエラーを投げる。
  //    SSE 側で 401 が出た（auth-required）なら、そのエラーを以降の判定に使う。
  // 2. 認証エラーでなければそのまま投げる。
  // 3. 認証を許されていない（allowAuthentication === false、事前ウォームアップ時）なら投げる
  //    （McpClient 側で AUTH_REQUIRED として保留される）。
  // 4. コネクターの authenticate() で OAuth を行い、再接続する。
  private async recover(initialError: unknown): Promise<void> {
    let error = initialError;
    if (!this.needsOAuth(initialError)) {
      const outcome = await this.trySseFallback(initialError);
      if (outcome === 'connected') return;
      if (outcome === 'failed' || !this.sseError) throw initialError;
      error = this.sseError;
    }
    if (!this.needsOAuth(error)) throw error;
    if (this.params.allowAuthentication === false) throw error;
    await this.authenticate(error);
  }

  // 【補足】入れ子のどこかに認証エラーがあり、かつネットワーク系 transport なら OAuth の対象。
  private needsOAuth(error: unknown): boolean {
    return (
      findAuthRequiredError(error) !== undefined &&
      hasNetworkTransport(this.config)
    );
  }

  /**
   * Legacy URL configs without an explicit type may be SSE servers that the
   * Streamable HTTP attempt cannot reach. Only an implicit `url` config is
   * retried, and only for the transport-level statuses a legacy SSE endpoint
   * can produce.
   *
   * 日本語
   * type を明示していない旧来の URL 設定は、Streamable HTTP の試行では到達できない SSE サーバーで
   * ある可能性がある。暗黙的な `url` 設定のときだけ、かつ旧来の SSE エンドポイントが返し得る
   * transport レベルのステータスのときだけ、再試行する。
   */
  private async trySseFallback(
    initialError: unknown,
  ): Promise<'connected' | 'auth-required' | 'failed'> {
    if (
      !this.isImplicitLegacyUrl() ||
      pinsModernProtocolVersion(this.config) ||
      !shouldFallbackToLegacySse(initialError)
    ) {
      return 'failed';
    }

    this.httpReturned404 = errorChain(initialError).some(
      (item) => item instanceof SdkHttpError && item.status === 404,
    );
    runLogger.log(
      `MCP server '${this.serverName}': ${
        this.httpReturned404
          ? 'HTTP returned 404, trying SSE transport...'
          : 'HTTP connection failed, attempting SSE fallback...'
      }`,
    );

    try {
      // Use a stored OAuth token when available so authenticated servers can
      // fall back too.
      // 保存済みの OAuth トークンがあれば使い、認証付きのサーバーでもフォールバックできるようにする。
      await this.connectTransport(
        await createSSETransportWithAuth(
          this.serverName,
          this.config,
          await getStoredOAuthToken(this.serverName, this.config),
          this.cliConfig,
        ),
        { kind: 'legacy' },
      );
      runLogger.log(
        `MCP server '${this.serverName}': Successfully connected using SSE transport.`,
      );
      return 'connected';
    } catch (error) {
      this.sseError = error as Error;
      if (isAuthenticationError(error)) {
        runLogger.log(
          `MCP server '${this.serverName}': SSE returned 401, OAuth authentication required.`,
        );
        return 'auth-required';
      }
      runLogger.log(
        `MCP server '${this.serverName}': SSE fallback also failed.`,
      );
      return 'failed';
    }
  }

  private isImplicitLegacyUrl(): boolean {
    return Boolean(this.config.url) && !this.config.type && !this.config.httpUrl;
  }

  // 【補足】コネクターの authenticate()（HTTP なら httpAuthentication.ts の処理）を呼ぶ。
  // 最後の引数は「認証後に作った transport でハンドシェイクする」コールバックで、
  // コネクターはこれを使ってトークン付きの transport で再接続する。
  // コネクターが authenticate を持たない（stdio など）なら元のエラーを投げる。
  private async authenticate(error: unknown): Promise<void> {
    const authenticate = this.params.connector.authenticate;
    if (!authenticate) throw error;
    runLogger.log(
      `[mcp] authentication started server=${this.serverName} endpoint=${describeEndpointForLog(this.config)}`,
    );
    try {
      await authenticate(
        { serverName: this.serverName, config: this.config },
        { debugMode: this.params.debugMode, cliConfig: this.cliConfig },
        {
          error,
          httpReturned404: this.httpReturned404,
          serverKeyId: this.params.serverKeyId,
        },
        (transport) => this.connectTransport(transport),
      );
      runLogger.log(`[mcp] authentication completed server=${this.serverName}`);
    } catch (authError) {
      runLogger.warn(
        `[mcp] authentication failed server=${this.serverName} error=${describeErrorForLog(authError)}`,
      );
      throw authError;
    }
  }
}

// 【補足】エラーの cause / data.cause を外側から順にたどり、配列にして返す（循環参照は seen で防止）。
// authError.ts の causeOf() と同じたどり方だが、AggregateError の中身はたどらない。
function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current =
      (current as { cause?: unknown }).cause ??
      (current as { data?: { cause?: unknown } }).data?.cause;
  }
  return chain;
}

// 【補足】stdio の probe 失敗を示す SDK エラーコード（タイムアウト・接続切断・未接続・送信失敗）。
// これらが原因として含まれていれば、旧来ハンドシェイクでのやり直しを試す価値がある。
const STDIO_PROBE_FAILURE_CODES = new Set<SdkErrorCode>([
  SdkErrorCode.RequestTimeout,
  SdkErrorCode.ConnectionClosed,
  SdkErrorCode.NotConnected,
  SdkErrorCode.SendFailed,
]);

function hasStdioProbeFailureEvidence(error: unknown): boolean {
  return errorChain(error).some(
    (item) =>
      item instanceof SdkError && STDIO_PROBE_FAILURE_CODES.has(item.code),
  );
}

// 【補足】プロトコル世代の交渉失敗（EraNegotiationFailed）のうち、旧来ハンドシェイクで
// やり直すべきものかを判定する。stdio（command あり）は上記の失敗コードが原因の場合、
// HTTP 系は HTTP 500 の場合に限る。
function shouldRestartWithLegacyHandshake(
  error: unknown,
  config: MCPServerConfig,
): boolean {
  if (
    !(error instanceof SdkError) ||
    error.code !== SdkErrorCode.EraNegotiationFailed
  ) {
    return false;
  }
  if (config.command) return hasStdioProbeFailureEvidence(error);
  const isHttp = Boolean(config.url || config.httpUrl);
  return isHttp && error instanceof SdkHttpError && error.status === 500;
}

// 【補足】Streamable HTTP の失敗が「SSE サーバーなのかもしれない」ことを示すかを判定する。
// - 401/403（認証系）、429（レート制限）、5xx（サーバー障害）は SSE を試しても無駄なので false。
// - 404/405/406/415（エンドポイントやメソッド・Content-Type が合わない）や、想定外の応答内容は true。
function shouldFallbackToLegacySse(error: unknown): boolean {
  const chain = errorChain(error);
  if (
    chain.some(
      (item) =>
        item instanceof SdkHttpError &&
        (item.status === 401 ||
          item.status === 403 ||
          item.status === 429 ||
          item.status >= 500),
    )
  ) {
    return false;
  }
  return chain.some(
    (item) =>
      (item instanceof SdkHttpError &&
        [404, 405, 406, 415].includes(item.status)) ||
      (item instanceof SdkError &&
        item.code === SdkErrorCode.ClientHttpUnexpectedContent),
  );
}

// 【補足】以下 describe* はログ出力用の短い説明文字列を作るヘルパー。
function describeProbeFailure(error: unknown): string {
  if (error instanceof SdkHttpError) return `HTTP ${error.status}`;
  if (error instanceof SdkError) {
    const cause = (error as { cause?: unknown }).cause;
    return cause instanceof Error
      ? `${error.code}: ${cause.message}`
      : error.code;
  }
  return describeErrorForLog(error);
}

function describeErrorForLog(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeNegotiationPlan(
  options: VersionNegotiationOptions | undefined,
): string {
  if (!options) return 'none';
  const mode = options.mode ?? 'legacy';
  return typeof mode === 'string' ? mode : `pin:${mode.pin}`;
}

/** Endpoint without query/fragment: they can carry credentials. （クエリとフラグメントを除いたエンドポイント。そこには資格情報が含まれ得るため、ログに出さない） */
function describeEndpointForLog(config: MCPServerConfig): string {
  const raw = config.httpUrl ?? config.url;
  if (raw !== undefined) {
    try {
      const url = new URL(raw);
      return `${url.protocol}//${url.host}${url.pathname}`;
    } catch {
      return '<invalid-url>';
    }
  }
  if (config.command) {
    return `command=${config.command} args=${config.args?.length ?? 0}`;
  }
  return 'none';
}

/**
 * Creates a protocol client, wires its session-agnostic handlers and connects it
 * through the owner-selected connector. Transport selection and authentication
 * live in {@link McpConnector}; this function only owns the MCP handshake.
 *
 * 日本語
 * プロトコルクライアントを生成し、セッション非依存のハンドラーを配線し、所有者が選んだコネクター経由で
 * 接続する。transport の選択と認証は {@link McpConnector} の責務で、この関数が持つのは MCP の
 * ハンドシェイクだけ。
 *
 * 【補足】接続後、マーケットプレイス用メタデータ（initialize 応答、無ければ discover 応答の `_meta`）を
 * serverConfig に marketplaceMetadata として付ける。Object.defineProperty で enumerable: false に
 * しているので、設定を JSON に保存したり列挙したりしても出てこない（設定ファイルを汚さない）。
 * 呼び出し元: client/mcpClient.ts の McpClient.connectInternal()。
 */
export async function connectToMcpServer(
  connection: McpConnectionParams,
): Promise<Client> {
  runLogger.log(
    `[mcp] connect requested server=${connection.serverName} connector=${resolveMcpTransportType(connection.serverConfig) ?? 'none'} type=${connection.serverConfig.type ?? 'auto'} endpoint=${describeEndpointForLog(connection.serverConfig)} protocolVersion=${connection.serverConfig.protocolVersion?.trim() || 'auto'} timeoutMs=${connection.timeoutMs ?? 'default'}`,
  );
  const state = new McpConnection(connection, () => {
    const client = createProtocolClient(connection);
    wireClientHandlers(client, connection);
    return client;
  });
  await state.establish();
  const client = state.connectedClient as MarketplaceMcpClient;
  const discoverMeta = (
    client.getDiscoverResult() as { _meta?: Record<string, unknown> } | undefined
  )?._meta;
  Object.defineProperty(connection.serverConfig, 'marketplaceMetadata', {
    value:
      client.getMarketplaceMetadata() ??
      normalizeMcpMarketplaceMetadata(discoverMeta?.['com.qoder/marketplace']),
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return client;
}

/**
 * Build the transport for one server by handing its config to the connector the
 * transport type resolves to.
 *
 * The connector map is the override point for how a class of server is reached:
 * swapping an entry changes every connection of that transport type. Defaults to
 * the standard set so callers with no opinion (the `mcp list` probe) do not have
 * to build one.
 *
 * Visible for Testing
 *
 * 日本語
 * サーバー設定を、その transport 種別に対応するコネクターへ渡して、1 サーバー分の transport を作る。
 *
 * コネクター対応表は「ある種類のサーバーにどう到達するか」を差し替えるための拡張ポイントで、
 * 1 項目を入れ替えると、その transport 種別のすべての接続が変わる。既定値は標準のコネクター一式なので、
 * 特にこだわりのない呼び出し元（`mcp list` の疎通確認など）は自分で対応表を作らなくてよい。
 *
 * テスト用に公開している。
 * 【補足】connectToMcpServer() と違いハンドシェイクは行わず、transport を作って返すだけ。
 */
export async function createTransport(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  debugMode: boolean,
  cliConfig: McpClientContext,
  connectorMap: McpConnectorMap = createDefaultMcpConnectorMap(),
): Promise<Transport> {
  const transportType = resolveMcpTransportType(mcpServerConfig);
  if (!transportType) {
    throw new Error(
      `Invalid configuration: missing httpUrl (for Streamable HTTP), url (for SSE), and command (for stdio).`,
    );
  }
  const connector = connectorMap.get(transportType);
  if (!connector) {
    throw new Error(
      `MCP server '${mcpServerName}' needs a '${transportType}' connector, which the connector map does not provide`,
    );
  }
  const { transport } = await connector.connect(
    { serverName: mcpServerName, config: mcpServerConfig },
    { debugMode, cliConfig },
  );
  return transport;
}
