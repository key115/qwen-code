/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Process-global MCP connection pool.
//
// One McpManager per process owns every MCP connection and shares them across
// the sessions in that process. A connection is keyed by McpServerKey (source +
// name), so a user-scope server is one connection used by all sessions while two
// projects' `.mcp.json` servers with the same name stay separate. Sessions do not
// own connections: they register the servers they want, and the manager connects
// on demand, refcounts, and tears a connection down only when its last session
// goes away (user-level servers prewarmed at startup stay for the process life).
//
// This class holds no session state and writes to no registry — it only manages
// connections and their catalogs, and reports changes to listeners (each session's
// SessionMcpManager subscribes and reacts for the keys it registered).
//
// 日本語
// プロセス全体で共有する MCP 接続プール。
//
// 1 プロセスに 1 つの McpManager がすべての MCP 接続を所有し、そのプロセス内のセッション間で共有する。
// 接続のキーは McpServerKey（出どころ＋名前）なので、ユーザースコープのサーバーは全セッションが使う
// 1 本の接続になり、一方で 2 つのプロジェクトの `.mcp.json` にある同名のサーバーは別々のままになる。
// セッションは接続を所有しない: 使いたいサーバーを登録するだけで、マネージャーが必要に応じて接続し、
// 参照カウント（refcount）を管理し、最後のセッションがいなくなったときだけ接続を閉じる
// （起動時に事前接続したユーザーレベルのサーバーはプロセス終了まで残る）。
//
// このクラスはセッションの状態を持たず、どのレジストリにも書き込まない — 接続とそのカタログ
// （ツール・プロンプト・リソースの一覧）を管理し、変化をリスナーに通知するだけである
// （各セッションの SessionMcpManager が購読し、自分が登録したキーについて反応する）。
//
// 【補足】このファイルの役割と関係:
// - 生成: config/config.ts（CLI 本体）と harness/cli の src/mcp/framework.ts（デーモン等）が new McpManager(...)
// - セッション側: sessionMcpManager/sessionMcpManager.ts の SessionMcpManager が registerMcpServers() で
//   必要なサーバーを登録し、ツール一覧を受け取ってツールレジストリに反映する
// - 接続処理: client/mcpClient.ts の McpClient（1 サーバー＝1 クライアント）と connector/*（接続方式ごと）
// 典型的な流れ:
// 1. init() でユーザースコープのサーバーをバックグラウンドで事前接続（prewarm）
// 2. セッション開始時に registerMcpServers() → 未接続なら接続・ツール探索、接続済みなら再利用
// 3. ツール呼び出しは McpClient 経由で行い、状態変化は listeners に通知
// 4. セッション終了で unregisterSession() → 参照カウントが 0 になった接続を閉じる

import { isDeepStrictEqual } from 'node:util';
import stableStringify from 'json-stable-stringify';
import type { ResourceService } from '@qwen-code/resource';
import type {
  GetPromptResult,
  ReadResourceResult,
  Resource,
} from '@modelcontextprotocol/client';
import type { MCPServerConfig } from './mcpServerConfig.js';
import { withoutMcpRuntimeMetadata } from './mcpServerConfig.js';
import type { EnvironmentSanitizationConfig } from '../services/environmentSanitization.js';
import type { DiscoveredMCPTool } from './tools/mcp-tool.js';
import { mcpModelContext } from './tools/mcp-model-context.js';
import {
  inferMcpTransportType,
  MCPServerStatus,
  type McpClientTransportType,
} from './client/mcpClient.js';
import { McpProgressTracker } from './client/progress.js';
import type { DiscoveredMCPPrompt } from './tools/mcp-prompt.js';
import { McpClientContext } from './mcpClientContext.js';
import type { McpElicitationHandler } from './elicitation.js';
import { runLogger } from '../utils/runLogger.js';
import { markStartupMilestone } from '../utils/startupTrace.js';
import { McpClient } from './client/mcpClient.js';
import type {
  McpClientCallMetadataProvider,
  McpClientEvent,
  McpClientInit,
} from './client/types.js';
import { SdkHostedMcpConnector } from './connector/sdkHostedConnector.js';
import { withConnectorOverrides } from './connector/connectorOverrides.js';
import { resolveMcpTransportType } from './connector/transportType.js';
import type { McpConnector, McpConnectorMap } from './connector/types.js';
import type { SendMcpMessageCallback } from './connector/transport/sdk-control.js';
import { getMcpErrorMessage } from './errors.js';
import { McpSettingsGate, type McpServerGate } from './gate.js';
import { SessionMcpManager } from './sessionMcpManager/index.js';
import type {
  McpSessionContext,
  McpSessionManagerCreateOptions,
} from './sessionMcpManager/types.js';
import { mcpServerKeyId, type McpServerKey } from './server-key.js';

/** One server a session (or the startup prewarm) asks the pool to hold. （セッション（または起動時の事前接続）がプールに保持を依頼するサーバー 1 件分の登録情報） */
export interface McpServerRegistration {
  readonly key: McpServerKey;
  readonly config: MCPServerConfig;
  /**
   * Directory of this server's config source; it becomes the connection's MCP
   * `roots`. User-scope servers root at the user config dir, project-scope at the
   * project cwd, and so on — the roots follow where the config actually lives.
   *
   * 日本語
   * このサーバーの設定の出どころとなるディレクトリ。接続の MCP `roots` になる。ユーザースコープのサーバーは
   * ユーザー設定ディレクトリ、プロジェクトスコープはプロジェクトの cwd というように、roots は設定が
   * 実際に置かれている場所に従う。
   */
  readonly rootsDir: string;
  /** Control-protocol bridge for `sdk-hosted` servers; ignored by other transports. （`sdk-hosted` サーバー用の制御プロトコルの橋渡し。他のトランスポートでは無視） */
  readonly sdkBridge?: SendMcpMessageCallback;
  /** Session-owned servers only; drives elicitation capability and handling. （セッション所有のサーバー専用。Elicitation 機能の宣言と処理を決める） */
  readonly elicitationHandler?: McpElicitationHandler;
}

// 【補足】init() の引数。signal が中断されるとプロセス停止中とみなし、新しい接続を張らなくなる。
export interface McpManagerInitOptions {
  /** User-scope servers warmed at process startup. （プロセス起動時に事前接続するユーザースコープのサーバー） */
  readonly userServers?: readonly McpServerRegistration[];
  readonly signal?: AbortSignal;
}

/** Reacts to a pooled connection's status or catalog change. （プール内の接続の状態やカタログ（ツール等の一覧）の変化に反応するリスナー） */
export type McpManagerListener = (
  serverKey: McpServerKey,
  event: McpClientEvent,
) => void | Promise<void>;

