/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Per-session view over the process-global MCP connection pool.
//
// The global McpManager owns connections (shared across sessions). A session
// still needs its own view: which servers it may use (all sources merged, then
// gate + enable/disable applied), their tools/prompts/resources published into
// THIS session's registries, lazy vs eager tool exposure, and status. That view
// is the SessionMcpManager. It registers the session's active servers with the
// pool, subscribes to pool changes for its own keys, and republishes catalogs
// into the session registries — it never owns a connection itself.
//
// 日本語
// プロセス全体で共有される MCP 接続プールに対する、セッションごとのビュー。
//
// グローバルな McpManager が接続を所有する（接続はセッション間で共有される）。それでもセッションには独自のビューが要る:
// どのサーバーを使ってよいか（全ソースをマージし、ゲートと有効/無効を適用した結果）、それらのツール/プロンプト/リソースを
// 「このセッションの」レジストリに公開すること、ツールを遅延（lazy）公開するか即時（eager）公開するか、そして状態。
// そのビューが SessionMcpManager である。セッションのアクティブなサーバーをプールに登録し、自分のキーについての
// プールの変化を購読し、カタログをセッションのレジストリへ再公開する。接続そのものを所有することは決してない。
//
// 【補足】このファイルの役割: 上記 SessionMcpManager が使う型（状態の列挙型、生成オプション、セッション側の
// インターフェース、遅延モード用ツールエントリなど）を定義する。実装は sessionMcpManager.ts、生成は
// packages/harness/core/src/mcp/mcpManager.ts から行われる。

import type { EventEmitter } from 'node:events';
import type { CodeModeExposure } from '../../codemode/settings.js';

// 【補足】ツールをモデルへどう見せるかのモード。文字列リテラルのユニオン型で、Java の enum に近い使い方をする。
// - 'eager': 各 MCP ツールを通常のツールとして直接登録する
// - 'lazy' / 'deferred': ツール本体は登録せず、mcp_list/mcp_get/mcp_call のメタツール経由で必要時に引く
// （SessionMcpManager.peekRegistrationMode() が 'deferred' か 'eager' を返す）
export type McpRegistrationMode = 'lazy' | 'eager' | 'deferred';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import type { ManagedMcpResource } from '../../config/managedResources.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import type { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import type { McpAuthTool } from '../../tools/mcp-auth-tool.js';
import type { McpAuthorizationCoordinator } from '../authorization.js';
import type { McpElicitationHost } from '../elicitation.js';

/**
 * Enum representing the overall MCP discovery state for one session.
 *
 * 日本語
 * 1 つのセッションにおける MCP 検出（discovery）全体の状態を表す列挙型。
 */
export enum MCPDiscoveryState {
  /** Discovery has not started yet （検出はまだ開始していない） */
  NOT_STARTED = 'not_started',
  /** Discovery is currently in progress （検出が進行中） */
  IN_PROGRESS = 'in_progress',
  /** Discovery has completed (with or without errors) （検出が完了した（エラーの有無を問わない）） */
  COMPLETED = 'completed',
}

/**
 * The session surface a SessionMcpManager drives. `Config` implements it: the
 * manager reads the session's merged servers, lists, lazy mode, cwd and
 * registries, and calls back through `mcpToolListChange` when the session's tool
 * set changes so Config can refresh the tool registry snapshot and permission
 * checkers.
 *
 * 日本語
 * SessionMcpManager が駆動するセッション側の窓口。`Config` がこれを実装する。マネージャーは
 * セッションのマージ済みサーバー一覧、許可/拒否リスト、遅延モード、cwd、レジストリを読み取り、
 * セッションのツール集合が変わったときに `mcpToolListChange` を通じてコールバックし、
 * Config がツールレジストリのスナップショットと権限チェッカーを更新できるようにする。
 * 【注意: 実装との差異】この説明は下の McpSessionContext インターフェースの内容であり、
 * 直下の McpSessionManagerCreateOptions（SessionMcpManager 生成時のオプション）の説明にはなっていない。
 * 【補足】McpSessionManagerCreateOptions は SessionMcpManager を作るときに渡す任意設定の集まり。
 * `readonly` はプロパティを再代入不可にする修飾子（Java の final フィールドに近い）。
 */
