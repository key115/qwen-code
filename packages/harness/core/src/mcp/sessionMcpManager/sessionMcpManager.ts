/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション単位の MCP（Model Context Protocol）管理クラス SessionMcpManager の実装。
// MCP 接続そのものはプロセス全体で共有される McpManager（packages/harness/core/src/mcp/mcpManager.ts）が持ち、
// このクラスは「1 セッションから見た MCP の姿」を管理する。主な責務:
//   1. 設定ファイル・CLI フラグ・プラグイン・SDK・動的追加など複数ソースのサーバー設定をマージし、
//      ゲート（許可/拒否ポリシー）と有効/無効トグルを適用して「このセッションで使うサーバー」を決める（refreshSources 系）
//   2. 使うサーバーを McpManager に登録（register）し、不要になったら登録解除（release）する
//   3. プールからのイベント（ツール/プロンプト/リソース/状態の変化）を購読し、セッションのツールレジストリへ公開し直す
//   4. ツールを直接登録する eager モードと、mcp_list/mcp_get/mcp_call メタツール経由の lazy（遅延）モードを切り替える
//   5. OAuth 認証が必要なサーバー向けの「authenticate」疑似ツールや、ホスト（SDK/IDE）主導の認可フローを扱う
// 生成元: packages/harness/core/src/mcp/mcpManager.ts。セッション側の窓口（McpSessionContext）は Config が実装する。
// 型定義は同ディレクトリの types.ts を参照。
import {
  isDeferredMcpTool,
  readDeferredToolPatterns,
  resolveMcpRegistration,
  type McpRegistration,
} from '../../tools/tool-exposure.js';
import { normalizeMcpSegment } from '../tools/mcp-names.js';
import { namespaceKey } from '../../codemode/tool-search.js';
import type { McpRegistrationMode } from './types.js';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { withoutMcpRuntimeMetadata } from '../mcpServerConfig.js';
import type { EventEmitter } from 'node:events';
import stableStringify from 'json-stable-stringify';
import type {
  GetPromptResult,
  ListResourcesResult,
  ReadResourceResult,
  Resource,
} from '@modelcontextprotocol/client';
import type {
  McpPluginOwner,
  McpToolRuntimeOverride,
  MCPServerConfig,
} from '../mcpServerConfig.js';
import { createSdkMcpServerConfig } from '../mcpServerConfig.js';
import { MCPOAuthTokenStorage } from '../oauth-token-storage.js';
import {
  registerMcpOAuthOpener,
  unregisterMcpOAuthOpener,
} from '../oauthOpenerRegistry.js';
import {
  MCPOAuthProvider,
  type McpOAuthBrowserOpenResult,
} from '../connector/oauth/provider.js';
import type { OAuthToken } from '../token-storage/types.js';
import { Storage } from '../../config/storage.js';
import {
  isManagedResourceLocked,
  isManagedMcpEnabled,
} from '../../config/managedResources.js';
import { buildMcpToolName, type DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { McpAuthTool } from '../../tools/mcp-auth-tool.js';
import type {
  CallToolParams,
  McpCallToolResult,
  McpClient,
} from '../client/mcpClient.js';
import type { SendMcpMessageCallback } from '../connector/transport/sdk-control.js';
import type {
  McpElicitationHandler,
  McpElicitationHost,
} from '../elicitation.js';
import type { DiscoveredMCPPrompt } from '../tools/mcp-prompt.js';
import { MCPServerStatus } from '../client/mcpClient.js';
import { getMcpErrorMessage } from '../errors.js';
import type { LazyMcpServerSnapshot } from '../../tools/mcp-lazy/tool-list-text.js';
import { coreEvents } from '../../utils/events.js';
import { runLogger } from '../../utils/runLogger.js';

import {
  gateDenyMessage,
  isHostPolicyDeny,
  MCP_POLICY_BLOCKED_MESSAGE,
  type McpGateDecision,
  type McpServerGate,
} from '../gate.js';
import {
  type McpAuthorizationAction,
  type McpAuthorizationCoordinator,
  type McpAuthorizationHost,
  type McpAuthorizationOutcome,
  type McpAuthorizationPreparation,
  type McpAuthorizationState,
  McpAuthorizationPreparationError,
  type McpAuthorizationRequiredError,
  type McpServerPresentation,
  McpConfigurationError,
} from '../authorization.js';
import type { McpClientEvent } from '../client/types.js';
import type {
  McpManager,
  McpRegistrationStats,
  McpServerRegistration,
} from '../mcpManager.js';
import { pluginMcpRegistrations } from '../pluginMcpRegistrations.js';
import { isMcpAppToolVisible } from '../tools/mcpAppToolMetadata.js';
import {
  fileMcpSourceId,
  flagMcpSourceId,
  isSessionMcpSource,
  mcpServerKey,
  mcpServerKeyId,
  sessionMcpSourceId,
  type McpServerKey,
} from '../server-key.js';
import { MCPDiscoveryState } from './types.js';
import type {
  LazyMcpToolEntry,
  McpHostAuthorizationStart,
  McpSessionContext,
  McpSessionManagerCreateOptions,
  SessionMcpStartupSnapshot,
} from './types.js';

// 【補足】シンボリックリンクを解決した実パスを返す。パスが存在しない等で失敗したら元のパスをそのまま返す
// （同じディレクトリを別名で指していても同一サーバーとして扱えるようにするため）。
function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// 【補足】サーバー設定の指紋（fingerprint）。scope（どこで定義されたか）を除いた設定をキー順に依存しない形で
// JSON 化（json-stable-stringify）して SHA-256 の先頭 16 桁を取る。設定内容が同じなら同じ値になるので、
// 「同じ設定のサーバーを複数セッションで共有してよいか」の判定キーに使われる【推測】。
// `const { scope: _scope, ...rest } = config` は分割代入で scope だけ取り除いた残りを rest に入れる書き方。
function mcpConfigFingerprint(config: MCPServerConfig): string {
  const { scope: _scope, ...rest } = config;
  return createHash('sha256')
    .update(stableStringify(rest) ?? '')
    .digest('hex')
    .slice(0, 16);
}

// 【補足】MCP リソースに、どのサーバーのものかを示す serverName を付け加えた型（交差型 `&`）。
export type McpResourceEntry = Resource & { readonly serverName: string };

// 【補足】このセッションが使うサーバー 1 件分の内部情報。key はプール内でサーバーを一意に識別するキー、
// rootsDir は MCP の roots（サーバーに見せる作業ディレクトリ）、sdkBridge は SDK ホスト型サーバーとの通信用コールバック。
interface ServerEntry {
  readonly key: McpServerKey;
  readonly config: MCPServerConfig;
  readonly rootsDir: string;
  readonly sdkBridge?: SendMcpMessageCallback;
  /** Present only for session-owned servers. （セッションが所有するサーバーの場合にのみ存在する） */
  readonly elicitationHandler?: McpElicitationHandler;
}

// 【補足】外部（UI や /mcp コマンドなど）へ見せるサーバー 1 件分の状態。allowed=ゲートで許可されたか、
// denyMessage=拒否理由、hostPolicyBlocked=ホストのポリシーでブロックされたか。
export interface McpServerView {
  readonly key: McpServerKey;
  readonly name: string;
  readonly config: MCPServerConfig;
  readonly status: MCPServerStatus;
  readonly allowed: boolean;
  readonly denyMessage?: string;
  readonly hostPolicyBlocked: boolean;
}

// 【補足】ホスト主導の OAuth 認可フロー 1 件分の状態。flowId で識別し、assertCurrent() で「まだ最新のフローか」を確認する。
// 認可 URL（authUrlDeferred）とブラウザを開いた結果（openerResultDeferred）は、後から値が決まる Deferred で受け渡す。
interface HostAuthFlow {
  readonly flowId: string;
  readonly config: MCPServerConfig;
  assertCurrent(): void;
  readonly authUrlDeferred: Deferred<string>;
  readonly openerResultDeferred: Deferred<McpOAuthBrowserOpenResult | void>;
  readonly authenticatePromise: Promise<OAuthToken>;
}

// 【補足】Deferred は「Promise と、それを外から resolve/reject する関数」の組。通常の Promise は生成時のコールバック内でしか
// 解決できないが、Deferred にしておくと別のタイミング・別の場所から完了させられる（Java の CompletableFuture に近い）。
interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: Error) => void;
}

function createDeferred<T>(): Deferred<T> {
  // 【補足】`let resolve!:` の `!` は「代入前に使われないことを保証する」明確な代入アサーション。
  // Promise のコンストラクタ内で同期的に代入されるので安全。
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // 【補足】誰も await しないまま reject されても「未処理の Promise 拒否（unhandled rejection）」でプロセスが
  // 警告・終了しないよう、空の catch を付けておく。実際の待機側は promise を別途 await してエラーを受け取れる。
  promise.catch(() => {});
  return { promise, resolve, reject: reject as (error: Error) => void };
}

// 【補足】1 セッションに 1 つ作られる MCP ビュー。主なフィールドの意味:
// - entries: 現在このセッションが使う（ゲート通過・有効な）サーバー。キーはサーバーキー ID（mcpServerKeyId）
// - ownedEntries: このセッションが所有する（動的に追加・SDK 注入した）サーバー
// - activeKeys / keysByName: サーバー名 → プールのキー（McpServerKey）の対応
// - blocked / disabled / managedDisabled: ゲートで拒否された・ユーザーが無効化した・管理リソースで無効化されたサーバー
// - discoveryState: 検出の進行状態（NOT_STARTED → IN_PROGRESS → COMPLETED）
// - authPseudoTools: OAuth 未認証のサーバーに代わって登録する「authenticate」疑似ツール
// - authorization*: ホストが仲介する認可（authorization coordinator）の結果・準備中の処理・世代番号など
// - toolListListeners / serverListeners: ツール一覧の変化やサーバーイベントを外部に通知するための購読者
export class SessionMcpManager {
  private entries = new Map<string, ServerEntry>();
  private readonly hostDrivenAuth: boolean;
  private readonly hostAuthFlows = new Map<string, HostAuthFlow>();
  private hostOpenerKey: symbol | undefined;
  private readonly ownedEntries = new Map<string, ServerEntry>();
  private readonly managedDisabled = new Set<string>();
  private activeKeys = new Map<string, McpServerKey>();
  private readonly blocked = new Map<
    string,
    { reason: string; message: string; hostPolicy: boolean }
  >();
  private keysByName = new Map<string, McpServerKey>();
  private readonly disabled = new Set<string>();
  private unsubscribe: (() => void) | undefined;
  private gateStarted = false;
  private discoveryState: MCPDiscoveryState = MCPDiscoveryState.NOT_STARTED;
  private readonly lastErrors = new Map<string, string>();
  private readonly toolListListeners = new Set<() => void>();
  private readonly serverListeners = new Set<
    (key: McpServerKey, event: McpClientEvent) => void
  >();
  private userInteracted = false;
  private authPseudoToolsEnabled = true;
  private readonly authPseudoTools = new Map<string, McpAuthTool>();
  /** SDK-hosted servers this session injected, by logical name. （このセッションが注入した SDK ホスト型サーバー。論理名をキーにする） */
  private readonly sdkKeys = new Map<string, McpServerKey>();
  /** Session-level `_meta` merged into every MCP request of this session. （このセッションのすべての MCP リクエストにマージされる、セッション単位の `_meta`） */
  private requestMeta: Record<string, unknown> | undefined;
  /** Plugin-contributed server key ids, by plugin id, for teardown. （プラグインが提供したサーバーのキー ID。後片付け用にプラグイン ID ごとに保持する） */
  private readonly pluginKeys = new Map<string, string[]>();
  private readonly authorizationCoordinator:
    | McpAuthorizationCoordinator
    | undefined;
  /** The last host-brokered authorization outcome per server. （サーバーごとの、ホスト仲介による直近の認可結果） */
  private readonly authorizationOutcomes = new Map<
    string,
    McpAuthorizationOutcome
  >();
  private readonly authorizationPreparations = new Map<
    string,
    Promise<McpAuthorizationPreparation>
  >();
  private readonly authorizationRecoveryGenerations = new Map<string, number>();
  private readonly authorizationInvalidationListeners = new Set<
    (name: string) => void
  >();
  private authorizationStopped = false;

  private readonly cwd: string;
  private readonly mcpConfigPaths: readonly string[];
  private readonly eventEmitter?: EventEmitter;
  private readonly elicitationHost?: McpElicitationHost;
  private lazyMode: boolean;
  private appliedRegistration: McpRegistration;
  private discoveryPreparation: Promise<void> | undefined;
  /** Keyed by server key id: one logical name can come from several sources. （サーバーキー ID をキーにする。1 つの論理名が複数のソースから来ることがあるため） */
  private readonly serverDiscoveries = new Map<
    string,
    { readonly name: string; readonly pending: Promise<unknown> }
  >();

  // 【補足】コンストラクタ。context（セッション側の窓口＝Config）、mcpManager（プロセス共通の接続プール）、
  // mcpServerGate（サーバーを許可/拒否するゲート）を受け取る。`private readonly` 付きの引数は自動でフィールドになる。
  // ここでは設定値を読むだけで、接続や検出はまだ始めない（後で initialize() が呼ばれてから始まる）。
  constructor(
    private readonly context: McpSessionContext,
    private readonly mcpManager: McpManager,
    private readonly mcpServerGate: McpServerGate,
    options: McpSessionManagerCreateOptions = {},
  ) {
    this.cwd = options.cwd ?? context.getTargetDir();
    this.mcpConfigPaths = options.mcpConfigPaths ?? [];
    this.eventEmitter = options.eventEmitter;
    this.elicitationHost = options.elicitationHost;
    this.lazyMode = options.lazyMode === true;
    this.hostDrivenAuth = options.hostDrivenAuth === true;
    this.appliedRegistration = this.registration();
    this.authorizationCoordinator = options.createAuthorizationCoordinator?.();
    runLogger.log(
      `[session-mcp] created session=${context.getSessionId()} cwd=${this.cwd} configuredServers=${Object.keys(context.getMcpServers() ?? {}).length} lazy=${this.lazyMode}`,
    );
  }

  // 【補足】戻り値は「購読解除関数」。呼べばリスナーが外れる（DOM の addEventListener に対する removeEventListener を関数で返す、JS でよくある形）。
  /** Subscribe to this session's observed server events (tools / resources / prompts / status). （このセッションで観測したサーバーイベント（ツール／リソース／プロンプト／状態）を購読する） */
  onServerEvent(
    listener: (key: McpServerKey, event: McpClientEvent) => void,
  ): () => void {
    this.serverListeners.add(listener);
    return () => {
      this.serverListeners.delete(listener);
    };
  }

  /** Subscribe to changes in the session's injectable MCP tool set. （このセッションで注入可能な MCP ツール集合の変化を購読する） */
  onToolListChange(listener: () => void): () => void {
    this.toolListListeners.add(listener);
    return () => {
      this.toolListListeners.delete(listener);
    };
  }