// 【補足】プール内の 1 接続分のエントリ。clients Map（キーは mcpServerKeyId() の文字列）の値になる。
interface PoolEntry {
  readonly client: McpClient;
  readonly key: McpServerKey;
  /** Kept so a reconnect (restart / post-auth) can rebuild the same connection. （再接続（再起動・認証後）で同じ接続を作り直せるよう保持する） */
  readonly registration: McpServerRegistration;
  /** Prewarmed user-level servers stay for the process life; others refcount. （事前接続したユーザーレベルのサーバーはプロセス終了まで残す。それ以外は参照カウントで管理） */
  userLevel: boolean;
  refCount: number;
}

// 【補足】registerMcpServers() の集計結果: 登録サーバー数、新規接続数、既存接続の再利用数。
export interface McpRegistrationStats {
  readonly serverCount: number;
  readonly newConnectionCount: number;
  readonly reusedConnectionCount: number;
}

type McpConnectionOutcome = 'connected' | 'auth_required' | 'failed';

// 【補足】ユーザースコープのサーバー 1 件を読み込んだ結果（起動時のマイルストーン記録やログに使う）。
export interface McpUserServerLoadResult {
  readonly name: string;
  readonly transport: McpClientTransportType;
  readonly durationMs: number;
  readonly outcome: McpConnectionOutcome;
  readonly connectionCreated: boolean;
}

function countOutcome(
  results: readonly McpUserServerLoadResult[],
  outcome: McpConnectionOutcome,
): number {
  return results.filter((result) => result.outcome === outcome).length;
}

function registrationsEqual(
  left: McpServerRegistration,
  right: McpServerRegistration,
): boolean {
  // `scope` is runtime-only source metadata: the prewarm reads the raw user
  // config while the session reads the same server after scope tagging. It
  // must not make the manager tear down and reconnect the pooled client.
  // （`scope` は実行時専用の出どころメタデータ: 事前接続は生のユーザー設定を読み、セッションは
  // スコープのタグ付け後の同じサーバーを読む。この差でマネージャーがプール内のクライアントを
  // 閉じて再接続してしまってはならない）
  // 【補足】「同じ登録か」の判定。true なら既存接続を再利用し、false なら設定が変わったとみなして接続し直す。
  // isDeepStrictEqual は Node.js 標準の深い比較（Java の equals をフィールド全体に再帰適用するイメージ）。
  // sdkBridge・elicitationHandler は関数なので参照（同一インスタンスか）で比較する。
  const { scope: _leftScope, ...leftConfig } = withoutMcpRuntimeMetadata(
    left.config,
  );
  const { scope: _rightScope, ...rightConfig } = withoutMcpRuntimeMetadata(
    right.config,
  );
  return (
    left.rootsDir === right.rootsDir &&
    left.sdkBridge === right.sdkBridge &&
    left.elicitationHandler === right.elicitationHandler &&
    isDeepStrictEqual(leftConfig, rightConfig)
  );
}