export interface McpSessionManagerCreateOptions {
  /** Session working directory; defaults to `McpSessionContext.getTargetDir()`. （セッションの作業ディレクトリ。省略時は `McpSessionContext.getTargetDir()`） */
  readonly cwd?: string;
  /** Initial lazy MCP mode; owned by the session manager afterwards. （初期の遅延 MCP モード。生成後はセッションマネージャーがこの値を管理する） */
  readonly lazyMode?: boolean;
  /** Disk MCP config files visible to this session, for source identity/roots. （このセッションから見えるディスク上の MCP 設定ファイル。ソースの識別やルート（roots）に使う） */
  readonly mcpConfigPaths?: readonly string[];
  readonly eventEmitter?: EventEmitter;
  /**
   * The host drives authorization (stream-json/SDK): auth pseudo-tools are
   * disabled and the host's pull flow owns the browser step.
   *
   * 日本語
   * ホスト（stream-json/SDK）が認可（authorization）を駆動する場合に true。認証用の疑似ツールは無効化され、
   * ブラウザでの操作はホスト側のプル型フローが担当する。
   */
  readonly hostDrivenAuth?: boolean;
  /**
   * Host-brokered authorization coordinator for this session. Product managers
   * inject their implementation; core sessions without it only support OAuth.
   *
   * 日本語
   * このセッション用の、ホストが仲介する認可コーディネーター。製品側のマネージャーが実装を注入する。
   * これが無い core のセッションは OAuth のみをサポートする。
   */
  readonly createAuthorizationCoordinator?: () => McpAuthorizationCoordinator;
  /**
   * Session-level elicitation service. Only session-owned registrations
   * (dynamic and SDK-injected servers) receive a handler backed by it.
   *
   * 日本語
   * セッション単位の elicitation（MCP サーバーからユーザーへの入力要求）サービス。
   * セッションが所有する登録（動的サーバーと SDK が注入したサーバー）だけが、これを使うハンドラーを受け取る。
   */
  readonly elicitationHost?: McpElicitationHost;
}

// 【補足】ホスト主導の認可を開始した結果。ユーザー操作が必要か（requiresUserAction）と、
// 必要な場合にユーザーへ開かせる認可 URL（authUrl）を返す。
export interface McpHostAuthorizationStart {
  readonly requiresUserAction: boolean;
  readonly authUrl?: string;
}

// 【補足】SessionMcpManager から見た「セッション」の窓口（実装は Config）。メソッド名の後ろの `?`
// （例: `getSetting?(...)`）は「実装してもしなくてもよい省略可能なメソッド」を意味する。呼ぶ側は `ctx.getSetting?.(...)` で呼ぶ。
// 主な役割: MCP サーバー設定・許可/拒否リストの取得、作業ディレクトリと信頼状態の取得、ツールレジストリの取得、
// そしてツール集合が変わったことの通知（mcpToolListChange）。
export interface McpSessionContext {
  getSessionId(): string;
  getCodeModeExposure?(): CodeModeExposure | undefined;
  getSetting?(key: 'codeMode'): unknown;
  getMcpServers(): Record<string, MCPServerConfig> | undefined;
  getManagedMcpServer?(name: string): ManagedMcpResource | undefined;
  getManagedMcpServers?(): readonly ManagedMcpResource[];
  // 【補足】`import('...').Type` は型だけをその場で参照するインライン import 型（実行時には何も読み込まない）。
  getManagedResourcesProvider?():
    | import('../../config/managedResources.js').ManagedResourcesProvider
    | undefined;
  getMcpServerPermissionAliases?(name: string): readonly string[];
  getAllowedMcpServers(): readonly string[] | undefined;
  getBlockedMcpServers(): readonly string[] | undefined;
  getTargetDir(): string;
  isTrustedFolder(): boolean;
  getToolRegistry(): ToolRegistry;
  /** Whether the user has disabled a server this session (toggle / persisted). （ユーザーがこのセッションでサーバーを無効にしたかどうか（トグル／永続化された設定）） */
  isServerEnabled?(name: string): boolean;
  /** Whether this session can drive an interactive (browser) auth flow. （このセッションが対話的な（ブラウザを使う）認証フローを実行できるかどうか） */
  isInteractive?(): boolean;
  /** Registers the lazy `mcp_list`/`mcp_get`/`mcp_call` meta-tools. （遅延モード用のメタツール `mcp_list`/`mcp_get`/`mcp_call` を登録する） */
  registerLazyMetaTools?(registry: ToolRegistry): void;
  /** Called when the session's MCP tool set changed. （セッションの MCP ツール集合が変わったときに呼ばれる） */
  mcpToolListChange(): void | Promise<void>;
}

/** One MCP tool's metadata for the lazy-mode aggregator and `mcp_call` dispatch. （遅延モードの集約処理と `mcp_call` の振り分けに使う、MCP ツール 1 つ分のメタデータ） */
export interface LazyMcpToolEntry {
  readonly qualifiedName: string;
  readonly serverName: string;
  readonly toolName: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly tool: DiscoveredMCPTool | McpAuthTool;
  readonly alwaysLoad: boolean;
  /**
   * Where the entry came from: a pooled server connection ('client', including
   * SDK-hosted) or a locally-minted OAuth 'authenticate' pseudo-tool ('auth').
   *
   * 日本語
   * エントリの出どころ。プール内のサーバー接続（'client'。SDK ホストのものも含む）か、
   * ローカルで生成された OAuth の 'authenticate' 疑似ツール（'auth'）か。
   * 【補足】型には 'sdk' もあるが、説明では 'client' に SDK ホストも含むとしている点に注意。
   */
  readonly source: 'client' | 'sdk' | 'auth';
}

// 【補足】active=使用中のサーバー数、pending=接続・検出がまだ終わっていないサーバー数、tools=検出済みツール数（auth 疑似ツールを含む。SessionMcpManager.getStartupSnapshot() 参照）。
/** Counts only, for startup wait diagnostics. （起動待ちの診断用。件数のみを持つ） */
export interface SessionMcpStartupSnapshot {
  readonly active: number;
  readonly pending: number;
  readonly tools: number;
}