  // 【補足】ツール集合の変化を通知する。まず Config 側（mcpToolListChange: ツールレジストリのスナップショットや権限チェッカーを更新）、
  // 次に onToolListChange の購読者全員へ。`void` を付けて Promise を待たない（fire-and-forget）ことを明示している。
  // `[...this.toolListListeners]` でコピーしてから回すのは、通知中にリスナーが追加・削除されても反復が壊れないようにするため。
  private notifyToolListChange(): void {
    void this.context.mcpToolListChange();
    for (const listener of [...this.toolListListeners]) listener();
  }

  /**
   * Publishes the session's live connections so UI subscribers (MCP browser,
   * status line, resume) refresh. Mirrors the old manager's McpClientUpdate.
   *
   * 日本語
   * セッションの生きている接続を公開し、UI 側の購読者（MCP ブラウザ、ステータスライン、再開処理）が
   * 表示を更新できるようにする。旧マネージャーの McpClientUpdate と同じ役割。
   */
  private emitClientUpdate(): void {
    if (!this.eventEmitter) return;
    const clients = new Map<string, McpClient>();
    for (const key of this.activeKeys.values()) {
      const client = this.mcpManager.getClient(key);
      if (client) clients.set(key.name, client);
    }
    this.eventEmitter.emit('mcp-client-update', {
      sessionId: this.context.getSessionId(),
      clients,
    });
  }

  // 【補足】セッション開始時に一度呼ばれる初期化。手順:
  //   1. プール（McpManager）の準備完了とゲートの初期化を待つ（その間 discoveryPreparation に Promise を置き、他の処理が待てるようにする）
  //   2. ゲートの監視を開始し、ポリシーが変わったら reconcileMcpGate() で許可状態を再評価する
  //   3. プールのイベント購読を開始する（onPoolEvent で受ける）
  //   4. reloadMcpServers() で設定からサーバー集合を決めてプールに登録する
  //   5. ホスト主導認可なら authenticate 疑似ツールを無効にし、ブラウザを開く処理をホストに委ねる準備をする
  // 失敗したらログを出して例外を呼び出し元へ再送出する。
  /** Subscribes to pool changes and registers the session's active servers. （プールの変化を購読し、セッションのアクティブなサーバーを登録する） */
  async initialize(): Promise<void> {
    const startedAt = Date.now();
    runLogger.log(
      `[session-mcp] initialize started session=${this.context.getSessionId()}`,
    );
    try {
      this.discoveryPreparation = (async () => {
        await this.mcpManager.ready();
        await this.mcpServerGate.initialize?.();
      })();
      await this.discoveryPreparation;
      this.discoveryPreparation = undefined;
      this.mcpServerGate.start?.(() => {
        void this.reconcileMcpGate();
      });
      this.gateStarted = true;
      this.unsubscribe = this.mcpManager.addListener((key, event) =>
        this.onPoolEvent(key, event),
      );
      await this.reloadMcpServers();
      if (this.hostDrivenAuth) {
        this.setAuthPseudoToolsEnabled(false);
        this.ensureHostAuthOpener();
      }
      const durationMs = Date.now() - startedAt;
      runLogger.log(
        `[session-mcp] initialize completed session=${this.context.getSessionId()} activeServers=${this.activeKeys.size} durationMs=${durationMs}`,
      );
    } catch (error) {
      this.discoveryPreparation = undefined;
      runLogger.warn(
        `[session-mcp] initialize failed session=${this.context.getSessionId()} durationMs=${Date.now() - startedAt}`,
        error,
      );
      throw error;
    }
  }

  // 【補足】セッション終了時の後片付け。購読解除・ゲート停止・進行中の認可のキャンセルを行い、
  // プールからこのセッションの登録を外す。接続自体はプールが管理するので、他のセッションが使っていれば切断されない。
  async dispose(): Promise<void> {
    const startedAt = Date.now();
    const activeServers = this.activeKeys.size;
    runLogger.log(
      `[session-mcp] dispose started session=${this.context.getSessionId()} activeServers=${activeServers}`,
    );
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.gateStarted) {
      this.mcpServerGate.stop?.();
      this.gateStarted = false;
    }
    this.authorizationStopped = true;
    this.authorizationCoordinator?.cancelAll();
    this.disposeHostAuthFlows();
    this.mcpManager.detachSession?.(this.context.getSessionId(), this);
    await this.mcpManager.unregisterSession(this.context.getSessionId());
    this.mcpManager.setSessionRequestMeta?.(
      this.context.getSessionId(),
      undefined,
    );
    this.activeKeys.clear();
    runLogger.log(
      `[session-mcp] dispose completed session=${this.context.getSessionId()} activeServers=${activeServers} durationMs=${Date.now() - startedAt}`,
    );
  }

  // ── server set: merge sources → gate + enable → register with the pool ──