// 【補足】主なフィールド:
// - clients: 接続プール本体（キー ID → PoolEntry）
// - sessionRegistry: セッション ID → そのセッションが登録したキー ID の集合（参照カウントの元）
// - userRegistrations / userAttempts: 事前接続するユーザーサーバーの登録と、進行中の接続試行（中断用の AbortController 付き）
// - sessionManagers: セッション ID → SessionMcpManager
// - listeners / listenerQueues: 変化通知の購読者と、リスナーごとの直列実行キュー（Promise チェーン）
// - initializationLocks: キーごとの初期化中 Promise（同じキーの同時初期化を 1 回にまとめる）
export class McpManager {
  private readonly clients = new Map<string, PoolEntry>();
  private readonly clientVersion: string;
  private readonly debugMode: boolean;
  private readonly sanitizationConfig: EnvironmentSanitizationConfig;
  private readonly sessionRegistry = new Map<string, Set<string>>();
  private userRegistrations: readonly McpServerRegistration[] = [];
  private readonly userAttempts = new Map<
    string,
    { controller: AbortController; registration: McpServerRegistration }
  >();
  private readonly sessionManagers = new Map<string, SessionMcpManager>();
  private readonly listeners = new Set<McpManagerListener>();
  /** Order is preserved per listener; one slow listener no longer blocks others. （リスナーごとに通知順を保つ。遅いリスナーが他のリスナーを止めることはない） */
  private readonly listenerQueues = new WeakMap<
    McpManagerListener,
    Promise<void>
  >();
  private disposed = false;
  /**
   * Set as soon as shutdown starts, including the prewarm signal abort that
   * happens before dispose(). Queued session registrations must not dial a new
   * transport after this point.
   *
   * 日本語
   * 停止処理が始まった時点で立てるフラグ。dispose() より前に起きる事前接続の signal の中断も含む。
   * この時点以降、待ち行列にあるセッション登録が新しいトランスポートを接続してはならない。
   */
  private stopping = false;
  /** Process-level `_meta` contributor applied to every pooled connection. （プール内の全接続に適用される、プロセス単位の `_meta` 提供者） */
  private callMetadataProvider: McpClientCallMetadataProvider | undefined;
  /** Per-session request `_meta`, resolved from the active tool-call context. （セッションごとのリクエスト `_meta`。実行中のツール呼び出しの文脈から解決する） */
  private readonly sessionRequestMeta = new Map<
    string,
    Record<string, unknown>
  >();
  /** Host-declared MCP client capabilities applied to pooled connections. （ホストが宣言する MCP クライアント機能。プール内の接続に適用する） */
  private mcpClientCapabilities: Record<string, unknown> | undefined;
  private initPromise: Promise<void> | undefined;
  private prewarmPromise: Promise<void> | undefined;
  /**
   * One in-flight initialization per server key. Sessions share a pooled
   * connection, so two sessions registering the same key must await one
   * connect + discovery pass instead of racing the same McpClient.
   *
   * 日本語
   * サーバーキーごとに、進行中の初期化を 1 つだけにする。セッションはプール内の接続を共有するので、
   * 同じキーを登録する 2 つのセッションは、同じ McpClient に対して競合するのではなく、
   * 1 回の接続＋探索（discovery）処理を一緒に待つ必要がある。
   */
  private readonly initializationLocks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly resourceService: ResourceService,
    private readonly connectorMap: McpConnectorMap,
    clientVersion: string,
    debugMode: boolean,
    sanitizationConfig: EnvironmentSanitizationConfig,
  ) {
    this.clientVersion = clientVersion;
    this.debugMode = debugMode;
    this.sanitizationConfig = sanitizationConfig;
  }

  /**
   * Process startup: install product wiring and start the user-level prewarm
   * in the background. A session that registers a server awaits its per-key
   * initialization, so a slow server only delays the session using it. Settings
   * hot reload is intentionally not wired yet; user-scope changes apply on
   *
   * 日本語
   * プロセス起動時の処理: 製品固有の配線を組み込み、ユーザーレベルの事前接続をバックグラウンドで開始する。
   * サーバーを登録するセッションはそのキーの初期化だけを待つので、遅いサーバーはそれを使うセッションだけを遅らせる。
   * 設定のホットリロードは意図的にまだ組み込んでいない。ユーザースコープの変更は再起動時に反映される。
   *
   * 【補足】何度呼んでも初期化は 1 回だけ（initPromise をキャッシュして同じ Promise を返す）。
   * 事前接続そのものの完了は待たない（startUserPrewarm は Promise を保持するだけ）。
   * restart.
   */
  init(options: McpManagerInitOptions = {}): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initImpl(options);
      void this.initPromise.then(
        () => markStartupMilestone('mcp_manager_ready'),
        () => {},
      );
    }
    return this.initPromise;
  }

  /** Override to install product auth wiring before the pool starts. （プール開始前に製品固有の認証配線を組み込むためにサブクラスでオーバーライドする） */
  protected async initImpl(options: McpManagerInitOptions): Promise<void> {
    this.startUserPrewarm(options.userServers ?? [], options.signal);
  }

  // 【補足】ユーザースコープのサーバーを事前接続する。signal が中断されたら stopping フラグを立てる
  // （`{ once: true }` でリスナーは 1 回呼ばれたら自動解除）。完了時は接続結果の内訳を
  // 起動マイルストーン（startupTrace）に記録する。
  private startUserPrewarm(
    servers: readonly McpServerRegistration[],
    signal?: AbortSignal,
  ): void {
    if (this.prewarmPromise) return;
    if (signal) {
      const markStopping = () => {
        this.stopping = true;
      };
      if (signal.aborted) markStopping();
      else signal.addEventListener('abort', markStopping, { once: true });
    }
    const startedAt = Date.now();
    const userServerCount = servers.length;
    runLogger.log(`[mcp-manager] init started userServers=${userServerCount}`);
    this.prewarmPromise = this.reloadUserMcpServers(servers, signal).then(
      (results) => {
        runLogger.log(
          `[mcp-manager] init completed userServers=${userServerCount} durationMs=${Date.now() - startedAt}`,
        );
        markStartupMilestone('mcp_user_servers_settled', undefined, {
          servers: results.length,
          connected: countOutcome(results, 'connected'),
          auth_required: countOutcome(results, 'auth_required'),
          failed: countOutcome(results, 'failed'),
        });
      },
      (error: unknown) => {
        runLogger.warn(
          `[mcp-manager] init failed userServers=${userServerCount} durationMs=${Date.now() - startedAt}`,
          error,
        );
        throw error;
      },
    );
    // 【補足】誰も await しない Promise が reject されると「未処理の reject（unhandled rejection）」として
    // Node.js が警告・終了しうるため、空の catch を付けておく（whenPrewarmed() で待つ側には reject が伝わる）。
    void this.prewarmPromise.catch(() => {});
  }

  /** Product-owned static configuration rules, also used before project approval. （製品側が持つ静的な設定検証ルール。プロジェクト承認前にも使われる。既定実装は何もしない） */
  validateServerConfig(_config: MCPServerConfig): void {}

  /**
   * Creates the session view over this pool. The product subclass replaces the
   * gate (and may replace the connector map) without touching the session code.
   *
   * 日本語
   * このプールに対するセッション側のビュー（SessionMcpManager）を作る。製品側のサブクラスは、セッションの
   * コードに手を入れずにゲートを差し替えられる（コネクター Map を差し替えることもある）。
   */
  createSessionMcpManager(
    context: McpSessionContext,
    options: McpSessionManagerCreateOptions = {},
  ): SessionMcpManager {
    const manager = new SessionMcpManager(
      context,
      this,
      this.createMcpServerGate(),
      options,
    );
    this.sessionManagers.set(context.getSessionId(), manager);
    return manager;
  }

  /** The session view over this pool, by session id. （セッション ID から、このプールに対するセッション側のビュー（SessionMcpManager）を取得する） */
  getSession(sessionId: string): SessionMcpManager | undefined {
    return this.sessionManagers.get(sessionId);
  }

  /** Detaches a session view; only when it is the one still registered. （セッションのビューを切り離す。登録されているのがまさにそのインスタンスの場合だけ） */
  detachSession(sessionId: string, manager: SessionMcpManager): void {
    if (this.sessionManagers.get(sessionId) === manager) {
      this.sessionManagers.delete(sessionId);
    }
  }

  /** Management owns a separate lifecycle for the same product gate. （管理操作用に、同じ製品ゲートを別のライフサイクルで生成する） */
  createManagementGate(): McpServerGate {
    return this.createMcpServerGate();
  }

  protected createMcpServerGate(): McpServerGate {
    return new McpSettingsGate();
  }

  /** Resolves when {@link init} has installed its wiring. Never starts init implicitly. （init の配線が完了したら解決する。init を暗黙に開始することはない） */
  ready(): Promise<void> {
    return this.initPromise ?? Promise.resolve();
  }

  /** Resolves when the background user-level prewarm settled. （バックグラウンドのユーザーレベル事前接続が決着したら解決する） */
  whenPrewarmed(): Promise<void> {
    return this.prewarmPromise ?? Promise.resolve();
  }

  /** The process-global resource service this manager was initialized after. （このマネージャーより先に初期化された、プロセス全体のリソースサービス） */
  getResourceService(): ResourceService {
    return this.resourceService;
  }

  // 【補足】リスナーを登録し、登録解除用の関数を返す（呼ぶと解除される。React の useEffect のクリーンアップと同じ形）。
  addListener(listener: McpManagerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Sets the process-level `_meta` contributor applied to every tool call. （全ツール呼び出しに適用する、プロセス単位の `_meta` 提供者を設定する。既存の接続にも即反映） */
  setCallMetadataProvider(
    provider: McpClientCallMetadataProvider | undefined,
  ): void {
    this.callMetadataProvider = provider;
    for (const entry of this.clients.values()) {
      entry.client.setCallMetadataProvider(provider);
    }
  }

  getClient(key: McpServerKey): McpClient | undefined {
    return this.clients.get(mcpServerKeyId(key))?.client;
  }

  getStatus(key: McpServerKey): MCPServerStatus {
    return (
      this.clients.get(mcpServerKeyId(key))?.client.getStatus() ??
      MCPServerStatus.DISCONNECTED
    );
  }

  /** Every pooled connection, for status views. （状態表示用に、プール内の全接続を返す） */
  getClients(): readonly McpClient[] {
    return [...this.clients.values()].map((entry) => entry.client);
  }

  /**
   * Force a fresh connection for a pooled server (explicit restart, or a retry
   * after the user completed an authorization flow). No-op for an unknown key.
   *
   * 日本語
   * プール内のサーバーに新しい接続を強制的に張り直す（明示的な再起動や、ユーザーが認可フローを
   * 完了した後の再試行）。プールにないキーなら何もしない。
   * 【補足】同じキーの初期化と排他にするため runInitializationExclusive の中で、切断 → 再接続を行う。
   * 切断を待つ間にエントリが入れ替わっていたら（別処理が先に作り直した等）何もしない。
   */
  async reconnect(
    key: McpServerKey,
    allowAuthentication = true,
  ): Promise<void> {
    const id = mcpServerKeyId(key);
    const startedAt = Date.now();
    runLogger.log(`[mcp-manager] reconnect started name=${key.name}`);
    await this.runInitializationExclusive(id, async () => {
      const entry = this.clients.get(id);
      if (!entry) {
        runLogger.log(
          `[mcp-manager] reconnect skipped name=${key.name} reason=not-pooled`,
        );
        return;
      }
      const signal = entry.userLevel
        ? this.userAttempts.get(id)?.controller.signal
        : undefined;
      await entry.client.disconnect().catch(() => {});
      if (this.clients.get(id) !== entry) return;
      await this.ensureConnectedLocked(
        entry.registration,
        entry.userLevel,
        signal,
        allowAuthentication,
      );
    });
    runLogger.log(
      `[mcp-manager] reconnect completed name=${key.name} status=${this.getStatus(key)} durationMs=${Date.now() - startedAt}`,
    );
  }

  /**
   * Select the first stdio declaration in each config source. Sessions use
   * this on their complete eligible set before incremental reload filtering.
   * Different sources, working directories and injected owners stay separate.
   *
   * 日本語
   * 各設定の出どころの中で、最初の stdio 宣言だけを選ぶ（重複した stdio サーバーを除外する）。
   * セッションは、差分リロードの絞り込みより前に、対象となる完全な集合に対してこれを使う。
   * 出どころ・作業ディレクトリ・注入元が異なるものは別扱いのまま残す。
   *
   * 【補足】同じコマンド・引数・環境変数・作業ディレクトリのサーバーが別名で 2 回書かれていると、
   * 同じ子プロセスを 2 つ起動してツールが重複してしまう。それを防ぐため「署名（signature）」が同じものは
   * 最初の 1 件だけ残す。対象はファイル（file:）とフラグ（flag:）由来の stdio サーバーのみ。
   * `<T extends McpServerRegistration>` はジェネリクスで、渡した配列の要素型をそのまま戻り値に保つ。
   */
  filterDuplicateStdioMcpServers<T extends McpServerRegistration>(
    servers: readonly T[],
  ): T[] {
    const winners = new Map<string, string>();
    return servers.filter((server) => {
      const { key, config, rootsDir } = server;
      if (
        !(key.source.startsWith('file:') || key.source.startsWith('flag:')) ||
        resolveMcpTransportType(config) !== 'stdio'
      ) {
        return true;
      }
      // Preserve argument boundaries and ignore env key order. Absent and
      // empty env both inherit the same environment.
      // （引数の区切りを保ち（配列のまま比較）、env のキー順は無視する。env が無い場合と空の場合は
      // どちらも同じ環境を継承するので同一扱い）
      // 末尾の `!` は stableStringify の戻り値が undefined でないことを示す非 null アサーション。
      const signature = stableStringify([
        key.source,
        rootsDir,
        config.cwd ?? null,
        config.command,
        config.args ?? [],
        config.env ?? {},
      ])!;
      const winner = winners.get(signature);
      if (winner !== undefined && winner !== key.name) {
        runLogger.debug(
          `[MCP] Skipping "${key.name}" — duplicate of "${winner}" (same transport signature)`,
        );
        return false;
      }
      winners.set(signature, key.name);
      return true;
    });
  }

  /** The user-level servers this pool was last given. （このプールに最後に渡されたユーザーレベルのサーバー一覧） */
  getUserRegistrations(): readonly McpServerRegistration[] {
    return this.userRegistrations;
  }

  /** How this pool classifies a server's authorization; product subclasses override. （サーバーの認可方式の分類。URL 系なら 'oauth'。製品側のサブクラスがオーバーライドする） */
  authMethodOf(config: MCPServerConfig): 'none' | 'oauth' | 'brokered' {
    return config.url !== undefined || config.httpUrl !== undefined
      ? 'oauth'
      : 'none';
  }

  /**
   * Startup prewarm: eagerly connect the user-level servers. They stay pooled for
   * the whole process and are shared by every session. A server that needs
   * authorization parks in AUTH_REQUIRED rather than failing, so it can be
   * connected later once the user authenticates.
   *
   * 日本語
   * 起動時の事前接続: ユーザーレベルのサーバーに積極的に接続する。これらはプロセスが動いている間ずっと
   * プールに残り、すべてのセッションで共有される。認可が必要なサーバーは失敗扱いにせず AUTH_REQUIRED 状態で
   * 待機させ、ユーザーが認証した後で接続できるようにする。
   *
   * 【補足】処理の流れ:
   * 1. 重複 stdio を除外し、今回有効なキー集合 activeIds を作る
   * 2. 進行中の接続試行のうち、登録内容が変わった/無くなったものは中断（abort）する
   * 3. connectOnly で許可されたサーバーについて並行に ensureConnected() し、結果（connected / auth_required /
   *    failed）を集める。個々の失敗は診断を出すだけで全体は止めない
   * 4. 今回のリストから消えたユーザーレベル接続は、ユーザーレベル扱いを外し、どのセッションも使っていなければ閉じる
   * 5. waitFor の指定があればそのサーバーだけを待ち、残りはバックグラウンドで続行
   */
  async reloadUserMcpServers(
    servers: readonly McpServerRegistration[],
    signal?: AbortSignal,
    /** Only these pool ids are awaited; the rest connect in the background. （これらのプール ID だけを待ち、残りはバックグラウンドで接続する） */
    waitFor?: ReadonlySet<string>,
    /** Ownership is complete; only these keys may start/restart a connection. （所有権は確定済み。接続の開始・再開を許すのはこれらのキーだけ） */
    connectOnly?: ReadonlySet<string>,
  ): Promise<readonly McpUserServerLoadResult[]> {
    this.userRegistrations = servers;
    const startedAt = Date.now();
    const names = servers.map((server) => server.key.name);
    runLogger.log(
      `[mcp-manager] user MCP config loading count=${servers.length}${
        names.length > 0 ? ` names=${names.join(',')}` : ''
      }${waitFor === undefined ? '' : ` waitFor=${waitFor.size}`}`,
    );
    const uniqueServers = this.filterDuplicateStdioMcpServers(servers);
    const activeIds = new Set(
      uniqueServers.map((server) => mcpServerKeyId(server.key)),
    );
    for (const [id, attempt] of this.userAttempts) {
      const next = uniqueServers.find(
        (server) => mcpServerKeyId(server.key) === id,
      );
      if (next && registrationsEqual(next, attempt.registration)) continue;
      attempt.controller.abort();
      this.userAttempts.delete(id);
    }
    const connecting = uniqueServers.filter(
      (server) =>
        connectOnly === undefined ||
        connectOnly.has(mcpServerKeyId(server.key)),
    );
    const work = connecting.map(
      async (server): Promise<McpUserServerLoadResult> => {
        const serverStartedAt = Date.now();
        const existing = this.clients.get(mcpServerKeyId(server.key));
        let outcome: McpConnectionOutcome = 'failed';
        try {
          const id = mcpServerKeyId(server.key);
          let attempt = this.userAttempts.get(id);
          if (!attempt) {
            attempt = {
              controller: new AbortController(),
              registration: server,
            };
            this.userAttempts.set(id, attempt);
          }
          // 【補足】AbortSignal.any() は複数の signal のどれかが中断されたら中断される signal を作る
          // （プロセス停止の signal と、このサーバー個別の試行の signal を合成）。
          const connectionSignal = signal
            ? AbortSignal.any([signal, attempt.controller.signal])
            : attempt.controller.signal;
          const entry = await this.ensureConnected(
            server,
            true,
            connectionSignal,
          );
          if (entry.client.getStatus() === MCPServerStatus.CONNECTED) {
            outcome = 'connected';
          } else if (
            entry.client.getStatus() === MCPServerStatus.AUTH_REQUIRED
          ) {
            outcome = 'auth_required';
          }
        } catch (error) {
          this.emitDiagnostic(
            'error',
            `Failed to prewarm MCP server '${server.key.name}'`,
            error,
            server.key.name,
          );
        }
        const result: McpUserServerLoadResult = {
          name: server.key.name,
          transport: inferMcpTransportType(server.config),
          durationMs: Date.now() - serverStartedAt,
          outcome,
          connectionCreated: existing === undefined,
        };
        runLogger.log(
          `[mcp-manager] user MCP server initialized name=${result.name} transport=${result.transport} status=${result.outcome} durationMs=${result.durationMs}`,
        );
        return result;
      },
    );
    for (const [id, entry] of this.clients) {
      if (!entry.userLevel || activeIds.has(id)) continue;
      entry.userLevel = false;
      if (entry.refCount > 0) continue;
      this.clients.delete(id);
      const closing = entry.client.disconnect().catch(() => {});
      // Begin closing immediately, but the next connection of this key must
      // wait for it. Other keys and ownership updates remain independent.
      // （すぐに切断を始めるが、同じキーの次の接続はその完了を待つ必要がある。他のキーや所有権の更新は独立のまま）
      void this.runInitializationExclusive(id, () => closing).catch(() => {});
    }
    // 【補足】waitFor に含まれないサーバーの Promise は待たずに放置する（reject 警告を防ぐため空の catch だけ付ける）。
    // `connecting[index]!` の `!` は配列要素が必ず存在することを示す非 null アサーション。
    const outcomes: McpUserServerLoadResult[] = [];
    const awaited: Array<Promise<void>> = [];
    for (const [index, promise] of work.entries()) {
      const id = mcpServerKeyId(connecting[index]!.key);
      if (waitFor !== undefined && !waitFor.has(id)) {
        void promise.catch(() => {});
        continue;
      }
      awaited.push(
        promise.then((result) => {
          outcomes.push(result);
        }),
      );
    }
    await Promise.all(awaited);
    const count = (status: McpConnectionOutcome) =>
      countOutcome(outcomes, status);
    runLogger.log(
      `[mcp-manager] user MCP config loaded count=${outcomes.length} connected=${count('connected')} authRequired=${count('auth_required')} failed=${count('failed')} durationMs=${Date.now() - startedAt}`,
    );
    return outcomes;
  }

  /**
   * A session starts using these servers. Connects any not yet pooled and
   * refcounts them so a connection outlives a single session that shares it.
   *
   * 日本語
   * セッションがこれらのサーバーを使い始める。まだプールにないものは接続し、参照カウントを増やす。
   * これにより、共有している 1 つのセッションが終わっても接続は生き残る。
   *
   * 【補足】主な呼び出し元は sessionMcpManager/sessionMcpManager.ts。同じセッションが同じキーを 2 回登録しても
   * 参照カウントは 1 回しか増えない（owned 集合で管理）。個々のサーバーの失敗は診断を出すだけで、
   * 他のサーバーの登録は続行する。allowAuthentication が false なら認証フローを起動しない。
   */
  async registerMcpServers(
    sessionId: string,
    servers: readonly McpServerRegistration[],
    allowAuthentication = true,
  ): Promise<McpRegistrationStats> {
    const startedAt = Date.now();
    runLogger.log(
      `[mcp-manager] session register started session=${sessionId} servers=${servers.length}`,
    );
    let registered = this.sessionRegistry.get(sessionId);
    if (!registered) {
      registered = new Set<string>();
      this.sessionRegistry.set(sessionId, registered);
    }
    const owned = registered;
    const uniqueServers = this.filterDuplicateStdioMcpServers(servers);
    let newConnectionCount = 0;
    let reusedConnectionCount = 0;
    // Connections are independent; starting them together keeps one slow
    // server from delaying the rest. Per-key initialization is single-flight,
    // so a server another session is already connecting is awaited, not dialed
    // twice.
    // （各接続は互いに独立しているので、まとめて開始し、遅いサーバー 1 つが他を遅らせないようにする。
    // キーごとの初期化は single-flight（同時に 1 つだけ）なので、別のセッションが既に接続中のサーバーは
    // 二重に接続せずにその完了を待つ）
    await Promise.all(
      uniqueServers.map(async (server) => {
        const id = mcpServerKeyId(server.key);
        const serverStartedAt = Date.now();
        const existing = this.clients.get(id);
        const reused = existing?.client.isConnected() === true;
        try {
          const entry = await this.ensureConnected(
            server,
            false,
            undefined,
            allowAuthentication,
          );
          if (!owned.has(id)) {
            entry.refCount += 1;
            owned.add(id);
          }
          if (entry.client.isConnected()) {
            if (reused) reusedConnectionCount += 1;
            else newConnectionCount += 1;
          }
          runLogger.log(
            `[mcp-manager] session server registered session=${sessionId} name=${server.key.name} transport=${inferMcpTransportType(server.config)} status=${entry.client.getStatus()} reused=${reused} durationMs=${Date.now() - serverStartedAt}`,
          );
        } catch (error) {
          this.emitDiagnostic(
            'error',
            `Failed to register MCP server '${server.key.name}'`,
            error,
            server.key.name,
          );
          runLogger.log(
            `[mcp-manager] session server registration failed session=${sessionId} name=${server.key.name} transport=${inferMcpTransportType(server.config)} durationMs=${Date.now() - serverStartedAt}`,
          );
        }
      }),
    );
    runLogger.log(
      `[mcp-manager] session register completed session=${sessionId} servers=${servers.length} newConnections=${newConnectionCount} reusedConnections=${reusedConnectionCount} durationMs=${Date.now() - startedAt}`,
    );
    return {
      serverCount: servers.length,
      newConnectionCount,
      reusedConnectionCount,
    };
  }

  /** A session stops using these servers; disconnects any it was the last to hold. （セッションがこれらのサーバーの利用をやめる。そのセッションが最後の保持者だった接続は切断する） */
  async unregisterMcpServers(
    sessionId: string,
    keys: readonly McpServerKey[],
  ): Promise<void> {
    const startedAt = Date.now();
    runLogger.log(
      `[mcp-manager] session unregister started session=${sessionId} servers=${keys.length}`,
    );
    const registered = this.sessionRegistry.get(sessionId);
    if (!registered) {
      runLogger.log(
        `[mcp-manager] session unregister skipped session=${sessionId} reason=not-registered durationMs=${Date.now() - startedAt}`,
      );
      return;
    }
    for (const key of keys) {
      const id = mcpServerKeyId(key);
      registered.delete(id);
      await this.release(id);
    }
    if (registered.size === 0) this.sessionRegistry.delete(sessionId);
    runLogger.log(
      `[mcp-manager] session unregister completed session=${sessionId} servers=${keys.length} remaining=${registered.size} durationMs=${Date.now() - startedAt}`,
    );
  }

  /** A session ends: release everything it registered. （セッション終了: そのセッションが登録したものをすべて解放する） */
  async unregisterSession(sessionId: string): Promise<void> {
    const startedAt = Date.now();
    const registered = this.sessionRegistry.get(sessionId);
    if (!registered) {
      runLogger.log(
        `[mcp-manager] session unregister-all skipped session=${sessionId} reason=not-registered`,
      );
      return;
    }
    const ids = [...registered];
    runLogger.log(
      `[mcp-manager] session unregister-all started session=${sessionId} servers=${ids.length}`,
    );
    this.sessionRegistry.delete(sessionId);
    for (const id of ids) await this.release(id);
    runLogger.log(
      `[mcp-manager] session unregister-all completed session=${sessionId} servers=${ids.length} durationMs=${Date.now() - startedAt}`,
    );
  }

  // ── session-facing catalog access ────────────────────────────────────────
  // （── セッション向けのカタログ（ツール・プロンプト・リソース一覧）へのアクセス ──）
  // 【補足】いずれもそのセッションが登録した接続だけを対象に、各 McpClient が探索済みの一覧を集めて返す。

  async discoverTools(
    sessionId: string,
  ): Promise<readonly DiscoveredMCPTool[]> {
    const tools: DiscoveredMCPTool[] = [];
    for (const client of this.sessionClients(sessionId)) {
      tools.push(...client.getDiscoveredTools());
    }
    return tools;
  }

  async discoverPrompts(
    sessionId: string,
  ): Promise<readonly DiscoveredMCPPrompt[]> {
    const prompts: DiscoveredMCPPrompt[] = [];
    for (const client of this.sessionClients(sessionId)) {
      prompts.push(...client.getDiscoveredPrompts());
    }
    return prompts;
  }

  async discoverResources(sessionId: string): Promise<readonly Resource[]> {
    const resources: Resource[] = [];
    for (const client of this.sessionClients(sessionId)) {
      resources.push(...client.getDiscoveredResources());
    }
    return resources;
  }

  async getPrompt(
    serverKey: McpServerKey,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<GetPromptResult> {
    return this.requireClient(serverKey).getPrompt(name, args);
  }

  /** Replaces one session's request `_meta` snapshot; undefined clears it. （1 セッション分のリクエスト `_meta` を置き換える。undefined（または空）ならクリア） */
  setSessionRequestMeta(
    sessionId: string,
    meta: Record<string, unknown> | undefined,
  ): void {
    if (meta && Object.keys(meta).length > 0) {
      this.sessionRequestMeta.set(sessionId, meta);
    } else {
      this.sessionRequestMeta.delete(sessionId);
    }
  }

  /**
   * Host client capabilities for the initialize handshake. Set before
   * `init()` so the startup prewarm uses the same capabilities.
   *
   * 日本語
   * initialize ハンドシェイクで使うホストのクライアント機能。起動時の事前接続も同じ機能を使うよう、
   * `init()` より前に設定すること。
   */
  setMcpClientCapabilities(
    capabilities: Record<string, unknown> | undefined,
  ): void {
    this.mcpClientCapabilities = capabilities;
  }

  // 【補足】mcpModelContext は AsyncLocalStorage（非同期処理をまたいで値を受け渡す Node.js の仕組み。
  // Java の ThreadLocal に近い）で、「今どのセッションのツール呼び出しを実行中か」を取り出せる。
  // プールの接続は複数セッションで共有されるため、リクエストごとにそのセッション用の `_meta` を引く必要がある。
  private requestMetaForActiveSession(): Record<string, unknown> | undefined {
    const sessionId = mcpModelContext.getStore()?.sessionId;
    return sessionId ? this.sessionRequestMeta.get(sessionId) : undefined;
  }

  async readResource(
    serverKey: McpServerKey,
    uri: string,
    options?: { signal?: AbortSignal; requestMeta?: Record<string, unknown> },
  ): Promise<ReadResourceResult> {
    return this.requireClient(serverKey).getResource(uri, options);
  }

  // 【補足】プロセス終了時の後始末。停止フラグを立て、進行中の接続試行を中断し、初期化と事前接続の
  // 決着を待ってから、全接続を並行して切断する。以後このマネージャーは使えない。
  async dispose(): Promise<void> {
    const startedAt = Date.now();
    const count = this.clients.size;
    runLogger.log(`[mcp-manager] dispose started clients=${count}`);
    this.stopping = true;
    this.disposed = true;
    for (const attempt of this.userAttempts.values())
      attempt.controller.abort();
    this.userAttempts.clear();
    await this.initPromise?.catch(() => {});
    await this.prewarmPromise?.catch(() => {});
    const entries = [...this.clients.values()];
    this.clients.clear();
    this.sessionRegistry.clear();
    this.listeners.clear();
    await Promise.all(
      entries.map((entry) => entry.client.disconnect().catch(() => {})),
    );
    runLogger.log(
      `[mcp-manager] dispose completed clients=${count} durationMs=${Date.now() - startedAt}`,
    );
  }

  /** In-flight connection and discovery, without starting or retrying it. （進行中の接続＋探索の Promise を返す。開始や再試行はしない） */
  getPendingDiscovery(key: McpServerKey): Promise<unknown> | undefined {
    return this.initializationLocks.get(mcpServerKeyId(key));
  }

  // ── internals ────────────────────────────────────────────────────────────
  // （── 内部処理（internals）: ここから下は非公開のヘルパー ──）

  // 【補足】`function*` / `*メソッド名` はジェネレーター（Generator）。yield で値を 1 つずつ返す遅延イテレーターで、
  // for...of で回せる（Java の Iterator を簡潔に書ける構文）。
  private *sessionClients(sessionId: string): Generator<McpClient> {
    const registered = this.sessionRegistry.get(sessionId);
    if (!registered) return;
    for (const id of registered) {
      const entry = this.clients.get(id);
      if (entry) yield entry.client;
    }
  }

  private requireClient(serverKey: McpServerKey): McpClient {
    const client = this.getClient(serverKey);
    if (!client) {
      throw new Error(
        `MCP server '${serverKey.name}' (${serverKey.source}) is not in the pool`,
      );
    }
    return client;
  }

  // 【補足】参照カウントを 1 減らし、0 になってかつユーザーレベル（プロセス常駐）でなければプールから外して切断する。
  private async release(id: string): Promise<void> {
    const entry = this.clients.get(id);
    if (!entry) return;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount > 0 || entry.userLevel) return;
    this.clients.delete(id);
    try {
      await entry.client.disconnect();
    } catch (error) {
      runLogger.debug(
        `[mcp-manager] disconnect failed for '${entry.key.name}': ${getMcpErrorMessage(error)}`,
      );
    }
  }

  /**
   * Serializes initialization per server key. The first caller dials; later
   * callers wait for that attempt and then observe its result (usually a
   * CONNECTED client), so the same McpClient is never connected or discovered
   * twice concurrently.
   *
   * 日本語
   * サーバーキーごとに初期化を直列化する。最初の呼び出し側が接続し、後から来た呼び出し側はその試行を待ってから
   * 結果（通常は CONNECTED のクライアント）を観測する。これにより同じ McpClient が同時に 2 回接続・探索されることはない。
   *
   * 【補足】Promise チェーンによる「キーごとのミューテックス」。Java の synchronized や ReentrantLock の代わりに、
   * 「前の Promise の完了後に task を実行する Promise」を Map に積んでいく:
   * 1. 前回の Promise（無ければ解決済み Promise）を取り出す
   * 2. 前回の失敗は無視（catch）したうえで、その後に task を実行する run を作り Map に登録
   * 3. run が終わったとき、Map の値がまだ自分なら削除する（後続が積まれていれば残す）
   * JavaScript はシングルスレッドなので、Map の読み書き自体に競合は起きない（await の間に他の処理が割り込むだけ）。
   */
  private runInitializationExclusive<T>(
    id: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.initializationLocks.get(id) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    this.initializationLocks.set(id, run);
    void run
      .finally(() => {
        if (this.initializationLocks.get(id) === run) {
          this.initializationLocks.delete(id);
        }
      })
      .catch(() => {});
    return run;
  }

  // 【補足】McpClient の生成。テストや製品側サブクラスで差し替えられるよう protected メソッドにしている（Factory Method）。
  protected createMcpClient(init: McpClientInit): McpClient {
    return new McpClient(init);
  }

  // 【補足】新しい McpClient を作り、プールのエントリに包む。listener はクライアントからのイベント（状態変化・
  // ツール一覧の変化など）を受け取り、そのクライアントがまだプール上の現役なら fanOut() で全リスナーに配る
  // （置き換え済みの古いクライアントからのイベントは捨てる）。
  private createPoolEntry(
    registration: McpServerRegistration,
    userLevel: boolean,
    refCount = 0,
  ): PoolEntry {
    const client = this.createMcpClient({
      serverKey: registration.key,
      serverName: registration.key.name,
      serverConfig: registration.config,
      clientVersion: this.clientVersion,
      debugMode: this.debugMode,
      hostContext: this.buildHostContext(registration),
      elicitationHandler: registration.elicitationHandler,
      callMetadataProvider: this.callMetadataProvider,
      requestMetaProvider: () => this.requestMetaForActiveSession(),
      listener: (event) =>
        this.getClient(registration.key) === client
          ? this.fanOut(registration.key, event)
          : Promise.resolve(),
    });
    return {
      client,
      key: registration.key,
      registration,
      userLevel,
      refCount,
    };
  }

  // 【補足】キー単位の排他の中で ensureConnectedLocked() を実行する入口。既に初期化中なら待ち行列に入ったことをログに出す。
  // allowAuthentication の既定値は `!userLevel`: 事前接続（userLevel=true）では対話的な認証フローを起動しない。
  private ensureConnected(
    registration: McpServerRegistration,
    userLevel: boolean,
    signal?: AbortSignal,
    allowAuthentication = !userLevel,
  ): Promise<PoolEntry> {
    const id = mcpServerKeyId(registration.key);
    if (this.initializationLocks.has(id)) {
      runLogger.log(
        `[mcp-manager] initialization queued name=${registration.key.name} status=${this.getStatus(registration.key)}`,
      );
    }
    return this.runInitializationExclusive(
      id,
      () =>
        this.ensureConnectedLocked(
          registration,
          userLevel,
          signal,
          allowAuthentication,
        ),
    );
  }

  // 【補足】接続処理の本体（runInitializationExclusive の中でのみ呼ぶこと）。流れ:
  // 1. 停止中なら新しい接続は張らない（既存エントリがあればそれを返す）
  // 2. 既存エントリの登録内容が変わっていれば、切断して新しいクライアントで作り直す（参照カウントは引き継ぐ）。
  //    無ければ新規作成。あればユーザーレベル扱いに格上げするだけ
  // 3. AUTH_REQUIRED で待機中かつ認証を許可するなら、一度切断して認証ありでやり直す
  // 4. 既に接続中/接続済みなら何もせず返す（DISCONNECTED のときだけ接続する）
  // 5. コネクターを選んで connect()。失敗は診断を出してエントリを返す（例外にはしない）
  // 6. 接続できたら discover() でツール・プロンプト・リソースを探索し、リスナーへ通知する
  // 各 await の後で「エントリが置き換えられていないか」「中断されていないか」を確認しているのは、
  // await の間に別の処理（再接続や dispose）が状態を変えている可能性があるため。
  private async ensureConnectedLocked(
    registration: McpServerRegistration,
    userLevel: boolean,
    signal: AbortSignal | undefined,
    allowAuthentication: boolean,
  ): Promise<PoolEntry> {
    signal?.throwIfAborted();
    const id = mcpServerKeyId(registration.key);
    let entry = this.clients.get(id);
    if (this.disposed || this.stopping) {
      // A session registration can be queued behind the prewarm lock and run
      // after shutdown aborts the prewarm. Do not start another transport; the
      // pooled entry (if any) is disconnected by dispose().
      // （セッションの登録は事前接続のロックの後ろに並び、停止処理が事前接続を中断した後に実行されることがある。
      // その場合は新しいトランスポートを開始しない。プール内のエントリ（あれば）は dispose() が切断する）
      if (entry) return entry;
      throw new Error('McpManager is shutting down');
    }
    if (entry && !registrationsEqual(entry.registration, registration)) {
      await entry.client.disconnect().catch(() => {});
      signal?.throwIfAborted();
      entry = this.createPoolEntry(
        registration,
        entry.userLevel || userLevel,
        entry.refCount,
      );
      this.clients.set(id, entry);
    } else if (!entry) {
      entry = this.createPoolEntry(registration, userLevel);
      this.clients.set(id, entry);
    } else if (userLevel) {
      entry.userLevel = true;
    }

    const client = entry.client;
    // A prewarm parks AUTH_REQUIRED instead of running the interactive flow.
    // A session registration is an explicit request to finish authentication,
    // so reset the parked client and reconnect with auth enabled.
    // （事前接続では対話的な認証フローを走らせずに AUTH_REQUIRED で待機させる。セッションによる登録は
    // 認証を完了させたいという明示的な要求なので、待機中のクライアントをリセットし、認証ありで再接続する）
    if (
      client.getStatus() === MCPServerStatus.AUTH_REQUIRED &&
      allowAuthentication
    ) {
      await client.disconnect().catch(() => {});
    }
    signal?.throwIfAborted();
    if (client.getStatus() !== MCPServerStatus.DISCONNECTED) return entry;

    const connector = this.connectorFor(registration);
    if (!connector) {
      const transportType = resolveMcpTransportType(registration.config);
      this.emitDiagnostic(
        'error',
        transportType
          ? `No connector registered for '${transportType}' MCP server '${registration.key.name}'`
          : `MCP server '${registration.key.name}' has no transport to connect`,
        undefined,
        registration.key.name,
      );
      return entry;
    }

    const connectStartedAt = Date.now();
    runLogger.log(
      `[mcp-manager] connect starting name=${registration.key.name} transport=${inferMcpTransportType(registration.config)} userLevel=${userLevel} auth=${allowAuthentication} status=${client.getStatus()}`,
    );
    try {
      await client.connect(connector, {
        ...(signal ? { signal } : {}),
        allowAuthentication,
      });
    } catch (error) {
      runLogger.warn(
        `[mcp-manager] connect failed name=${registration.key.name} durationMs=${Date.now() - connectStartedAt}`,
        error,
      );
      this.emitDiagnostic(
        'error',
        `Failed to connect MCP server '${registration.key.name}'`,
        error,
        registration.key.name,
      );
      return entry;
    }
    runLogger.log(
      `[mcp-manager] connect finished name=${registration.key.name} status=${client.getStatus()} durationMs=${Date.now() - connectStartedAt}`,
    );
    // A server needing auth parks in AUTH_REQUIRED (connect resolved without a
    // live socket); only discover when actually connected.
    // （認証が必要なサーバーは AUTH_REQUIRED で待機する（connect は接続が確立されないまま正常終了する）。
    // 実際に接続できたときだけ探索する）
    if (this.clients.get(id) !== entry || signal?.aborted) return entry;
    if (client.getStatus() === MCPServerStatus.CONNECTED) {
      const discoverStartedAt = Date.now();
      try {
        await client.discover();
        if (this.clients.get(id) !== entry || signal?.aborted) return entry;
        await this.fanOut(registration.key, {
          type: 'tools',
          tools: client.getDiscoveredTools(),
        });
        await this.fanOut(registration.key, {
          type: 'prompts',
          prompts: client.getDiscoveredPrompts(),
        });
        await this.fanOut(registration.key, {
          type: 'resources',
          resources: client.getDiscoveredResources(),
        });
        runLogger.log(
          `[mcp-manager] discovery finished name=${registration.key.name} tools=${client.getDiscoveredTools().length} prompts=${client.getDiscoveredPrompts().length} resources=${client.getDiscoveredResources().length} durationMs=${Date.now() - discoverStartedAt}`,
        );
      } catch (error) {
        this.emitDiagnostic(
          'warning',
          `Discovery failed for MCP server '${registration.key.name}'`,
          error,
          registration.key.name,
        );
      }
    }
    return entry;
  }

  // 【補足】接続 1 本分の McpClientContext（mcpClientContext.ts）を作る。roots はその登録の rootsDir だけ。
  private buildHostContext(
    registration: McpServerRegistration,
  ): McpClientContext {
    return new McpClientContext({
      sanitizationConfig: this.sanitizationConfig,
      emitDiagnostic: (severity, message, error, serverName) =>
        this.emitDiagnostic(severity, message, error, serverName),
      // Folder trust is enforced when a session registers non-dynamic servers,
      // before they reach the pool.
      // （フォルダーの信頼チェックは、セッションが動的でないサーバーを登録するとき、プールに届く前に行われる。
      // そのためここでは常に true を返す）
      isTrustedFolder: () => true,
      getRoots: () => [registration.rootsDir],
      getMcpClientCapabilities: () => this.mcpClientCapabilities,
    });
  }

  // 【補足】プールの診断メッセージは UI ではなく実行ログ（runLogger）に重大度別で出す。
  private emitDiagnostic(
    severity: 'info' | 'warning' | 'error',
    message: string,
    error?: unknown,
    serverName?: string,
  ): void {
    const suffix = serverName ? ` [${serverName}]` : '';
    if (severity === 'error') {
      runLogger.error(`[mcp-manager] ${message}${suffix}`, error);
    } else if (severity === 'warning') {
      runLogger.warn(`[mcp-manager] ${message}${suffix}`, error);
    } else {
      runLogger.log(`[mcp-manager] ${message}${suffix}`, error);
    }
  }

  // 【補足】登録に対応するコネクターを選ぶ。sdkBridge があれば SDK ホスト用コネクターをその場で作り、
  // それ以外はトランスポート種別でコネクター Map から引く。最後に withConnectorOverrides() で
  // 進捗通知の受け手（progressReporter）を補う（コネクターが持っていなければ McpProgressTracker を使う）。
  private connectorFor(
    registration: McpServerRegistration,
  ): McpConnector | undefined {
    const transportType = resolveMcpTransportType(registration.config);
    const connector: McpConnector | undefined = registration.sdkBridge
      ? new SdkHostedMcpConnector(registration.sdkBridge)
      : transportType
        ? this.connectorMap.get(transportType)
        : undefined;
    if (!connector) return undefined;

    return withConnectorOverrides(connector, {
      progressReporter:
        connector.progressReporter ??
        new McpProgressTracker(registration.key.name),
    });
  }

  // 【補足】イベントを全リスナーに配る。
  // - event.generation が現在のクライアントの接続世代と違えば、古い接続からの遅れて届いたイベントなので捨てる
  // - リスナーごとに Promise チェーン（listenerQueues）へ積み、同じリスナーにはイベントが届いた順に 1 つずつ渡す。
  //   リスナー同士は並行に動くので、遅いリスナーが他を止めない
  // - リスナーの例外はデバッグログに出すだけで、他のリスナーや呼び出し側には伝えない
  // listenerQueues が WeakMap なのは、リスナーが解除されて参照されなくなったら自動的に GC されるようにするため。
  private async fanOut(
    serverKey: McpServerKey,
    event: McpClientEvent,
  ): Promise<void> {
    const current = this.getClient(serverKey);
    if (
      event.generation !== undefined &&
      current !== undefined &&
      event.generation !== current.getConnectGeneration()
    ) {
      return;
    }
    await Promise.all(
      [...this.listeners].map((listener) => {
        const previous = this.listenerQueues.get(listener) ?? Promise.resolve();
        const next = previous
          .catch(() => undefined)
          .then(() => listener(serverKey, event));
        this.listenerQueues.set(
          listener,
          next.catch(() => undefined),
        );
        return next.catch((error: unknown) => {
          runLogger.debug(
            `[mcp-manager] listener failed for '${serverKey.name}': ${getMcpErrorMessage(error)}`,
          );
        });
      }),
    );
  }
}