// 【補足】ここからはサーバー集合の決定処理: 各ソースの設定をマージ → ゲートと有効/無効を適用 → プールへ登録。

  // 【補足】再読み込みを直列化するための「末尾の Promise」。新しい reload は前の reload の完了後に実行される
  // （Promise チェーンによる簡易キュー。Java なら単一スレッドの Executor に投げるイメージ）。
  private reloadTail: Promise<unknown> = Promise.resolve();

  // 【補足】サーバー集合を再読み込みする公開メソッド。
  // - serverNames: 指定するとそのサーバーだけを再評価する（部分的な reload）
  // - assertCurrent: 途中で「この reload はもう古い」と分かったら例外を投げて中断させるためのチェック関数
  // - prepare: 実行直前に対象サーバー名を非同期で決める関数（空配列なら何もしない）
  // 実行は reloadTail に連結され、同時に複数呼ばれても 1 つずつ順番に処理される。
  reloadMcpServers(options?: {
    serverNames?: readonly string[];
    assertCurrent?: () => void;
    prepare?: () => Promise<readonly string[] | undefined>;
  }): Promise<void> {
    const run = this.reloadTail.then(async () => {
      options?.assertCurrent?.();
      const serverNames = options?.prepare
        ? await options.prepare()
        : options?.serverNames;
      options?.assertCurrent?.();
      // An empty prepared scope means this session has no applicable resources.
      // 準備した対象範囲が空なら、このセッションに該当するリソースが無いことを意味する。
      if (options?.prepare && serverNames?.length === 0) return;
      await this.reloadMcpServersNow({
        serverNames,
        assertCurrent: options?.assertCurrent,
      });
    });
    // 【補足】チェーンの末尾には「失敗しても resolve する」版を置き、1 回の失敗で以降の reload が全部止まらないようにする。
    // 呼び出し元には失敗をそのまま返す（return run）。
    this.reloadTail = run.catch(() => {});
    return run;
  }

  // 【補足】reload の本体。大まかな流れ:
  //   1. Config のサーバー設定から次のエントリ集合（nextEntries）を作る（対象指定があればそれ以外は前回のまま引き継ぐ）
  //   2. SDK/プラグイン由来のサーバー（getMcpServers() に含まれない）も引き継ぐ
  //   3. 信頼されていないフォルダ・ゲート拒否・ユーザー無効化のサーバーを除外して eligibleEntries を作る
  //   4. stdio サーバーの重複を除いて nextActive を決め、新規または設定が変わったものだけを登録対象にする
  //   5. 前回アクティブで今回外れたサーバーをプールから登録解除し、新規分をプールへ登録する
  //   6. 状態を COMPLETED にして、ツール等をセッションのレジストリへ公開し直す（publishAll）
  private async reloadMcpServersNow(options?: {
    serverNames?: readonly string[];
    assertCurrent?: () => void;
  }): Promise<void> {
    const startedAt = Date.now();
    this.discoveryState = MCPDiscoveryState.IN_PROGRESS;
    const servers = this.context.getMcpServers() ?? {};
    const previousEntries = this.entries;
    const previousActiveKeys = this.activeKeys;
    runLogger.log(
      `[session-mcp] reload started session=${this.context.getSessionId()} configuredServers=${Object.keys(servers).length}`,
    );
    const nextEntries = new Map<string, ServerEntry>();
    const nextKeysByName = new Map<string, McpServerKey>();
    const targetNames =
      options?.serverNames !== undefined && options.serverNames.length > 0
        ? new Set(options.serverNames)
        : undefined;
    for (const [name, config] of Object.entries(servers)) {
      if (targetNames !== undefined && !targetNames.has(name)) continue;
      const entry = this.buildEntry(name, config);
      nextEntries.set(mcpServerKeyId(entry.key), entry);
      nextKeysByName.set(name, entry.key);
    }
    if (targetNames !== undefined) {
      // Targets are the only servers re-evaluated; every other server keeps
      // its entry so this reload cannot remove or reconnect it.
      //
      // 日本語
      // 再評価されるのは対象サーバーだけ。それ以外のサーバーはエントリをそのまま保持するので、
      // この reload によって削除されたり再接続されたりすることはない。
      for (const [id, entry] of previousEntries) {
        if (targetNames.has(entry.key.name) || nextEntries.has(id)) continue;
        nextEntries.set(id, entry);
        nextKeysByName.set(entry.key.name, entry.key);
      }
    }
    // SDK-hosted and plugin servers are adopted through their own registration
    // paths, not getMcpServers(); carry them across a reload so they survive.
    //
    // 日本語
    // SDK ホスト型とプラグインのサーバーは getMcpServers() ではなく専用の登録経路で取り込まれる。
    // reload 後も残るよう、ここで引き継ぐ。
    const sdkIds = new Set<string>();
    for (const key of this.sdkKeys.values()) sdkIds.add(mcpServerKeyId(key));
    const pluginIds = new Set<string>();
    for (const ids of this.pluginKeys.values()) {
      for (const id of ids) pluginIds.add(id);
    }
    const preserved = new Set([...sdkIds, ...pluginIds]);
    for (const id of preserved) {
      const existing = this.ownedEntries.get(id) ?? this.entries.get(id);
      // 【補足】同名の管理リソース（managed）サーバーに隠される（shadowed）場合は引き継がない。
      const shadowed = existing && this.isShadowedByManaged(existing.key.name);
      if (existing && !shadowed && !nextEntries.has(id)) {
        nextEntries.set(id, existing);
        nextKeysByName.set(existing.key.name, existing.key);
      }
    }

    const eligibleEntries: ServerEntry[] = [];
    this.blocked.clear();
    for (const [id, entry] of nextEntries) {
      // An unshadowed SDK/plugin source needs admission again before reconnecting.
      // 影になっていない SDK/プラグインのソースは、再接続の前にもう一度受け入れ判定（admission）が必要。
      // 【補足】ただし前回もアクティブだったものは判定済みなのでそのまま通す。
      const fromOwned = preserved.has(id);
      if (fromOwned && previousActiveKeys.has(id)) {
        eligibleEntries.push(entry);
        continue;
      }
      // 【補足】フォルダが信頼されていない（untrusted）場合、悪意あるリポジトリの設定ファイルで任意コマンドが起動されるのを防ぐため、
      // 実行時に動的追加された（scope === 'dynamic'）サーバー以外は使わない。
      if (
        !fromOwned &&
        !this.context.isTrustedFolder() &&
        entry.config.scope !== 'dynamic'
      ) {
        runLogger.log(
          `[session-mcp] server skipped name=${entry.key.name} reason=untrusted-folder`,
        );
        continue;
      }
      const decision = this.evaluateGate(entry.config, entry.key.name);
      if (!decision.allowed) {
        this.recordBlock(id, decision);
        runLogger.log(
          `[session-mcp] server blocked name=${entry.key.name} reason=${decision.reason} hostPolicy=${isHostPolicyDeny(decision)}`,
        );
        continue;
      }
      if (!fromOwned && !this.isServerEnabled(entry.key.name)) {
        runLogger.log(
          `[session-mcp] server skipped name=${entry.key.name} reason=disabled`,
        );
        continue;
      }
      eligibleEntries.push(entry);
    }

    // Deduplicate the complete eligible set before skipping unchanged entries.
    // Otherwise a reload could register a duplicate after omitting its winner.
    //
    // 日本語
    // 変更のないエントリをスキップする前に、対象となる集合全体で重複を除去する。
    // そうしないと、勝者（重複の中で採用される方）を省いた後に重複の方を登録してしまう可能性がある。
    const nextActive = new Map(
      this.mcpManager
        .filterDuplicateStdioMcpServers(eligibleEntries)
        .map((entry) => [mcpServerKeyId(entry.key), entry.key]),
    );

    const registrations: McpServerRegistration[] = [];
    for (const [id, key] of nextActive) {
      // SDK/plugin servers were registered through their own paths and are
      // only preserved across reloads; re-registering them would duplicate the
      // registration cycle and lose their ownership metadata.
      //
      // 日本語
      // SDK/プラグインのサーバーは専用の経路で登録済みで、reload をまたいで保持されるだけ。
      // ここで再登録すると登録サイクルが重複し、所有者のメタデータも失われる。
      if (preserved.has(id) && previousActiveKeys.has(id)) continue;
      const entry = nextEntries.get(id)!;
      // A targeted reload must not retry unrelated servers held over above,
      // including ones currently DISCONNECTED.
      //
      // 日本語
      // 対象を絞った reload では、上で引き継いだ無関係なサーバー（現在 DISCONNECTED のものも含む）を再試行してはいけない。
      if (targetNames !== undefined && !targetNames.has(entry.key.name))
        continue;
      const previous = previousEntries.get(id);
      // An unchanged server is already in the pool. Re-registering it would
      // race a still-running connect/auth flow (and start a second OAuth
      // callback on the same port) when startup reloads overlap.
      //
      // 日本語
      // 変更のないサーバーは既にプールにある。再登録すると、起動時の reload が重なったときに
      // まだ実行中の接続/認証フローと競合する（同じポートで 2 つ目の OAuth コールバックを始めてしまう）。
      // 【補足】rootsDir と（実行時メタデータを除いた）設定が完全に同じで、切断状態でもなければスキップする。
      if (
        previous &&
        previousActiveKeys.has(id) &&
        previous.rootsDir === entry.rootsDir &&
        isDeepStrictEqual(
          withoutMcpRuntimeMetadata(previous.config),
          withoutMcpRuntimeMetadata(entry.config),
        ) &&
        this.mcpManager.getStatus(key) !== MCPServerStatus.DISCONNECTED
      ) {
        continue;
      }
      registrations.push({
        key,
        config: entry.config,
        rootsDir: entry.rootsDir,
        // 【補足】`...(cond ? { x } : {})` は条件付きでプロパティを追加するイディオム（値が無いときはキー自体を作らない）。
        ...(entry.sdkBridge ? { sdkBridge: entry.sdkBridge } : {}),
        ...(entry.elicitationHandler
          ? { elicitationHandler: entry.elicitationHandler }
          : {}),
      });
    }
    const removed: McpServerKey[] = [];
    for (const [id, key] of previousActiveKeys) {
      if (!nextActive.has(id)) removed.push(key);
    }

    // 【補足】プールへの登録/解除の前に、セッション側の状態を新しい集合へ一括で切り替える。
    this.entries = nextEntries;
    this.keysByName = nextKeysByName;
    this.activeKeys = nextActive;

    if (removed.length > 0) {
      runLogger.log(
        `[session-mcp] unregister started session=${this.context.getSessionId()} servers=${removed.length} names=${removed.map((key) => key.name).join(',')}`,
      );
      await this.mcpManager.unregisterMcpServers(
        this.context.getSessionId(),
        removed,
      );
      runLogger.log(
        `[session-mcp] unregister completed session=${this.context.getSessionId()} servers=${removed.length}`,
      );
    }
    // 【補足】await の間に新しい reload が始まっていたら、ここで例外を投げて古い reload を中断する。
    options?.assertCurrent?.();
    if (registrations.length > 0) {
      await this.registerWithPool('configured', registrations, removed.length);
    }
    options?.assertCurrent?.();
    this.discoveryState = MCPDiscoveryState.COMPLETED;
    this.publishAll();
    runLogger.log(
      `[session-mcp] reload completed session=${this.context.getSessionId()} activeServers=${this.activeKeys.size} registered=${registrations.length} removed=${removed.length} durationMs=${Date.now() - startedAt}`,
    );
  }

  // 【補足】サーバー群をプール（McpManager）に登録し、接続・検出の完了を待つ。
  // kind はログ用の登録種別（設定由来 / SDK / プラグイン / 動的追加）。
  // 戻り値の newConnectionCount / reusedConnectionCount は、新規に接続したか既存の共有接続を再利用したかの件数。
  private async registerWithPool(
    kind: 'configured' | 'sdk' | 'plugin' | 'dynamic',
    registrations: readonly McpServerRegistration[],
    _removedServerCount = 0,
  ): Promise<{
    durationMs: number;
    newConnectionCount: number;
    reusedConnectionCount: number;
  }> {
    if (registrations.length === 0) {
      return {
        durationMs: 0,
        newConnectionCount: 0,
        reusedConnectionCount: 0,
      };
    }
    const startedAt = Date.now();
    runLogger.log(
      `[session-mcp] register started session=${this.context.getSessionId()} kind=${kind} servers=${registrations.length} names=${registrations.map((registration) => registration.key.name).join(',')}`,
    );
    let stats: McpRegistrationStats;
    try {
      const registration = this.mcpManager.registerMcpServers(
        this.context.getSessionId(),
        registrations,
        this.canAuthenticateInteractively(),
      );
      // 【補足】サーバーごとの「検出完了待ち Promise」を serverDiscoveries に記録しておく。起動待ち診断
      // （getStartupSnapshot 等）や特定サーバーの検出完了待ちに使われ、完了したら自動で取り除かれる。
      // finally の後ろの空 catch は、ここで失敗を握りつぶすためではなく unhandled rejection を防ぐためのもの（失敗は下の await で受ける）。
      for (const { key } of registrations) {
        const pending =
          this.mcpManager.getPendingDiscovery(key) ?? registration;
        const id = mcpServerKeyId(key);
        const entry = { name: key.name, pending };
        this.serverDiscoveries.set(id, entry);
        void pending
          .finally(() => {
            if (this.serverDiscoveries.get(id) === entry) {
              this.serverDiscoveries.delete(id);
            }
          })
          .catch(() => {});
      }
      stats = await registration;
    } catch (error) {
      runLogger.warn(
        `[session-mcp] register failed session=${this.context.getSessionId()} kind=${kind} servers=${registrations.length} durationMs=${Date.now() - startedAt}`,
        error,
      );
      throw error;
    }
    // 【補足】登録した時点で既に「認可が必要（AUTH_REQUIRED）」で止まっている共有接続があるかもしれないので、現状を読んで反映する。
    for (const { key, config } of registrations) {
      this.syncAuthorizationFromPool(key, config);
    }
    const durationMs = Date.now() - startedAt;
    runLogger.log(
      `[session-mcp] register completed session=${this.context.getSessionId()} kind=${kind} servers=${registrations.length} newConnections=${stats.newConnectionCount} reusedConnections=${stats.reusedConnectionCount} durationMs=${durationMs}`,
    );
    return {
      durationMs,
      newConnectionCount: stats.newConnectionCount,
      reusedConnectionCount: stats.reusedConnectionCount,
    };
  }

  // 【補足】サーバー名と設定から ServerEntry（特にプール内の識別キー McpServerKey）を作る。
  // キーの「ソース ID」部分を変えることで、どの範囲で接続を共有するかを決めている:
  // - 管理リソース（managed）: ソース ID ＋ 設定と cwd のハッシュ（設定や作業場所が違えば別接続）
  // - dynamic（セッション中に動的追加）: セッション ID（このセッション専用の接続）
  // - user（ユーザー全体の設定）: グローバル設定ファイルのパス（全セッションで共有）
  // - flag（--mcp-config 等）: プロジェクトパス＋設定の指紋（同じ注入内容なら共有）
  // - project / local / タグ無し: プロジェクトの設定ファイル（または cwd）のパス
  // rootsDir はサーバーに MCP roots として見せるディレクトリ。
  private buildEntry(name: string, config: MCPServerConfig): ServerEntry {
    const managed = this.context.getManagedMcpServer?.(name);
    if (managed) {
      const fingerprint = createHash('sha256')
        .update(stableStringify([config, this.cwd])!)
        .digest('hex');
      return {
        key: mcpServerKey(`managed:${managed.sourceId}:${fingerprint}`, name),
        config,
        rootsDir: this.cwd,
      };
    }
    const cwd = this.cwd;
    const configPath = this.mcpConfigPaths[0];
    const scope = config.scope;
    if (scope === 'dynamic') {
      return {
        key: mcpServerKey(
          sessionMcpSourceId(this.context.getSessionId()),
          name,
        ),
        config,
        rootsDir: cwd,
        elicitationHandler: this.buildElicitationHandler(name),
      };
    }
    if (scope === 'user') {
      // Match the startup prewarm's key so the session reuses the pooled
      // user-level connection instead of opening a second one.
      //
      // 日本語
      // 起動時の事前ウォームアップ（prewarm）と同じキーにそろえ、セッションが 2 本目の接続を開かずに
      // プール済みのユーザーレベル接続を再利用できるようにする。
      const settingsPath = realpathOrSelf(Storage.getGlobalSettingsPath());
      return {
        key: mcpServerKey(fileMcpSourceId(settingsPath), name),
        config,
        rootsDir: dirname(settingsPath),
      };
    }
    const projectPath = configPath
      ? realpathOrSelf(configPath)
      : realpathOrSelf(cwd);
    if (scope === 'flag') {
      // `--mcp-config` / the brand-prefixed `MCP_CONFIG` env var arrive with
      // the process argv, which the daemon owns per session. The same name can
      // therefore be injected with a different endpoint or credential by
      // another session, so the pool identity includes the injected config
      // instead of only the workspace. An identical injection still shares one
      // connection.
      //
      // 日本語
      // `--mcp-config` やブランド接頭辞付きの `MCP_CONFIG` 環境変数はプロセスの argv と一緒に届き、それはデーモンが
      // セッションごとに持つ。そのため同じ名前でも、別のセッションからは異なるエンドポイントや認証情報で注入されうる。
      // よってプール上の識別キーにはワークスペースだけでなく注入された設定も含める。まったく同じ注入なら 1 つの接続を共有する。
      return {
        key: mcpServerKey(
          flagMcpSourceId(projectPath, mcpConfigFingerprint(config)),
          name,
        ),
        config,
        rootsDir: configPath ? dirname(projectPath) : cwd,
      };
    }
    // project / local / untagged all root at the session's project or the
    // first disk MCP config file visible to this session.
    //
    // 日本語
    // project / local / タグ無しはいずれも、セッションのプロジェクト、またはこのセッションから見える
    // 最初のディスク上の MCP 設定ファイルをルートとする。
    return {
      key: mcpServerKey(fileMcpSourceId(projectPath), name),
      config,
      rootsDir: configPath ? dirname(projectPath) : cwd,
    };
  }

  // 【補足】ゲート（McpServerGate）に問い合わせて、このサーバーを使ってよいか判定する。
  // 許可リスト（allowList）・拒否リスト（excludeList）・権限ルール上の別名（permissionAliases）を渡す。
  private evaluateGate(
    config: MCPServerConfig,
    serverName: string,
  ): McpGateDecision {
    return this.mcpServerGate.evaluate({
      config,
      serverName,
      permissionAliases:
        this.context.getMcpServerPermissionAliases?.(serverName),
      allowList: this.context.getAllowedMcpServers() ?? [],
      excludeList: this.context.getBlockedMcpServers() ?? [],
    });
  }

  // 【補足】ゲートで拒否されたサーバーの理由を記録する（UI 表示用）。
  // `Extract<Union, { allowed: false }>` はユニオン型から「allowed が false の型」だけを取り出すユーティリティ型で、
  // 拒否の場合にしか無いフィールド（reason 等）を安全に読める。
  private recordBlock(
    id: string,
    decision: Extract<McpGateDecision, { allowed: false }>,
  ): void {
    this.blocked.set(id, {
      reason: decision.reason,
      message: gateDenyMessage(decision),
      hostPolicy: isHostPolicyDeny(decision),
    });
  }

  // 【補足】同じ名前の管理リソース（managed）サーバーが存在し、こちらを隠す（優先される）かどうか。
  private isShadowedByManaged(name: string): boolean {
    return (
      this.context
        .getManagedMcpServers?.()
        .some((resource) => resource.originalName === name) ?? false
    );
  }

  // 【補足】サーバーが有効かを判定する。管理リソースの場合は「ロックされていない かつ このセッションで無効化されている」なら無効、
  // それ以外は Config の判定 → 管理リソースの既定値の順。通常サーバーはセッション内の無効化 → Config の判定 → 既定で有効。
  isServerEnabled(name: string): boolean {
    const managed = this.context.getManagedMcpServer?.(name);
    if (managed) {
      if (
        !isManagedResourceLocked(managed) &&
        this.managedDisabled.has(`${managed.sourceId}:${name}`)
      )
        return false;
      return (
        this.context.isServerEnabled?.(name) ?? isManagedMcpEnabled(managed)
      );
    }
    if (this.disabled.has(name)) return false;
    return this.context.isServerEnabled?.(name) ?? true;
  }

  /** Only an interactive surface may start a browser/consent OAuth flow. （ブラウザ/同意画面を伴う OAuth フローを開始できるのは、対話的な画面だけ） */
  private canAuthenticateInteractively(): boolean {
    return this.context.isInteractive?.() ?? false;
  }

  // ── pool events → session registries ─────────────────────────────────────
// 【補足】ここからはプールのイベントをセッションのレジストリ（ツール一覧など）へ反映する処理。

  // 【補足】McpManager から届くイベントの受け口（initialize() で addListener 済み）。
  // このセッションが使っていないサーバーのイベントは無視する。ツール変化ならツール一覧の変化を通知し、
  // 状態変化なら「接続できた → authenticate 疑似ツールを消す」「認可が必要 → 認可フローや疑似ツールを用意する」。
  private onPoolEvent(key: McpServerKey, event: McpClientEvent): void {
    if (!this.activeKeys.has(mcpServerKeyId(key))) return;
    for (const listener of [...this.serverListeners]) {
      try {
        listener(key, event);
      } catch {
        // A host listener must not break the session's pool subscription.
      // （ホスト側のリスナーが失敗しても、セッションのプール購読を壊してはならない）
      }
    }
    switch (event.type) {
      case 'tools':
        this.notifyToolListChange();
        break;
      case 'prompts':
      case 'resources':
        break;
      case 'status':
        if (event.status === MCPServerStatus.CONNECTED) {
          this.clearAuthPseudoTool(key.name);
        } else if (event.status === MCPServerStatus.AUTH_REQUIRED) {
          this.syncAuthorizationFromPool(key, undefined, event.status);
        }
        break;
      default:
        break;
    }
    this.emitClientUpdate();
  }

  /**
   * A pooled connection can already be parked before this session registers it.
   * The event that parked it is not replayed, so activation must read the
   * current client state directly.
   *
   * 日本語
   * プール内の接続は、このセッションが登録する前から既に（認可待ちで）止まっている場合がある。
   * 止まった原因のイベントは再送されないので、有効化の際には現在のクライアント状態を直接読む必要がある。
   * 【補足】AUTH_REQUIRED の場合、ホスト仲介の認可コーディネーターが扱える設定なら registerAuthorization() で
   * ホストに認可を依頼し、そうでなければ authenticate 疑似ツールを作ってモデル（ユーザー）に認証を促す。
   */
  private syncAuthorizationFromPool(
    key: McpServerKey,
    configOverride?: MCPServerConfig,
    statusOverride?: MCPServerStatus,
  ): void {
    const client = this.mcpManager.getClient(key);
    const status = statusOverride ?? client?.getStatus();
    if (status !== MCPServerStatus.AUTH_REQUIRED) return;
    const authorizationError = client?.getAuthorizationRequiredError();
    const config =
      configOverride ?? this.entries.get(mcpServerKeyId(key))?.config;
    if (
      authorizationError &&
      config &&
      this.authorizationCoordinator?.canHandle(config)
    ) {
      this.registerAuthorization(key.name, config, authorizationError);
    } else {
      this.mintAuthPseudoTool(key, config);
    }
  }

  // 【補足】OAuth 未認証のサーバーの代わりに「authenticate」疑似ツールを作って登録する。
  // モデルやユーザーがこのツールを実行すると、再接続（＝コネクター側の OAuth フロー）を試み、
  // 成功したら疑似ツールを消して本物のツール数を返す。既に作成済み・無効化中なら何もしない。
  private mintAuthPseudoTool(
    key: McpServerKey,
    configOverride?: MCPServerConfig,
  ): void {
    if (!this.authPseudoToolsEnabled) return;
    const entry = this.entries.get(mcpServerKeyId(key));
    const config = configOverride ?? entry?.config;
    const name = key.name;
    if (!config || this.authPseudoTools.has(name)) return;
    const interactive = this.context.isInteractive?.() ?? false;
    const tool = this.createAuthPseudoTool(
      name,
      config,
      interactive,
      async () => {
        // （接続をやり直す。実際の認証フローはコネクター側が持つ）
        // Re-attempt the connection; the connector owns the actual auth flow.
        await this.mcpManager.reconnect(key, interactive);
        this.clearAuthPseudoTool(name);
        this.notifyToolListChange();
        return this.getRealToolCount(name);
      },
    );
    this.authPseudoTools.set(name, tool);
    runLogger.log(
      `[session-mcp] auth pseudo-tool registered session=${this.context.getSessionId()} server=${name} interactive=${interactive}`,
    );
    this.notifyToolListChange();
  }

  // 【補足】protected なので、製品側のサブクラスが override して独自の疑似ツールを返せる（Java の Template Method パターン）。
  /** Product hook: build the auth pseudo-tool for this server. （製品ごとの差し替えポイント: このサーバー用の auth 疑似ツールを作る） */
  protected createAuthPseudoTool(
    serverName: string,
    config: MCPServerConfig,
    interactive: boolean,
    onAuthComplete: () => Promise<number>,
  ): McpAuthTool {
    return new McpAuthTool(serverName, config, onAuthComplete, interactive);
  }

  // 【補足】指定サーバーの「本物の」ツール数（auth 疑似ツールを除く）。
  protected getRealToolCount(serverName: string): number {
    return this.getAllDiscoveredMcpTools().filter(
      (entry) => entry.serverName === serverName && entry.source !== 'auth',
    ).length;
  }

  private clearAuthPseudoTool(name: string): void {
    if (!this.authPseudoTools.delete(name)) return;
    runLogger.log(
      `[session-mcp] auth pseudo-tool cleared session=${this.context.getSessionId()} server=${name}`,
    );
    this.notifyToolListChange();
  }

  // 【補足】ツール一覧の変化と接続状態の更新をまとめて通知する。
  private publishAll(): void {
    this.notifyToolListChange();
    this.emitClientUpdate();
  }

  /**
   * Per-session elicitation wiring. Only session-owned/SDK servers receive it;
   * shared plugin/disk connections never do.
   *
   * 日本語
   * セッション単位の elicitation（サーバーからユーザーへの入力要求）の配線。受け取るのはセッション所有/SDK のサーバーだけで、
   * 共有されるプラグイン/ディスク設定の接続には決して渡さない。
   * 【補足】共有接続に特定セッションの入力ハンドラーを結び付けると、別のセッションのユーザーに入力を求めてしまうため。
   */
  private buildElicitationHandler(
    serverName: string,
  ): McpElicitationHandler | undefined {
    const host = this.elicitationHost;
    if (!host) return undefined;
    // 【補足】ハンドラーはサーバー名を束縛して、セッションの elicitationHost に処理を中継するだけ。
    return {
      request: (params, signal, progressReporter) =>
        host.request(serverName, params, signal, progressReporter),
      complete: (elicitationId: string) =>
        host.complete(serverName, elicitationId),
    };
  }

  // ── tool registration (eager / lazy) ─────────────────────────────────────
// 【補足】（ツール登録（eager / lazy）セクションの見出し。現在このセクションに中身は無い）

  // ── aggregation ──────────────────────────────────────────────────────────
// 【補足】ここからはツール等の集約（aggregation）処理: アクティブなサーバーの検出結果を集めて 1 つの一覧にする。

  /**
   * Startup diagnostics view: `active` is 0 until the server set is resolved,
   * `pending` counts active servers with a connect/discovery still in flight.
   *
   * 日本語
   * 起動時の診断用ビュー。`active` はサーバー集合が決まるまで 0 で、`pending` は接続・検出がまだ進行中の
   * アクティブなサーバーの数を数える。
   * 【補足】tools は検出済みツール数＋（有効なら）auth 疑似ツール数。
   */
  getStartupSnapshot(): SessionMcpStartupSnapshot {
    let pending = 0;
    let tools = this.authPseudoToolsEnabled ? this.authPseudoTools.size : 0;
    for (const key of this.activeKeys.values()) {
      if (this.mcpManager.getPendingDiscovery(key) !== undefined) pending += 1;
      tools += this.mcpManager.getClient(key)?.getDiscoveredTools().length ?? 0;
    }
    return { active: this.activeKeys.size, pending, tools };
  }

  // 【補足】アクティブな全サーバーの検出済みツールを LazyMcpToolEntry の配列にまとめる（このクラスのツール一覧の基本形）。
  // source は、このセッションが注入した SDK サーバーのものなら 'sdk'、それ以外は 'client'。
  getAllDiscoveredMcpTools(): readonly LazyMcpToolEntry[] {
    const out: LazyMcpToolEntry[] = [];
    for (const key of this.activeKeys.values()) {
      const client = this.mcpManager.getClient(key);
      if (!client) continue;
      const serverName = key.name;
      const sdkKey = this.sdkKeys.get(serverName);
      const source =
        sdkKey && mcpServerKeyId(sdkKey) === mcpServerKeyId(key)
          ? 'sdk'
          : 'client';
      for (const tool of client.getDiscoveredTools()) {
        out.push(toLazyEntry(serverName, tool, source));
      }
    }
    // OAuth/host-authorization authenticate pseudo-tools for servers parked in
    // AUTH_REQUIRED — surfaced through the same channel so the model reaches
    // them via mcp_list/mcp_call (CLI-specific, not standard MCP).
    //
    // 日本語
    // AUTH_REQUIRED で止まっているサーバー向けの OAuth/ホスト認可用 authenticate 疑似ツールも、同じ経路で公開する。
    // これでモデルは mcp_list/mcp_call 経由でそれらに到達できる（CLI 固有の仕組みで、標準の MCP ではない）。
    if (this.authPseudoToolsEnabled) {
      for (const [serverName, authTool] of this.authPseudoTools) {
        out.push({
          qualifiedName: authTool.name,
          serverName,
          toolName: 'authenticate',
          description: authTool.description ?? '',
          inputSchema: authTool.parameterSchema ?? {
            type: 'object',
            properties: {},
          },
          tool: authTool,
          alwaysLoad: false,
          source: 'auth',
        });
      }
    }
    return out;
  }

  /**
   * The exact catalog a session should inject. Lazy mode is resolved here;
   * callers register the returned tools and meta-tool flag without knowing
   * which mode produced them.
   *
   * 日本語
   * セッションが注入すべき正確なカタログ。遅延（lazy）モードの判定はここで済ませるので、呼び出し側は
   * どのモードで作られたかを知らずに、返されたツールとメタツールのフラグを登録すればよい。
   * 【補足】lazy モードでは alwaysLoad（常に読み込む）指定のツールだけを直接登録し、残りはメタツール経由にする。
   * includeMetaTools は現状どちらのモードでも true。
   */
  getInjectedMcpTools(): {
    readonly tools: readonly LazyMcpToolEntry[];
    readonly includeMetaTools: boolean;
  } {
    // App-only tools are not offered to the model; the app reaches them
    // through its own connection path.
    //
    // 日本語
    // アプリ専用（App-only）ツールはモデルには提示しない。アプリは自前の接続経路でそれらに到達する。
    const tools = this.getAllDiscoveredMcpTools().filter((entry) =>
      isMcpAppToolVisible(entry.tool, 'model'),
    );
    return this.appliedRegistration.mode === 'lazy'
      ? {
          tools: tools.filter((entry) => entry.alwaysLoad),
          includeMetaTools: true,
        }
      : { tools, includeMetaTools: true };
  }

  /** Updates the session-owned lazy mode and re-announces the injection set. （セッションが持つ遅延モードを更新し、注入するツール集合を改めて通知する） */
  setLazyMode(value: boolean): void {
    if (this.lazyMode === value) return;
    const previous = this.lazyMode;
    this.lazyMode = value;
    runLogger.log(
      `[session-mcp] lazy mode changed session=${this.context.getSessionId()} ${previous}->${value}`,
    );
    this.syncLazyMode();
  }

  // 【補足】メタツール（mcp_list/mcp_call）経由でのみ到達できるツールの一覧（遅延カタログ）。
  getLazyDiscoveredMcpTools(): readonly LazyMcpToolEntry[] {
    return this.modelVisibleMcpTools(true);
  }

  /** Model-visible MCP tools declared directly: the complement of the lazy catalog. （直接宣言される、モデルから見える MCP ツール。遅延カタログの補集合） */
  getDeclaredMcpToolNames(): string[] {
    return this.modelVisibleMcpTools(false).map((entry) => entry.qualifiedName);
  }

  // 【補足】モデルに見えるツールのうち、deferred=true ならメタツール経由のもの、false なら直接宣言されるものを返す。
  private modelVisibleMcpTools(deferred: boolean): LazyMcpToolEntry[] {
    const context = this.deferralContext();
    return this.getAllDiscoveredMcpTools().filter(
      (entry) =>
        isMcpAppToolVisible(entry.tool, 'model') &&
        this.isReachedThroughMetaTools(entry, context) === deferred,
    );
  }

  // 【補足】修飾名（mcp__server__tool）で検出済みツールを探す。見つからなければ undefined。
  getDiscoveredMcpToolByQualifiedName(
    qualifiedName: string,
  ): LazyMcpToolEntry | undefined {
    return this.getAllDiscoveredMcpTools().find(
      (e) => e.qualifiedName === qualifiedName,
    );
  }

  // 【補足】修飾名で探し、それがモデルから見え、かつメタツール経由で到達する（遅延）ツールである場合だけ返す。
  // mcp_call が「直接宣言されているツール」を呼べないようにするためと思われる【推測】。
  getLazyDiscoveredMcpToolByQualifiedName(
    qualifiedName: string,
  ): LazyMcpToolEntry | undefined {
    const entry = this.getDiscoveredMcpToolByQualifiedName(qualifiedName);
    return entry &&
      isMcpAppToolVisible(entry.tool, 'model') &&
      this.isReachedThroughMetaTools(entry)
      ? entry
      : undefined;
  }

  // 【補足】そのツールがメタツール経由で到達するか（＝直接登録されないか）を判定する。
  // - mode が 'full'（全ツール登録。CodeMode 使用時など）: codeMode.deferredTools のパターン等で遅延指定されたものだけ
  // - mode が 'lazy': alwaysLoad でないものはすべて遅延
  // `context = this.deferralContext()` は引数の既定値で、呼び出しごとに評価される（Java のオーバーロードの代わり）。
  private isReachedThroughMetaTools(
    entry: LazyMcpToolEntry,
    context = this.deferralContext(),
  ): boolean {
    return this.appliedRegistration.mode === 'full'
      ? isDeferredMcpTool(entry.tool, context)
      : !entry.alwaysLoad;
  }

  // 【補足】遅延判定の材料: 設定 codeMode.deferredTools のパターンと、MCP を CodeMode 経由で呼ぶかどうか。
  private deferralContext() {
    return {
      patterns: readDeferredToolPatterns(this.context.getSetting?.('codeMode')),
      mcpViaCodeMode: this.appliedRegistration.mcpViaCodeMode,
    };
  }

  // 【補足】現在の CodeMode 設定と lazyMode から、ツールの登録方式（lazy / full）を決める（tools/tool-exposure.ts）。
  private registration(): McpRegistration {
    return resolveMcpRegistration(
      this.context.getCodeModeExposure?.(),
      this.lazyMode,
    );
  }

  // ── session-facing catalog access ────────────────────────────────────────
// 【補足】ここからはセッション（Config やツール実装）向けのカタログ参照・呼び出し API。

  // 【補足】アクティブな全サーバーの検出済みツール（DiscoveredMCPTool）を集めて返し、ツール一覧の変化も通知する。
  async discoverTools(): Promise<readonly DiscoveredMCPTool[]> {
    const startedAt = Date.now();
    const tools: DiscoveredMCPTool[] = [];
    for (const key of this.activeKeys.values()) {
      const client = this.mcpManager.getClient(key);
      if (client) tools.push(...client.getDiscoveredTools());
    }
    this.notifyToolListChange();
    runLogger.log(
      `[session-mcp] tools read session=${this.context.getSessionId()} count=${tools.length} durationMs=${Date.now() - startedAt}`,
    );
    return tools;
  }

  // 【補足】指定サーバーのプロンプトを取得する。サーバー名が未知なら requireKey() が例外を投げる。
  async getPrompt(
    serverName: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<GetPromptResult> {
    return this.mcpManager.getPrompt(this.requireKey(serverName), name, args);
  }

  /** One page of a server's resource catalog, cursor passed through. （サーバーのリソースカタログの 1 ページ分。カーソルはそのまま渡す） */
  async listResources(
    serverName: string,
    cursor?: string,
  ): Promise<ListResourcesResult> {
    const client = this.getClientByName(serverName);
    if (!client) throw new Error(`Unknown MCP server '${serverName}'`);
    return client.listResourcesPage(cursor);
  }

  // 【補足】リソースの中身を読む。セッションの `_meta` を付け、AbortSignal で中断できる。
  async readResource(
    serverName: string,
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadResourceResult> {
    return this.mcpManager.readResource(this.requireKey(serverName), uri, {
      requestMeta: this.requestMeta,
      signal: options?.signal,
    });
  }

  /** Calls a tool on one active server, with the raw MCP result. （アクティブなサーバー 1 つでツールを呼び、MCP の生の結果を返す） */
  async callTool(
    serverName: string,
    params: CallToolParams,
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<McpCallToolResult> {
    const client = this.getClientByName(serverName);
    if (!client) throw new Error(`Unknown MCP server '${serverName}'`);
    return client.callMcpTool(params, {
      ...options,
      requestMeta: this.requestMeta,
    });
  }

  /** Replaces this session's request `_meta` snapshot. （このセッションのリクエスト用 `_meta` のスナップショットを置き換える） */
  setRequestMeta(meta: Record<string, unknown> | undefined): void {
    // 【補足】空オブジェクトは「指定なし」として undefined に正規化し、プール側にも反映する（プール経由の呼び出しにも付くように）。
    this.requestMeta = meta && Object.keys(meta).length > 0 ? meta : undefined;
    this.mcpManager.setSessionRequestMeta(
      this.context.getSessionId(),
      this.requestMeta,
    );
  }

  /**
   * Raw initialize result for a connected server, or null while unknown.
   * Product layers read standard fields and any future additions from `raw`.
   *
   * 日本語
   * 接続済みサーバーの initialize の生の結果。まだ分からない間は null。
   * 製品側のレイヤーは標準フィールドや将来追加されるフィールドを `raw` から読む。
   */
  getServerInfo(serverName: string): {
    readonly source: 'initialize' | 'discover';
    readonly capabilities: Record<string, unknown>;
    readonly raw: Record<string, unknown>;
  } | null {
    const client = this.getClientByName(serverName);
    if (!client || !client.isConnected()) return null;
    const info = client.getServerInfo();
    return info
      ? {
          source: info.source,
          capabilities: info.capabilities as Record<string, unknown>,
          raw: info.raw,
        }
      : null;
  }

  /** Full discovered tool definitions for one known server. （既知のサーバー 1 つ分の、検出済みツール定義の全体） */
  getServerTools(serverName: string): {
    readonly serverName: string;
    readonly tools: ReadonlyArray<{
      readonly qualifiedName: string;
      readonly definition: Record<string, unknown>;
    }>;
  } | null {
    if (!this.keysByName.has(serverName)) return null;
    const tools = this.getAllDiscoveredMcpTools()
      .filter(
        (entry) => entry.serverName === serverName && entry.source !== 'auth',
      )
      // 【補足】`'definition' in entry.tool` で、ツールが definition を持つ型（DiscoveredMCPTool）かを判別している。
      .map((entry) => ({
        qualifiedName: entry.qualifiedName,
        definition:
          'definition' in entry.tool ? (entry.tool.definition ?? {}) : {},
      }));
    return { serverName, tools };
  }

  /** Prompts discovered for one active server. （アクティブなサーバー 1 つで検出されたプロンプト） */
  getPromptsByServer(serverName: string): readonly DiscoveredMCPPrompt[] {
    const key = this.keysByName.get(serverName);
    const prompts = key
      ? (this.mcpManager.getClient(key)?.getDiscoveredPrompts() ?? [])
      : [];
    runLogger.debug(
      `[session-mcp] prompts read session=${this.context.getSessionId()} server=${serverName} count=${prompts.length}`,
    );
    return prompts;
  }

  /** Resources discovered across this session's active servers. （このセッションのアクティブなサーバー全体で検出されたリソース） */
  getResources(): readonly McpResourceEntry[] {
    const out: McpResourceEntry[] = [];
    for (const key of this.activeKeys.values()) {
      const client = this.mcpManager.getClient(key);
      if (!client) continue;
      for (const resource of client.getDiscoveredResources()) {
        out.push({ ...resource, serverName: key.name });
      }
    }
    runLogger.debug(
      `[session-mcp] resources read session=${this.context.getSessionId()} count=${out.length}`,
    );
    return out;
  }

  /** Find a resource by its `serverName:uri` identifier. （`serverName:uri` 形式の識別子でリソースを探す） */
  findResourceByUri(identifier: string): McpResourceEntry | undefined {
    // 【補足】最初の `:` でサーバー名と URI に分ける（URI 自体に `:` が含まれても OK。例: "fs:file:///a.txt" → "fs" と "file:///a.txt"）。
    const colonIndex = identifier.indexOf(':');
    if (colonIndex <= 0) return undefined;
    const serverName = identifier.substring(0, colonIndex);
    const uri = identifier.substring(colonIndex + 1);
    const found = this.getResources().find(
      (resource) => resource.serverName === serverName && resource.uri === uri,
    );
    runLogger.debug(
      `[session-mcp] resource lookup session=${this.context.getSessionId()} server=${serverName} uri=${uri} found=${found !== undefined}`,
    );
    return found;
  }

  // ── status / enable-disable ──────────────────────────────────────────────
// 【補足】ここからはサーバー状態の取得と有効/無効の切り替え。

  // 【補足】このセッションが把握している全サーバー（拒否・無効のものも含む）の表示用ビューを返す。/mcp 一覧などの UI 用。
  // アクティブでないサーバーは状態を DISCONNECTED として扱う。
  listMcpServers(): McpServerView[] {
    const views: McpServerView[] = [];
    for (const [id, entry] of this.entries) {
      const block = this.blocked.get(id);
      const active = this.activeKeys.has(id);
      views.push({
        key: entry.key,
        name: entry.key.name,
        config: entry.config,
        status: active
          ? this.mcpManager.getStatus(entry.key)
          : MCPServerStatus.DISCONNECTED,
        allowed: active,
        ...(block ? { denyMessage: block.message } : {}),
        hostPolicyBlocked: block?.hostPolicy ?? false,
      });
    }
    return views;
  }

  // 【補足】サーバーの接続状態。このセッションで使っていないサーバーは常に DISCONNECTED。
  getServerStatus(name: string): MCPServerStatus {
    const key = this.keysByName.get(name);
    if (!key || !this.activeKeys.has(mcpServerKeyId(key))) {
      return MCPServerStatus.DISCONNECTED;
    }
    return this.mcpManager.getStatus(key);
  }

  // 【補足】そのサーバーをこのセッションで使えるか（ゲート通過・有効化済みでアクティブか）。
  canUseMcpServer(name: string): boolean {
    const key = this.keysByName.get(name);
    return key !== undefined && this.activeKeys.has(mcpServerKeyId(key));
  }

  getMcpServerDenyMessage(name: string): string | undefined {
    const key = this.keysByName.get(name);
    if (!key) return undefined;
    return this.blocked.get(mcpServerKeyId(key))?.message;
  }

  isMcpServerBlockedByHostPolicy(name: string): boolean {
    const key = this.keysByName.get(name);
    if (!key) return false;
    return this.blocked.get(mcpServerKeyId(key))?.hostPolicy ?? false;
  }

  // 【補足】ユーザー操作でサーバーを無効化し、reload でプール登録から外す。
  // 組織が必須にしている（ロックされた）管理リソースのサーバーは無効化できず例外になる。
  async disableMcpServer(name: string): Promise<void> {
    runLogger.log(
      `[session-mcp] server disable session=${this.context.getSessionId()} name=${name}`,
    );
    const managed = this.context.getManagedMcpServer?.(name);
    if (managed) {
      if (isManagedResourceLocked(managed))
        throw new Error(
          'This MCP server is required by your organization and cannot be disabled.',
        );
      this.managedDisabled.add(`${managed.sourceId}:${name}`);
    } else this.disabled.add(name);
    await this.reloadMcpServers();
  }

  // 【補足】無効化を取り消し、reload で再びプールへ登録する。
  async enableMcpServer(name: string): Promise<void> {
    runLogger.log(
      `[session-mcp] server enable session=${this.context.getSessionId()} name=${name}`,
    );
    const managed = this.context.getManagedMcpServer?.(name);
    if (managed) this.managedDisabled.delete(`${managed.sourceId}:${name}`);
    else this.disabled.delete(name);
    await this.reloadMcpServers();
  }

  // ── consumer-facing catalog / status API ─────────────────────────────────
// 【補足】ここからは利用者（UI・CLI コマンド・プロンプト生成など）向けのカタログ／状態取得 API。

  getMcpServers(): Record<string, MCPServerConfig> {
    const out: Record<string, MCPServerConfig> = {};
    for (const entry of this.entries.values())
      out[entry.key.name] = entry.config;
    return out;
  }

  getClientByName(name: string): McpClient | undefined {
    const key = this.keysByName.get(name);
    return key ? this.mcpManager.getClient(key) : undefined;
  }

  getClient(name: string): McpClient | undefined {
    return this.getClientByName(name);
  }

  getMcpServerCount(): number {
    return this.entries.size;
  }

  // 【補足】接続済みサーバーが initialize で返した instructions（モデル向けの使い方説明）を連結した文字列。
  // システムプロンプトに組み込まれる【推測】。
  getMcpInstructions(): string {
    return this.getConnectedServerInstructions()
      .map((entry) => entry.instructions)
      .join('\n\n');
  }

  getConnectedServerInstructions(): Array<{
    serverName: string;
    instructions: string;
  }> {
    const out: Array<{ serverName: string; instructions: string }> = [];
    for (const key of this.activeKeys.values()) {
      const client = this.mcpManager.getClient(key);
      const instructions = client?.getInstructions();
      if (client?.isConnected() && instructions) {
        out.push({ serverName: key.name, instructions });
      }
    }
    return out;
  }

  getDiscoveryState(): MCPDiscoveryState {
    return this.discoveryState;
  }

  // 【補足】OAuth 等の認証待ち（AUTH_REQUIRED）になっているアクティブなサーバーの名前一覧。
  getNeedsAuthServerNames(): string[] {
    const out: string[] = [];
    for (const key of this.activeKeys.values()) {
      if (this.mcpManager.getStatus(key) === MCPServerStatus.AUTH_REQUIRED) {
        out.push(key.name);
      }
    }
    return out;
  }

  getNeedsAuthServerCount(): number {
    return this.getNeedsAuthServerNames().length;
  }

  // 【補足】ゲートで拒否されたサーバーの一覧（プラグイン由来ならプラグイン名も）。
  getBlockedMcpServers(): Array<{ name: string; pluginName: string }> {
    const out: Array<{ name: string; pluginName: string }> = [];
    for (const id of this.blocked.keys()) {
      const entry = this.entries.get(id);
      if (!entry) continue;
      out.push({
        name: entry.key.name,
        pluginName: entry.config.plugin?.name ?? '',
      });
    }
    return out;
  }

  // 【補足】サーバーの直近のエラーメッセージ。記録済みのエラーが無ければ、ツール検出時のエラーを返す。
  getLastError(name: string): string | undefined {
    const recorded = this.lastErrors.get(name);
    if (recorded) return recorded;
    // A failed tools/list leaves the server connected with an empty catalog;
    // report that reason instead of a clean server with no tools.
    //
    // 日本語
    // tools/list が失敗すると、サーバーは接続済みのままカタログが空になる。ツールの無い正常なサーバーに見せず、その理由を報告する。
    const discoveryError = this.getClientByName(name)?.getToolDiscoveryError();
    return discoveryError === undefined
      ? undefined
      : getMcpErrorMessage(discoveryError);
  }

  // 【補足】直近の接続エラーが「設定の誤り」（McpConfigurationError）であれば返す。
  getMcpServerConfigurationError(
    name: string,
  ): McpConfigurationError | undefined {
    const key = this.keysByName.get(name);
    const err = key
      ? this.mcpManager.getClient(key)?.getLastConnectError()
      : undefined;
    return err instanceof McpConfigurationError ? err : undefined;
  }

  getMcpConfigurationErrorCount(): number {
    let count = 0;
    for (const key of this.activeKeys.values()) {
      if (
        this.getMcpServerConfigurationError(key.name) &&
        !this.isMcpServerBlockedByHostPolicy(key.name)
      ) {
        count += 1;
      }
    }
    return count;
  }

  // 【補足】MCP 関連の診断メッセージをユーザーへ通知する（coreEvents.emitFeedback 経由で UI に出る）。
  emitDiagnostic(
    severity: 'info' | 'warning' | 'error',
    message: string,
    error?: unknown,
    _serverName?: string,
  ): void {
    // Info-level MCP chatter is suppressed until the user actually interacts with
    // MCP, matching the old manager's "verbose after first interaction" behavior.
    //
    // 日本語
    // info レベルの MCP の細かい通知は、ユーザーが実際に MCP を操作するまで抑制する。
    // 旧マネージャーの「最初の操作以降は詳細に出す」動作に合わせたもの。
    if (severity === 'info' && !this.userInteracted) return;
    coreEvents.emitFeedback(severity, message, error);
  }

  setUserInteractedWithMcp(): void {
    this.userInteracted = true;
  }

  // 【補足】実際に適用中の登録方式が lazy かどうか（CodeMode 使用時は lazyMode 設定に関係なく full になる）。
  peekLazyMode(): boolean {
    return this.appliedRegistration.mode === 'lazy';
  }

  // 【補足】lazyMode や CodeMode 設定の変化を、実際の登録方式へ反映する。変化があればツールスキーマのキャッシュを
  // 無効化してツール一覧の変化を通知し、モデルへ渡すツール定義を作り直させる。
  syncLazyMode(): void {
    const next = this.registration();
    if (
      next.mode === this.appliedRegistration.mode &&
      next.mcpViaCodeMode === this.appliedRegistration.mcpViaCodeMode
    )
      return;
    this.appliedRegistration = next;
    this.context.getToolRegistry()?.invalidateSchemaCache?.();
    this.notifyToolListChange();
  }

  peekAppliedRegistration(): McpRegistration {
    return this.appliedRegistration;
  }

  // 【補足】外部向けの登録モード: lazy、遅延ツールがあれば deferred、それ以外は eager。
  peekRegistrationMode(): McpRegistrationMode {
    if (this.peekLazyMode()) return 'lazy';
    return this.getLazyDiscoveredMcpTools().length ? 'deferred' : 'eager';
  }

  // 【補足】servers を省略すると検出中の全サーバーを待つ。名前は正規化（normalizeMcpSegment → namespaceKey）してから比較するので、
  // 表記ゆれ（非 ASCII 名など）があっても一致する。個々の失敗は無視し、完了（成功/失敗）だけを待つ。
  /** Wait only for the requested servers, including startup preparation. （指定されたサーバーの検出完了だけを待つ。起動時の準備処理も含む） */
  async whenDiscovered(servers?: readonly string[]): Promise<void> {
    await this.discoveryPreparation?.catch(() => {});
    const key = (name: string) => namespaceKey(normalizeMcpSegment(name));
    const wanted = servers && new Set(servers.map(key));
    await Promise.all(
      [...this.serverDiscoveries.values()]
        .filter((entry) => !wanted || wanted.has(key(entry.name)))
        .map((entry) => entry.pending.catch(() => {})),
    );
  }

  // 【補足】遅延モード用に、サーバーごとの「遅延ツール名一覧＋説明＋instructions」をまとめたスナップショットを作る。
  // mcp_list メタツールがモデルに見せる一覧の元になる（tools/mcp-lazy/tool-list-text.ts）。
  getLazyMcpServerSnapshot(): LazyMcpServerSnapshot[] | null {
    const byServer = new Map<string, LazyMcpServerSnapshot>();
    for (const entry of this.getLazyDiscoveredMcpTools()) {
      let snap = byServer.get(entry.serverName);
      if (!snap) {
        snap = { serverName: entry.serverName, toolNames: [] };
        byServer.set(entry.serverName, snap);
      }
      snap.toolNames.push(entry.qualifiedName);
    }
    for (const key of this.activeKeys.values()) {
      const client = this.mcpManager.getClient(key);
      if (!client) continue;
      const snap = byServer.get(key.name);
      if (!snap) continue;
      const description = client.getServerConfig().description;
      if (description) snap.description = description;
      const instructions = client.getInstructions();
      if (instructions) snap.instructions = instructions;
    }
    return [...byServer.values()];
  }

  // 【補足】mcp_call で遅延ツールを実行する直前の準備。手順:
  //   1. このセッションでそのサーバーが使えるかを確認（ゲートで拒否なら理由付きで例外）
  //   2. 通常のクライアント由来ツールなら、切れた接続の回復（recoverConnection）を試みる
  //   3. 回復中にクライアントが入れ替わった、ツールが消えた、ツールの契約（説明・入力スキーマ）が変わった場合は
  //      例外を投げ、モデルに mcp_get で定義を取り直させる（古い定義のまま誤った引数で呼ぶのを防ぐ）
  // signal.throwIfAborted() はユーザーが中断していたら即座に例外を投げる。
  async prepareLazyMcpTool(
    entry: LazyMcpToolEntry,
    signal: AbortSignal,
  ): Promise<LazyMcpToolEntry> {
    if (!this.canUseMcpServer(entry.serverName)) {
      throw new Error(
        this.getMcpServerDenyMessage(entry.serverName) ??
          MCP_POLICY_BLOCKED_MESSAGE,
      );
    }
    signal.throwIfAborted();
    if (entry.source !== 'client') return entry;
    const client = this.getClientByName(entry.serverName);
    if (!client) {
      throw new Error(
        `MCP server '${entry.serverName}' is no longer available.`,
      );
    }
    const previous = lazyToolContract(entry);
    await client.recoverConnection(signal);
    signal.throwIfAborted();
    if (this.getClientByName(entry.serverName) !== client) {
      throw new Error(
        `MCP server '${entry.serverName}' changed during recovery. Call mcp_get before retrying.`,
      );
    }
    const current = this.getLazyDiscoveredMcpToolByQualifiedName(
      entry.qualifiedName,
    );
    if (!current) {
      throw new Error(
        `MCP tool '${entry.qualifiedName}' is no longer available after recovery.`,
      );
    }
    if (
      current.tool !== entry.tool &&
      !isDeepStrictEqual(previous, lazyToolContract(current))
    ) {
      throw new Error(
        `MCP tool '${entry.qualifiedName}' changed during recovery. Call mcp_get and request the tool again.`,
      );
    }
    return current;
  }

  // 【補足】このセッションのアクティブなサーバーをすべて再接続し、その後 reload でサーバー集合を作り直す（/mcp restart 等から）。
  async restart(): Promise<void> {
    const startedAt = Date.now();
    // A just-approved project server can be active twice: the session-owned copy
    // adopted when it was approved, plus its configured entry once the settings
    // are re-read. Reconnecting both dials the same endpoint twice, and a
    // hanging server then pays its connect timeout twice.
    //
    // 日本語
    // 承認されたばかりのプロジェクトサーバーは 2 つアクティブになりうる。承認時に取り込まれたセッション所有のコピーと、
    // 設定を読み直した後の設定由来のエントリだ。両方を再接続すると同じエンドポイントに 2 回接続し、
    // 応答しないサーバーでは接続タイムアウトを 2 回待つことになる。
    // 【補足】そこで、同名の設定由来サーバーがあるセッション所有のコピーは再接続対象から外す。
    const configuredNames = new Set(
      [...this.activeKeys.values()]
        .filter((key) => !isSessionMcpSource(key.source))
        .map((key) => key.name),
    );
    const restartKeys = [...this.activeKeys.values()].filter(
      (key) =>
        !isSessionMcpSource(key.source) || !configuredNames.has(key.name),
    );
    runLogger.log(
      `[session-mcp] restart started session=${this.context.getSessionId()} servers=${restartKeys.length}`,
    );
    await Promise.all(
      restartKeys.map((key) =>
        this.mcpManager.reconnect(key, this.canAuthenticateInteractively()),
      ),
    );
    await this.reloadMcpServers();
    runLogger.log(
      `[session-mcp] restart completed session=${this.context.getSessionId()} servers=${restartKeys.length} durationMs=${Date.now() - startedAt}`,
    );
  }

  // 【補足】1 つのサーバーだけを再接続する。preserveAuthorization が無ければ、そのサーバーの認可状態（ホスト仲介の結果など）を
  // 先に無効化してから再接続する。throwOnFailure が true なら未知のサーバー名で例外を投げる。
  async restartServer(
    name: string,
    throwOnFailure = false,
    opts?: { preserveAuthorization?: boolean },
  ): Promise<void> {
    const key = this.keysByName.get(name);
    if (!key) {
      if (throwOnFailure) throw new Error(`Unknown MCP server '${name}'`);
      return;
    }
    const startedAt = Date.now();
    runLogger.log(
      `[session-mcp] server restart session=${this.context.getSessionId()} name=${name} preserveAuthorization=${opts?.preserveAuthorization === true}`,
    );
    if (!opts?.preserveAuthorization) this.invalidateServerAuthorization(name);
    await this.mcpManager.reconnect(key, this.canAuthenticateInteractively());
    this.notifyToolListChange();
    runLogger.log(
      `[session-mcp] server restart completed session=${this.context.getSessionId()} name=${name} status=${this.mcpManager.getStatus(key)} durationMs=${Date.now() - startedAt}`,
    );
  }

  // ── SDK-hosted servers (session-injected standard pooled clients) ────────
// 【補足】ここからは SDK ホスト型サーバー（SDK 利用者のプロセス内で動き、メッセージを sendMcpMessage で中継する）の登録処理。
// セッションが注入するが、接続自体は通常どおりプールのクライアントとして扱われる。

  async registerSdkMcpClients(
    serverNames: readonly string[],
    sendMcpMessage: SendMcpMessageCallback,
    toolOverridesByServer?: Record<
      string,
      Record<string, McpToolRuntimeOverride>
    >,
    /** Runtime-only overrides merged onto the server config; never persisted. （実行時だけの上書き設定。サーバー設定にマージされるが永続化はされない） */
    configOverridesByServer?: Record<string, Record<string, unknown>>,
  ): Promise<{
    connectedServers: string[];
    failedServers: string[];
    blockedServers: string[];
  }> {
    // 【補足】`enterprise_` で始まる名前は組織の管理リソース用に予約されており、SDK からは登録できない。
    if (serverNames.some((name) => name.startsWith('enterprise_')))
      throw new Error(
        'The enterprise_ MCP namespace is reserved for managed resources.',
      );
    const startedAt = Date.now();
    runLogger.log(
      `[session-mcp] sdk register started session=${this.context.getSessionId()} servers=${serverNames.length} names=${serverNames.join(',')}`,
    );
    const rootsDir = this.context.getTargetDir();
    const admitted: McpServerRegistration[] = [];
    const admittedNames: string[] = [];
    const blockedNames: string[] = [];
    // 【補足】サーバーごとに: 設定を作る → セッション専用キーを作る → 所有エントリとして記録 →（管理リソースに隠されなければ）
    // エントリとして取り込み → ゲート判定 → 許可されたものだけアクティブにして登録対象へ。
    // 隠された/拒否されたものも ownedEntries には残るので、後で状況が変われば reload 時に復活できる。
    for (const name of serverNames) {
      const config = Object.assign(
        createSdkMcpServerConfig(toolOverridesByServer?.[name]),
        configOverridesByServer?.[name] ?? {},
      ) as MCPServerConfig;
      const key = mcpServerKey(
        sessionMcpSourceId(this.context.getSessionId()),
        name,
      );
      const elicitationHandler = this.buildElicitationHandler(name);
      const registration: McpServerRegistration = {
        key,
        config,
        rootsDir,
        sdkBridge: sendMcpMessage,
        ...(elicitationHandler ? { elicitationHandler } : {}),
      };
      const id = mcpServerKeyId(key);
      this.sdkKeys.set(name, key);
      this.ownedEntries.set(id, registration);
      if (this.isShadowedByManaged(name)) continue;
      this.adoptEntry(registration);
      const decision = this.evaluateGate(config, name);
      if (!decision.allowed) {
        this.recordBlock(id, decision);
        blockedNames.push(name);
        runLogger.log(
          `[session-mcp] server blocked name=${name} reason=${decision.reason} hostPolicy=${isHostPolicyDeny(decision)}`,
        );
        continue;
      }
      this.activeKeys.set(id, key);
      admitted.push(registration);
      admittedNames.push(name);
    }
    if (admitted.length > 0) {
      await this.registerWithPool('sdk', admitted);
    }
    // 【補足】登録後の状態を見て、接続できたサーバーと失敗したサーバーに振り分けて返す。
    const connectedServers: string[] = [];
    const failedServers: string[] = [];
    for (const name of admittedNames) {
      const key = this.sdkKeys.get(name)!;
      if (this.mcpManager.getStatus(key) === MCPServerStatus.CONNECTED) {
        connectedServers.push(name);
      } else {
        failedServers.push(name);
      }
    }
    this.publishAll();
    runLogger.log(
      `[session-mcp] sdk register completed session=${this.context.getSessionId()} connected=${connectedServers.length} failed=${failedServers.length} blocked=${blockedNames.length} durationMs=${Date.now() - startedAt}`,
    );
    return { connectedServers, failedServers, blockedServers: blockedNames };
  }

  // 【補足】SDK サーバーの登録を解除する（dropEntry でエントリを外し、プールからも登録解除する）。
  async unregisterSdkMcpClient(name: string): Promise<void> {
    const key = this.sdkKeys.get(name);
    if (!key) return;
    const startedAt = Date.now();
    this.sdkKeys.delete(name);
    await this.dropEntry(key);
    runLogger.log(
      `[session-mcp] sdk unregister completed session=${this.context.getSessionId()} name=${name} durationMs=${Date.now() - startedAt}`,
    );
  }

  // 【補足】指定名の SDK サーバーが登録済みで、かつ接続中かどうか。
  hasSdkClient(name: string): boolean {
    const key = this.sdkKeys.get(name);
    return (
      key !== undefined &&
      this.mcpManager.getClient(key)?.isConnected() === true
    );
  }

  // ── plugin servers (standard pooled clients, source=plugin:<id>~<digest>) ──
// 【補足】ここからはプラグインが提供するサーバーの開始・停止処理。ソース ID は plugin:<プラグインID>~<ダイジェスト>。

  // 【補足】プラグインのサーバー群を開始する。流れは SDK サーバーと同様（所有エントリ記録 → 取り込み → ゲート判定 → プール登録）。
  // waitForConnections が false のときは接続完了を待たずに戻る（失敗はログに出すだけ）。プラグインの起動で全体を待たせないため。
  async startPlugin(
    owner: McpPluginOwner,
    options?: { readonly waitForConnections?: boolean },
  ): Promise<void> {
    const startedAt = Date.now();
    const servers = owner.mcpServers ?? {};
    if (Object.keys(servers).some((name) => name.startsWith('enterprise_'))) {
      throw new Error(
        'The enterprise_ MCP namespace is reserved for managed resources.',
      );
    }
    runLogger.log(
      `[session-mcp] plugin start session=${this.context.getSessionId()} plugin=${owner.id} servers=${Object.keys(servers).length} names=${Object.keys(servers).join(',')}`,
    );
    const regs = pluginMcpRegistrations(owner, this.context.getTargetDir());
    const admitted: McpServerRegistration[] = [];
    for (const reg of regs) {
      this.ownedEntries.set(mcpServerKeyId(reg.key), reg);
      if (this.isShadowedByManaged(reg.key.name)) continue;
      this.adoptEntry(reg);
      const id = mcpServerKeyId(reg.key);
      const decision = this.evaluateGate(reg.config, reg.key.name);
      if (decision.allowed) {
        this.activeKeys.set(id, reg.key);
        admitted.push(reg);
      } else {
        this.recordBlock(id, decision);
        runLogger.log(
          `[session-mcp] server blocked name=${reg.key.name} reason=${decision.reason} hostPolicy=${isHostPolicyDeny(decision)}`,
        );
      }
    }
    // 【補足】stopPlugin() で後片付けできるよう、プラグイン ID → サーバーキー ID の一覧を記録する（拒否されたものも含む）。
    this.pluginKeys.set(
      owner.id,
      regs.map((reg) => mcpServerKeyId(reg.key)),
    );
    if (admitted.length > 0) {
      const registration = this.registerWithPool('plugin', admitted);
      if (options?.waitForConnections === false) {
        void registration.catch((error: unknown) => {
          runLogger.warn(
            `[session-mcp] plugin registration failed session=${this.context.getSessionId()} plugin=${owner.id}`,
            error,
          );
        });
      } else {
        await registration;
      }
    }
    this.publishAll();
    runLogger.log(
      `[session-mcp] plugin start completed session=${this.context.getSessionId()} plugin=${owner.id} servers=${regs.length} durationMs=${Date.now() - startedAt}`,
    );
  }

  // 【補足】startPlugin() で開始したプラグインのサーバーをすべて外す。
  async stopPlugin(owner: McpPluginOwner): Promise<void> {
    const keyIds = this.pluginKeys.get(owner.id);
    if (!keyIds) return;
    const startedAt = Date.now();
    runLogger.log(
      `[session-mcp] plugin stop started session=${this.context.getSessionId()} plugin=${owner.id} servers=${keyIds.length}`,
    );
    this.pluginKeys.delete(owner.id);
    for (const id of keyIds) {
      const entry = this.ownedEntries.get(id) ?? this.entries.get(id);
      if (entry) await this.dropEntry(entry.key);
    }
    runLogger.log(
      `[session-mcp] plugin stop completed session=${this.context.getSessionId()} plugin=${owner.id} servers=${keyIds.length} durationMs=${Date.now() - startedAt}`,
    );
  }

  // 【補足】authenticate 疑似ツールの有効/無効を切り替える。無効化時は既存の疑似ツールをすべて消し、ツール一覧の変化を通知する
  // （ホストが認可を担う場合など。initialize() 参照）。
  setAuthPseudoToolsEnabled(enabled: boolean): void {
    this.authPseudoToolsEnabled = enabled;
    if (enabled) return;
    this.authPseudoTools.clear();
    this.notifyToolListChange();
  }

  /**
   * Ad-hoc server (e.g. an agent's inline frontmatter server, or a just-approved
   * project server). Registers it with the pool and, when `registries` is given,
   * publishes its catalog there (subagent registries) instead of the session's
   * main registries.
   *
   * 日本語
   * 臨時のサーバー（例: エージェント定義の frontmatter にインラインで書かれたサーバーや、承認されたばかりの
   * プロジェクトサーバー）。プールに登録し、`registries` が与えられた場合は、セッションのメインレジストリではなく
   * そちら（サブエージェント用レジストリ）にカタログを公開する。
   * 【注意: 実装との差異】現在のシグネチャに `registries` 引数は無く、カタログの公開は呼び出し側が getServerCatalog() で行う。
   * 【補足】キーはセッション専用（sessionMcpSourceId）なので、このセッション内だけで使われる。
   * 失敗時は throwOnFailure が true なら例外、そうでなければ lastErrors に記録してログを出すだけ。
   */
  async maybeDiscoverMcpServer(
    name: string,
    config: MCPServerConfig,
    throwOnFailure = false,
  ): Promise<void> {
    if (name.startsWith('enterprise_')) {
      throw new Error(
        'The enterprise_ MCP namespace is reserved for managed resources.',
      );
    }
    if (this.isShadowedByManaged(name)) return;
    const startedAt = Date.now();
    const rootsDir = this.context.getTargetDir();
    // Agent-inline servers are owned by this session, so they keep elicitation
    // and must not collide with a same-named disk/plugin server.
    //
    // 日本語
    // エージェントのインラインサーバーはこのセッションが所有するので、elicitation を保持し、
    // 同名のディスク設定/プラグインのサーバーと衝突してはならない。
    const key = mcpServerKey(
      sessionMcpSourceId(this.context.getSessionId()),
      name,
    );
    runLogger.log(
      `[session-mcp] dynamic register started session=${this.context.getSessionId()} name=${name} transport=${config.type ?? (config.command ? 'stdio' : 'http')}`,
    );
    try {
      const elicitationHandler = this.buildElicitationHandler(name);
      await this.registerWithPool('dynamic', [
        { key, config, rootsDir, elicitationHandler },
      ]);
      this.adoptEntry({ key, config, rootsDir, elicitationHandler });
      this.activeKeys.set(mcpServerKeyId(key), key);
      this.notifyToolListChange();
      runLogger.log(
        `[session-mcp] dynamic register completed session=${this.context.getSessionId()} name=${name} status=${this.mcpManager.getStatus(key)} durationMs=${Date.now() - startedAt}`,
      );
    } catch (error) {
      if (throwOnFailure) throw error;
      this.lastErrors.set(name, String(error));
      runLogger.warn(
        `[session-mcp] dynamic register failed session=${this.context.getSessionId()} name=${name} durationMs=${Date.now() - startedAt}`,
        error,
      );
    }
  }

  /** The catalog a caller can publish into its own (e.g. subagent) registries. （呼び出し側が自前の（例: サブエージェントの）レジストリに公開できるカタログ） */
  getServerCatalog(name: string):
    | {
        tools: readonly DiscoveredMCPTool[];
        prompts: readonly DiscoveredMCPPrompt[];
        resources: readonly Resource[];
      }
    | undefined {
    const key = this.keysByName.get(name);
    const client = key ? this.mcpManager.getClient(key) : undefined;
    if (!client) return undefined;
    const tools = client.getDiscoveredTools();
    const prompts = client.getDiscoveredPrompts();
    const resources = client.getDiscoveredResources();
    runLogger.debug(
      `[session-mcp] server catalog read session=${this.context.getSessionId()} server=${name} tools=${tools.length} prompts=${prompts.length} resources=${resources.length}`,
    );
    return {
      tools,
      prompts,
      resources,
    };
  }

  // ── compatibility surface for the session MCP wiring ─────────────────────
// 【補足】ここからはセッションの MCP 配線（旧マネージャーの呼び出し方）との互換用 API。

  /** Re-evaluate the gate for every server after a policy/settings change. （ポリシーや設定が変わった後に、全サーバーのゲート判定をやり直す） */
  async reconcileMcpGate(): Promise<void> {
    await this.reloadMcpServers();
  }

  /** The session's servers are loaded from the context; alias for the reload. （セッションのサーバーはコンテキストから読み込まれるので、reload の別名） */
  async startConfiguredMcpServers(): Promise<void> {
    await this.reloadMcpServers();
  }

  /** Registries come from the session context, so there is nothing to attach. （レジストリはセッションのコンテキストから取得するので、取り付けるものは何もない） */
  setMainRegistries(_registries: unknown): void {}

  /** Drop every live connection's socket (e.g. an explicit global refresh). （生きている全接続のソケットを切断する（例: 明示的なグローバルリフレッシュ）） */
  abortAll(): void {
    for (const key of this.activeKeys.values()) {
      this.mcpManager.getClient(key)?.abortConnection('abortAll');
    }
  }

  /**
   * Subagent registry teardown. Pooled catalogs are re-published on the next
   * reload; a per-agent registry set is owned and dropped by its creator.
   *
   * 日本語
   * サブエージェント用レジストリの後片付け。プールのカタログは次の reload で再公開され、
   * エージェントごとのレジストリ一式はその作成者が所有し破棄する。
   * 【注意: 実装との差異】この JSDoc は直下の getContext()（セッションのコンテキストを返すだけ）の説明になっていない。
   * 後片付け用メソッドが削除された後に残ったコメントと思われる【推測】。
   */
  getContext(): McpSessionContext {
    return this.context;
  }

  // 【補足】ホスト主導 OAuth の開始処理。大きく 2 通りに分かれる:
  //   A. ホスト仲介の認可コーディネーターが使える場合: prepareMcpAuthorization() で準備し、
  //      既に接続済みなら「操作不要」、そうでなければ認可をバックグラウンドで開始して認可 URL を返す
  //   B. 使えない（'unsupported'）場合: このプロセスで MCPOAuthProvider による OAuth フローを開始し、
  //      「ブラウザで開くべき URL が出てくる」か「保存済みトークンで黙って認証が済む」かの早い方を Promise.race で待つ
  // B の場合、ブラウザを開く処理（opener）は ensureHostAuthOpener() で登録したものが呼ばれ、URL をホストへ渡したうえで
  // submitHostAuthCallback() でコールバック URL が届くまで待つ。
  /**
   * Host-driven OAuth: the host owns the user-agent step. Returns the URL to
   * open, or "no user action needed" when stored credentials sufficed.
   *
   * 日本語
   * ホスト主導の OAuth: ユーザーエージェント（ブラウザ）の段階はホストが担う。開くべき URL を返すか、
   * 保存済みの認証情報で足りた場合は「ユーザー操作は不要」を返す。
   */
  async authenticateWithHost(
    serverName: string,
    options: { readonly redirectUri?: string } = {},
  ): Promise<McpHostAuthorizationStart> {
    if (this.hostAuthFlows.has(serverName)) {
      throw new Error(`MCP OAuth flow already in progress for "${serverName}"`);
    }
    const serverCfg = this.getMcpServers()[serverName];
    if (!serverCfg) {
      throw new Error(`unknown MCP server "${serverName}"`);
    }
    this.ensureHostAuthOpener();

    let preparation: McpAuthorizationPreparation | undefined;
    try {
      preparation = await this.prepareMcpAuthorization(serverName);
    } catch (error) {
      if (
        !(error instanceof McpAuthorizationPreparationError) ||
        error.kind !== 'unsupported'
      ) {
        throw new Error(
          'MCP authorization could not be prepared. Retry authentication explicitly if the server is enabled.',
        );
      }
    }
    // 【補足】`preparation?.kind` は preparation が undefined なら undefined を返すオプショナルチェーン（NullPointerException にならない）。
    if (preparation?.kind === 'connected') {
      return { requiresUserAction: false };
    }
    if (preparation) {
      const action = preparation.action;
      const authorization = this.authorizeMcpServer(serverName, {
        // 【補足】ホスト側が URL を開くので、ここでは確認も URL オープンも即座に「承諾済み/何もしない」で済ませる。
        confirmOpenUrl: async () => 'accepted',
        openUrl: async () => undefined,
      });
      void authorization
        .then((outcome) => {
          runLogger.log(
            `[session-mcp] authorization finished server=${serverName} state=${outcome.state}`,
          );
        })
        .catch(() => {
          runLogger.warn(
            `[session-mcp] authorization failed server=${serverName}`,
          );
        });
      return { requiresUserAction: true, authUrl: action.url.href };
    }

    const serverUrl = serverCfg.url ?? serverCfg.httpUrl;
    const baseOauthConfig = serverCfg.oauth ?? { enabled: true };
    const redirectUri = options.redirectUri;
    const oauthConfig = redirectUri
      ? { ...baseOauthConfig, redirectUri }
      : baseOauthConfig;

    // 【補足】ここからはパターン B（ローカルの OAuth フロー）。3 つの Deferred で非同期の受け渡しを行う:
    // - authUrlDeferred: opener が呼ばれたときに認可 URL を受け取る
    // - openerResultDeferred: ホストからコールバック URL が届いたら完了させ、OAuth プロバイダーに返す
    // - authenticateDeferred: OAuth 全体（トークン取得）の完了
    const authUrlDeferred = createDeferred<string>();
    const openerResultDeferred =
      createDeferred<McpOAuthBrowserOpenResult | void>();
    const authenticateDeferred = createDeferred<OAuthToken>();
    void authUrlDeferred.promise.catch(() => {});
    void openerResultDeferred.promise.catch(() => {});
    const flowId = randomUUID();
    const managedProvider = this.context.getManagedMcpServer?.(serverName)
      ? this.context.getManagedResourcesProvider?.()
      : undefined;
    const identityGeneration = managedProvider?.getIdentityGeneration?.();
    // 【補足】このフローがまだ有効かを確かめる関数。管理リソースの識別世代が変わった、別のフローに置き換わった、
    // 設定が変わった、サーバーが無効化された、ゲートで拒否された、のいずれかなら例外を投げて中断させる。
    // トークンを保存する直前（beforeTokenCommit）にも呼ばれ、古いフローのトークンが保存されるのを防ぐ。
    const assertCurrent = () => {
      if (
        managedProvider?.getIdentityGeneration?.() !== identityGeneration ||
        this.hostAuthFlows.get(serverName)?.flowId !== flowId ||
        !isDeepStrictEqual(this.getMcpServers()[serverName], serverCfg) ||
        !this.isServerEnabled(serverName) ||
        !this.evaluateGate(serverCfg, serverName).allowed
      )
        throw new Error('Authorization ended');
    };
    this.hostAuthFlows.set(serverName, {
      flowId,
      config: serverCfg,
      assertCurrent,
      authUrlDeferred,
      openerResultDeferred,
      authenticatePromise: authenticateDeferred.promise,
    });

    const provider = new MCPOAuthProvider(
      MCPOAuthTokenStorage.forServer(serverName, serverCfg),
    );
    // 【補足】OAuth を開始する（await しない）。完了/失敗は authenticateDeferred に転送し、終わったらフロー登録を外す。
    provider
      .authenticate(serverName, oauthConfig, serverUrl, {
        skipConsent: true,
        hostDeliversCallback: Boolean(redirectUri),
        flowId,
        beforeTokenCommit: assertCurrent,
      })
      .then(authenticateDeferred.resolve, authenticateDeferred.reject)
      .finally(() => {
        if (this.hostAuthFlows.get(serverName)?.flowId === flowId)
          this.hostAuthFlows.delete(serverName);
      });
    authenticateDeferred.promise.catch(() => {});

    try {
      // 【補足】`{ kind: 'url'; ... } | { kind: 'silent' }` は判別可能なユニオン型。`as const` で kind をリテラル型に固定している。
      const winner: { kind: 'url'; authUrl: string } | { kind: 'silent' } =
        await Promise.race([
          authUrlDeferred.promise.then((authUrl) => ({
            kind: 'url' as const,
            authUrl,
          })),
          authenticateDeferred.promise.then(() => ({
            kind: 'silent' as const,
          })),
        ]);
      if (winner.kind === 'silent') {
        return { requiresUserAction: false };
      }
      return { requiresUserAction: true, authUrl: winner.authUrl };
    } catch (error) {
      if (this.hostAuthFlows.get(serverName)?.flowId === flowId)
        this.hostAuthFlows.delete(serverName);
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /** Completes the flow started by {@link authenticateWithHost}. （{@link authenticateWithHost} で開始したフローを完了させる） */
  async submitHostAuthCallback(
    serverName: string,
    callbackUrl: string,
  ): Promise<void> {
    // 【補足】ホストがブラウザでの認可を終えて受け取ったコールバック URL を OAuth プロバイダーへ渡し、トークン取得を待つ。
    // トークンが保存できたらサーバーを再接続して新しい認証情報で接続させる（再接続失敗はログのみ）。
    const flow = this.hostAuthFlows.get(serverName);
    if (!flow) {
      throw new Error(`no OAuth flow in progress for "${serverName}"`);
    }
    flow.openerResultDeferred.resolve({ callbackUrl });
    await flow.authenticatePromise;
    if (this.getMcpServers()[serverName]) {
      try {
        await this.restartServer(serverName);
      } catch (error) {
        runLogger.warn(
          `[session-mcp] token saved for "${serverName}" but reconnect failed`,
          error,
        );
      }
    }
  }

  /** Ends a host-driven flow that is still waiting for the user. （ユーザー待ちのまま残っているホスト主導フローを終了させる） */
  cancelHostAuthorization(serverName: string): boolean {
    const flow = this.hostAuthFlows.get(serverName);
    if (!flow) return false;
    flow.openerResultDeferred.reject(new Error('Authorization cancelled'));
    flow.authUrlDeferred.reject(new Error('Authorization cancelled'));
    this.hostAuthFlows.delete(serverName);
    return true;
  }

  // 【補足】プロセス全体の OAuth「ブラウザを開く」処理（opener）に、このセッション用のものを登録する（1 回だけ）。
  // OAuth プロバイダーがブラウザを開こうとすると、ここが呼ばれ、対応する進行中フローがあれば URL をフローに渡し、
  // ホストからコールバックが届くまで待つ。対応するフローが無ければ（先に mcpAuthenticate() を呼んでいない）エラーにする。
  // flowId が無い呼び出しは、管理リソースでないサーバーに限ってサーバー名だけで照合する。
  private ensureHostAuthOpener(): void {
    if (this.hostOpenerKey !== undefined) return;
    this.hostOpenerKey = registerMcpOAuthOpener(async (authUrl, meta) => {
      const flow = meta.serverName
        ? this.hostAuthFlows.get(meta.serverName)
        : undefined;
      if (
        flow &&
        (meta.flowId
          ? meta.flowId === flow.flowId
          : !this.context.getManagedMcpServer?.(meta.serverName!))
      ) {
        flow.assertCurrent();
        flow.authUrlDeferred.resolve(authUrl);
        return flow.openerResultDeferred.promise;
      }
      throw new Error(
        `MCP OAuth required for "${meta.serverName ?? '<unknown>'}" but no host-driven flow is in progress. Call mcpAuthenticate() first.`,
      );
    });
  }

  // 【補足】セッション終了時に opener の登録を外し、進行中のフローをすべて「セッション終了」で失敗させる。
  private disposeHostAuthFlows(): void {
    unregisterMcpOAuthOpener(this.hostOpenerKey);
    this.hostOpenerKey = undefined;
    for (const flow of this.hostAuthFlows.values()) {
      flow.openerResultDeferred.reject(new Error('Session ended'));
      flow.authUrlDeferred.reject(new Error('Session ended'));
    }
    this.hostAuthFlows.clear();
  }

  // Host-brokered authorization (injected coordinator). The connector performs
  // the transport handshake; the session side coordinates the browser
  // lifecycle the UI drives (prepare → action → authorize → reconnect).
  //
  // 日本語
  // ホスト仲介の認可（注入されたコーディネーターによる）。トランスポート上のハンドシェイクはコネクターが行い、
  // セッション側は UI が駆動するブラウザのライフサイクル（準備 → アクション → 認可 → 再接続）を調整する。
  // 【補足】getMcpAuthorizationAction はユーザーに提示すべき操作（認可 URL など）を返す。
  getMcpAuthorizationAction(name: string): McpAuthorizationAction | undefined {
    return this.authorizationCoordinator?.getAction(name);
  }

  // 【補足】コーディネーターに認可を依頼し、その結果を authorizationOutcomes に記録する。host は URL を開く確認・実行の窓口。
  authorizeMcpServer(
    name: string,
    host: McpAuthorizationHost,
  ): Promise<McpAuthorizationOutcome> {
    const coordinator = this.authorizationCoordinator;
    if (!coordinator) {
      throw new McpAuthorizationPreparationError('unavailable');
    }
    // A new attempt makes the previous result stale.
    // 新しい試行を始めると、前回の結果は古くなる。
    this.authorizationOutcomes.delete(name);
    return coordinator.authorize(name, host).then((outcome) => {
      this.authorizationOutcomes.set(name, outcome);
      return outcome;
    });
  }

  /** The live authorization phase, or the last finished one. （現在進行中の認可段階、または最後に終わった認可の段階） */
  getAuthorizationState(name: string): McpAuthorizationState | undefined {
    return (
      this.authorizationCoordinator?.getState(name) ??
      this.authorizationOutcomes.get(name)?.state
    );
  }

  /** The last finished authorization, including failure/retry details. （最後に終わった認可。失敗や再試行の詳細も含む） */
  getAuthorizationOutcome(name: string): McpAuthorizationOutcome | undefined {
    return this.authorizationOutcomes.get(name);
  }

  /**
   * Stops a host-brokered authorization for this server. Resolves true when
   * one was in progress; the pending authorize() then finishes as cancelled.
   *
   * 日本語
   * このサーバーのホスト仲介の認可を止める。進行中だった場合は true を返し、
   * 待機中の authorize() はキャンセル扱いで終了する。
   */
  cancelAuthorization(name: string): boolean {
    const coordinator = this.authorizationCoordinator;
    if (!coordinator) return false;
    const state = coordinator.getState(name);
    const active =
      state === 'awaiting_confirmation' ||
      state === 'opening_browser' ||
      state === 'polling' ||
      state === 'reconnecting';
    coordinator.cancelServer(name);
    if (active) {
      this.authorizationOutcomes.set(name, {
        state: 'cancelled',
        canRetryAuthorization: false,
      });
    }
    return active;
  }

  // 【補足】サーバーの認可が無効化された（invalidateServerAuthorization）ときに呼ばれるリスナーを登録する。戻り値は購読解除関数。
  onServerAuthorizationInvalidated(
    listener: (name: string) => void,
  ): () => void {
    this.authorizationInvalidationListeners.add(listener);
    return () => {
      this.authorizationInvalidationListeners.delete(listener);
    };
  }

  /**
   * Persist an out-of-band OAuth token for a locally authenticated server.
   * Returns `host-owned` when the host coordinator controls this server's
   * authorization, so the caller must not write a local credential.
   *
   * 日本語
   * ローカル認証のサーバー向けに、別経路（out-of-band）で得た OAuth トークンを永続化する。
   * ホストのコーディネーターがこのサーバーの認可を管理している場合は `host-owned` を返すので、
   * 呼び出し側はローカルの認証情報を書き込んではならない。
   * 【補足】保存後、サーバーが設定にあれば再接続して新しいトークンで接続し直す。clientId 等は設定 → 既存の保存値の順に使う。
   */
  async storeAuthorizationToken(
    serverName: string,
    token: OAuthToken,
    config?: MCPServerConfig,
  ): Promise<'stored' | 'host-owned'> {
    const serverConfig = config ?? this.getMcpServers()[serverName];
    if (!serverConfig) {
      throw new Error(`unknown MCP server "${serverName}"`);
    }
    if (this.authorizationCoordinator?.canHandle(serverConfig)) {
      return 'host-owned';
    }

    const storage = MCPOAuthTokenStorage.forServer(serverName, serverConfig);
    const existing = await storage.getCredentials(serverName);
    await storage.saveToken(
      serverName,
      token,
      serverConfig.oauth?.clientId ?? existing?.clientId,
      serverConfig.oauth?.tokenUrl ?? existing?.tokenUrl,
      serverConfig.httpUrl ?? serverConfig.url,
      serverConfig.oauth?.resource ?? existing?.resource,
    );

    if (this.getMcpServers()[serverName]) {
      try {
        await this.restartServer(serverName);
      } catch (error) {
        runLogger.warn(
          `[session-mcp] token stored for "${serverName}" but reconnect failed`,
          error,
        );
      }
    }
    return 'stored';
  }

  /**
   * Delete locally stored OAuth credentials. Returns `host-owned` when the
   * host coordinator controls this server's authorization.
   *
   * 日本語
   * ローカルに保存された OAuth 認証情報を削除する。ホストのコーディネーターがこのサーバーの認可を管理している
   * 場合は `host-owned` を返す。
   * 【補足】進行中のホスト主導フローも取り消し、削除後はサーバーを再接続する（未認証状態として再び認証を求めることになる）。
   */
  async clearAuthorization(
    serverName: string,
    config?: MCPServerConfig,
  ): Promise<'cleared' | 'host-owned'> {
    const flow = this.hostAuthFlows.get(serverName);
    const serverConfig =
      config ?? this.getMcpServers()[serverName] ?? flow?.config;
    this.cancelHostAuthorization(serverName);
    if (
      serverConfig &&
      this.authorizationCoordinator?.canHandle(serverConfig)
    ) {
      return 'host-owned';
    }

    if (serverConfig) {
      await MCPOAuthTokenStorage.forServer(
        serverName,
        serverConfig,
      ).deleteCredentials(serverName);
    }
    // Without configuration or an in-flight flow there is no credential identity
    // to clear. A bare name must not delete another resource's legacy token.
//
// 日本語
// 設定も進行中のフローも無ければ、削除すべき認証情報の識別子が無い。名前だけで
// 他のリソースの旧形式トークンを削除してはならない。

    if (this.getMcpServers()[serverName]) {
      try {
        await this.restartServer(serverName);
      } catch (error) {
        runLogger.warn(
          `[session-mcp] credentials cleared for "${serverName}" but reconnect failed`,
          error,
        );
      }
    }
    return 'cleared';
  }

  /** Static config validation owned by the coordinator for this server. （このサーバーについてコーディネーターが行う静的な設定検証） */
  validateMcpServerConfig(config: MCPServerConfig): void {
    this.authorizationCoordinator?.validateServerConfig?.(config);
  }

  /** Host UI presentation for a brokered server, or undefined for direct ones. （仲介型サーバーのホスト UI 向け表示情報。直接型のサーバーでは undefined） */
  getMcpServerPresentation(
    config: MCPServerConfig,
  ): McpServerPresentation | undefined {
    return this.authorizationCoordinator?.getServerPresentation?.(config);
  }

  // 【補足】ホスト仲介の認可を準備する。同じサーバーで準備中の Promise があればそれを共有する（重複実行の防止）。手順:
  //   1. サーバーが未知・使用不可なら 'unavailable'、コーディネーターが扱えない設定なら 'unsupported' のエラー
  //   2. 期限内の認可アクション（認可 URL 等）が既にあればそれを返す
  //   3. 無ければ既存の認可を取り消して世代番号を進め、再接続する。まだ未認可ならクライアントが AUTH_REQUIRED に戻り、
  //      新しいアクションが得られるのでそれを登録して返す
  //   4. 再接続で普通に接続できたなら { kind: 'connected' }（認可不要）、どちらでもなければ 'resolve_failed'
  // 即時実行の async 関数 `(async () => { ... })()` で Promise を作り、終わったら Map から取り除いている。
  prepareMcpAuthorization(name: string): Promise<McpAuthorizationPreparation> {
    const existing = this.authorizationPreparations.get(name);
    if (existing) return existing;
    const key = this.keysByName.get(name);
    const config = key
      ? this.entries.get(mcpServerKeyId(key))?.config
      : undefined;
    const promise = (async (): Promise<McpAuthorizationPreparation> => {
      if (!key || !config) {
        throw new McpAuthorizationPreparationError('unavailable');
      }
      if (!this.authorizationCoordinator?.canHandle(config)) {
        throw new McpAuthorizationPreparationError('unsupported');
      }
      if (this.authorizationStopped || !this.canUseMcpServer(name)) {
        throw new McpAuthorizationPreparationError('unavailable');
      }
      const action = this.getMcpAuthorizationAction(name);
      if (action && action.expiresAtMs > Date.now()) {
        return { kind: 'action', action };
      }
      this.authorizationCoordinator?.cancelServer(name);
      const generation =
        (this.authorizationRecoveryGenerations.get(name) ?? 0) + 1;
      this.authorizationRecoveryGenerations.set(name, generation);
      // Reconnect: the connector re-attempts; if still unauthorized the client
      // re-parks in AUTH_REQUIRED and re-registers a fresh action via the event.
      //
      // 日本語
      // 再接続する。コネクターが接続をやり直し、まだ未認可ならクライアントは再び AUTH_REQUIRED で止まり、
      // イベント経由で新しいアクションを登録し直す。
      await this.mcpManager.reconnect(key);
      // Pool status delivery is fire-and-forget and fans out session by session;
      // the action is already on the current attempt, so adopt it here instead
      // of waiting for this session's listener turn.
      //
      // 日本語
      // プールの状態通知は fire-and-forget（待たずに投げっぱなし）で、セッションごとに順に配られる。
      // アクションは既に現在の試行に付いているので、このセッションのリスナーの番を待たずにここで取り込む。
      const client = this.mcpManager.getClient(key);
      const clientAuthorization =
        client?.getStatus() === MCPServerStatus.AUTH_REQUIRED
          ? client.getAuthorizationRequiredError()
          : undefined;
      if (
        clientAuthorization &&
        clientAuthorization.action.expiresAtMs > Date.now()
      ) {
        this.registerAuthorization(name, config, clientAuthorization);
        runLogger.log(
          `[session-mcp] authorization action adopted session=${this.context.getSessionId()} server=${name}`,
        );
      }
      const freshAction = this.getMcpAuthorizationAction(name);
      if (freshAction && freshAction.expiresAtMs > Date.now()) {
        return { kind: 'action', action: freshAction };
      }
      if (!freshAction && client?.getStatus() === MCPServerStatus.CONNECTED) {
        return { kind: 'connected' };
      }
      throw new McpAuthorizationPreparationError('resolve_failed');
    })().finally(() => {
      if (this.authorizationPreparations.get(name) === promise) {
        this.authorizationPreparations.delete(name);
      }
    });
    this.authorizationPreparations.set(name, promise);
    return promise;
  }

  // 【補足】クライアントから届いた「認可が必要」エラー（中に認可アクションを含む）をコーディネーターに登録する。
  // - 同じ認可リクエスト ID のアクションが既に登録済みなら、再登録せず authenticate 疑似ツールだけ用意する
  // - 新しいアクションなら世代番号を進めて登録する。認可完了時のコールバックでは、世代が変わっていなければ再接続する
  //   （その間に別の試行が始まっていたら古いコールバックは何もしない）
  // いずれの場合も最後に authenticate 疑似ツールを用意し、モデル/ホストから認可をやり直せるようにする。
  // 【補足】`?? mcpServerKey('sdk', name)` はキーが見つからないときの仮のキー。
  private registerAuthorization(
    name: string,
    config: MCPServerConfig,
    error: McpAuthorizationRequiredError,
  ): void {
    if (this.authorizationStopped || !this.authorizationCoordinator) return;
    if (
      this.authorizationCoordinator.getAction(name)?.authorizationRequestId ===
      error.action.authorizationRequestId
    ) {
      this.mintAuthPseudoTool(
        this.keysByName.get(name) ?? mcpServerKey('sdk', name),
        config,
      );
      return;
    }
    const generation =
      (this.authorizationRecoveryGenerations.get(name) ?? 0) + 1;
    this.authorizationRecoveryGenerations.set(name, generation);
    try {
      this.authorizationCoordinator.registerAction(
        name,
        error.action,
        async () => {
          if (this.authorizationRecoveryGenerations.get(name) !== generation)
            return;
          const key = this.keysByName.get(name);
          if (key) await this.mcpManager.reconnect(key);
        },
      );
    } catch (registrationError) {
      // A malformed or colliding action must not disappear inside a listener
      // exception. Keep the authenticate pseudo-tool so the host can retry.
      //
      // 日本語
      // 不正な形式や衝突するアクションが、リスナー内の例外として黙って消えてはならない。
      // ホストが再試行できるよう、authenticate 疑似ツールは残す。
      runLogger.warn(
        `[session-mcp] authorization action registration failed server=${name}`,
        registrationError instanceof Error
          ? registrationError.message
          : registrationError,
      );
      this.mintAuthPseudoTool(
        this.keysByName.get(name) ?? mcpServerKey('sdk', name),
        config,
      );
      return;
    }
    this.mintAuthPseudoTool(
      this.keysByName.get(name) ?? mcpServerKey('sdk', name),
      config,
    );
  }

  // 【補足】サーバーの認可状態をリセットする（準備中の処理・結果を破棄し、世代を進め、コーディネーターの処理を取り消す）。
  // 世代を進めることで、古い認可完了コールバックが後から再接続を起こすのを防ぐ。購読者にも通知する。
  private invalidateServerAuthorization(name: string): void {
    this.authorizationPreparations.delete(name);
    this.authorizationOutcomes.delete(name);
    this.authorizationRecoveryGenerations.set(
      name,
      (this.authorizationRecoveryGenerations.get(name) ?? 0) + 1,
    );
    this.authorizationCoordinator?.cancelServer(name);
    for (const listener of this.authorizationInvalidationListeners) {
      listener(name);
    }
  }

  /** Records a server as known; whether it is active is decided by the caller. （サーバーを「既知」として記録する。アクティブにするかどうかは呼び出し側が決める） */
  private adoptEntry(entry: ServerEntry): void {
    const id = mcpServerKeyId(entry.key);
    this.entries.set(id, entry);
    this.keysByName.set(entry.key.name, entry.key);
  }

  // 【補足】サーバーを完全に外す: セッション側のすべての記録から削除し、プールにも登録解除を伝え、ツール一覧の変化を通知する。
  // keysByName は、同名で別キーのエントリ（別ソース）が登録されていればそちらを消さないよう、同じキーのときだけ削除する。
  private async dropEntry(key: McpServerKey): Promise<void> {
    const id = mcpServerKeyId(key);
    const startedAt = Date.now();
    this.activeKeys.delete(id);
    this.entries.delete(id);
    this.ownedEntries.delete(id);
    if (mcpServerKeyId(this.keysByName.get(key.name) ?? key) === id) {
      this.keysByName.delete(key.name);
    }
    this.blocked.delete(id);
    await this.mcpManager.unregisterMcpServers(this.context.getSessionId(), [
      key,
    ]);
    this.notifyToolListChange();
    runLogger.log(
      `[session-mcp] server unregistered session=${this.context.getSessionId()} name=${key.name} durationMs=${Date.now() - startedAt}`,
    );
  }

  // 【補足】サーバー名 → プールのキー。未知なら undefined。
  serverNameToServerKey(name: string): McpServerKey | undefined {
    return this.keysByName.get(name);
  }

  // 【補足】サーバー名 → プールのキー。未知なら例外（呼び出しを続けられない API 用）。
  private requireKey(serverName: string): McpServerKey {
    const key = this.keysByName.get(serverName);
    if (!key) throw new Error(`Unknown MCP server '${serverName}'`);
    return key;
  }
}

// 【補足】遅延ツールの「契約」（モデルが前提にする名前・説明・入力スキーマ・各種性質）を比較用に取り出す。
// prepareLazyMcpTool() で、再接続の前後でツールの中身が変わっていないかを isDeepStrictEqual で比べるのに使う。
function lazyToolContract(entry: LazyMcpToolEntry) {
  const tool = entry.tool;
  return {
    name: entry.qualifiedName,
    description: entry.description,
    inputSchema: entry.inputSchema,
    alwaysLoad: entry.alwaysLoad,
    readOnly: tool.isReadOnly,
    destructive: tool.isDestructive(),
    openWorld: tool.isOpenWorld(),
  };
}

// 【補足】検出済みの DiscoveredMCPTool を、遅延モードの集約や mcp_call で使う LazyMcpToolEntry に変換する。
// qualifiedName は buildMcpToolName() で作る `mcp__{server}__{tool}` 形式の名前。
function toLazyEntry(
  serverName: string,
  tool: DiscoveredMCPTool,
  source: 'client' | 'sdk',
): LazyMcpToolEntry {
  return {
    qualifiedName: buildMcpToolName(serverName, tool.serverToolName),
    serverName,
    toolName: tool.serverToolName,
    description: tool.description ?? '',
    inputSchema: tool.parameterSchema,
    tool,
    alwaysLoad: tool.alwaysLoad,
    source,
  };
}
