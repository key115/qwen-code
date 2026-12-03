/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AuthProviderType,
  McpMarketplaceMetadata,
} from '@qwen-code/resource';

// MCP server config value types live in this leaf module so tools, agents and
// the MCP client can construct them without importing config.ts, which pulls
// in most of the package. config.ts re-exports everything here.
//
// 日本語
// MCP サーバー設定の値型はこの末端（leaf）モジュールに置いている。これにより、ツール・エージェント・
// MCP クライアントは、パッケージの大半を読み込んでしまう config.ts を import せずに設定を組み立てられる。
// config.ts はここにあるものをすべて再エクスポートしている。
//
// 【補足】このファイルの役割: 1 つの MCP サーバーの設定（MCPServerConfig）の型定義。settings.json の
// `mcpServers` の各エントリや `.mcp.json`、プラグイン、SDK から来る設定はすべてこの形に変換される。
// 接続方式の判定（connector/transportType.ts）、接続処理（connector/*）、OAuth（oauthCredentialIdentity.ts）、
// プール（mcpManager.ts）など MCP 関連のほぼ全モジュールが参照する。

import type { MCPOAuthConfig } from '../mcp/connector/oauth/provider.js';

/** Runtime ownership metadata attached to MCP servers loaded from a plugin. （プラグインから読み込んだ MCP サーバーに付ける、実行時の所有者情報） */
export interface McpPluginOwner {
  name: string;
  path: string;
  id: string;
  version?: string;
  mcpServers?: Record<string, MCPServerConfig>;
}

/**
 * Origin of an MCP server config. Runtime-only metadata — never persisted
 * to disk. See docs/design/mcp-source-model.md.
 *
 * - 'user' / 'local' / 'project' / 'flag' : disk source (governed by trust
 *   gate, project approval, enterprise allowlist, disabled field)
 * - 'dynamic' : runtime injection from ACP session/new or mcp_set_servers
 *   control command (exempt from trust gate; only enterprise allowlist applies)
 *
 * 日本語
 * MCP サーバー設定の出どころ。実行時専用のメタデータで、ディスクには保存しない。
 * docs/design/mcp-source-model.md を参照。
 *
 * - 'user' / 'local' / 'project' / 'flag' : ディスク上の設定由来（フォルダー信頼ゲート、プロジェクト承認、
 *   企業の許可リスト、disabled フィールドの対象になる）
 * - 'dynamic' : ACP の session/new や mcp_set_servers 制御コマンドによる実行時の注入
 *   （信頼ゲートの対象外。企業の許可リストだけが適用される）
 */
export type McpServerScope = 'user' | 'local' | 'project' | 'flag' | 'dynamic';

// 【補足】ツール単位の上書き設定。exposedName はモデルに見せるツール名、alwaysLoad は遅延（lazy）登録の
// 場合でもそのツールだけは常にモデルへ登録するかどうか（tools/tool-exposure.ts、sessionMcpManager.ts 参照）。
export interface McpToolRuntimeOverride {
  exposedName?: string;
  alwaysLoad?: boolean;
}

/** Trusted runtime metadata; JSON configuration cannot supply this symbol. （信頼できる実行時メタデータ。JSON 設定ではこの Symbol を指定できない） */
export const MCP_ENTERPRISE_SOURCE = Symbol('enterprise-mcp-source');

// 【補足】interface ではなく class なのは、`new MCPServerConfig(...)` で生成できるようにするため。
// コンストラクタ引数に `readonly` を付けると、その引数が同名の読み取り専用プロパティになる
// （パラメータプロパティ）。中身が空の `{}` でも全フィールドが自動的に設定される。
// 一方、TypeScript は構造的型付けなので、settings.json から読んだ普通のオブジェクト
// （`{ command: 'npx', args: [...] }`）も同じ形ならこの型として扱える（Java の名前的型付けとの違い）。
export class MCPServerConfig {
  /** Handshake output only; excluded from persistence and connection equality. （ハンドシェイクで得た情報のみ。永続化と接続の同一性比較からは除外） */
  marketplaceMetadata?: McpMarketplaceMetadata;

  constructor(
    // For stdio transport
    // （stdio トランスポート用: 起動コマンド・引数・環境変数・作業ディレクトリ）
    readonly command?: string,
    readonly args?: string[],
    readonly env?: Record<string, string>,
    readonly cwd?: string,
    // For sse transport
    // （SSE トランスポート用の URL。type 指定があればそれに従う）
    readonly url?: string,
    // For streamable http transport
    // （Streamable HTTP トランスポート用の URL と HTTP ヘッダー）
    readonly httpUrl?: string,
    readonly headers?: Record<string, string>,
    // For websocket transport
    // （WebSocket トランスポート用）
    readonly tcp?: string,
    // Transport type (optional, for use with 'url' field)
    // When set to 'http', uses StreamableHTTPClientTransport
    // When set to 'sse', uses SSEClientTransport
    // When set to 'ws', uses WebSocketClientTransport
    // When set to 'sdk', the server runs in the SDK process and is bridged
    //   over the structured-IO control protocol (no command/url required).
    // When omitted, auto-detects transport type
    // Note: 'httpUrl' is deprecated in favor of 'url' + 'type'
    // （トランスポート種別（省略可、'url' と組み合わせて使う）
    // 'http' なら StreamableHTTPClientTransport、'sse' なら SSEClientTransport、
    // 'ws' なら WebSocketClientTransport を使う。
    // 'sdk' の場合、サーバーは SDK のプロセス内で動き、structured-IO 制御プロトコル経由で橋渡しされる
    // （command/url は不要）。
    // 省略時はトランスポート種別を自動判定する。
    // 注: 'httpUrl' は非推奨で、'url' + 'type' の使用が推奨される）
    readonly type?: 'sse' | 'http' | 'ws' | 'sdk',
    // Common
    // （共通: timeout はリクエストのタイムアウト（ミリ秒）、trust はツール実行時の確認を省略するか）
    readonly timeout?: number,
    readonly trust?: boolean,
    // Metadata
    // （メタデータ: 説明、使用するツール/除外するツールの一覧、所有プラグイン）
    readonly description?: string,
    readonly includeTools?: string[],
    readonly excludeTools?: string[],
    readonly plugin?: McpPluginOwner,
    // OAuth configuration
    // （OAuth の設定）
    readonly oauth?: MCPOAuthConfig,
    readonly authProviderType?: AuthProviderType,
    // Dynamic headers helper script
    // （動的にヘッダーを生成するヘルパースクリプト。disabled は無効化フラグ、alwaysAllow は確認なしで許可するツール）
    readonly headersHelper?: string,
    readonly disabled?: boolean,
    readonly alwaysAllow?: string[],
    // Source tag — runtime-only; stripped before persistence. See
    // docs/design/mcp-source-model.md for the per-scope governance matrix.
    // （出どころのタグ — 実行時専用で、永続化の前に取り除かれる。スコープごとの管理ルール表は
    // docs/design/mcp-source-model.md を参照）
    readonly scope?: McpServerScope,
    // Per-tool model-surface overrides keyed by the raw name from tools/list.
    // （ツールごとの、モデルへの見せ方の上書き。キーは tools/list で得た元のツール名）
    readonly toolOverrides?: Record<string, McpToolRuntimeOverride>,
    // Keep this server's tools out of model declarations; reach them through
    // CodeMode discovery or the MCP meta tools.
    // （このサーバーのツールをモデルへのツール宣言に含めない。CodeMode の探索機能や MCP メタツール
    // 経由でたどり着かせる。【補足】ツール数が多いとプロンプトのトークンを圧迫するための遅延読み込み）
    readonly deferred?: boolean,
    // MCP protocol revision requested for this connection; omit for automatic
    // negotiation. See connector/protocolVersion.ts for the accepted values.
    // （この接続で要求する MCP プロトコルのリビジョン。省略すると自動交渉。受け付ける値は
    // connector/protocolVersion.ts を参照）
    readonly protocolVersion?: string,
  ) {}
}

/** Compare configured connection inputs independently of handshake output. （ハンドシェイク結果に左右されずに、設定された接続入力だけを比較するためのもの） */
export function withoutMcpRuntimeMetadata(
  config: MCPServerConfig,
): Omit<MCPServerConfig, 'marketplaceMetadata'> {
  // 【補足】分割代入で marketplaceMetadata を取り除いた残りを返す。戻り値型の Omit<T, K> は
  // 「T から K のプロパティを除いた型」を表すユーティリティ型。
  const { marketplaceMetadata: _metadata, ...connectionConfig } = config;
  return connectionConfig;
}

/**
 * Narrow mutable interface exposing the MCPServerConfig fields that are subject
 * to `${user_config.*}` substitution. Used by the plugin-config substitution
 * layer so that upstream field additions to MCPServerConfig produce compile
 * errors rather than silently being missed.
 *
 * 日本語
 * MCPServerConfig のうち `${user_config.*}` の置換対象になるフィールドだけを公開する、範囲を絞った
 * 書き換え可能なインターフェース。プラグイン設定の置換処理で使う。MCPServerConfig 側にフィールドが
 * 追加されたとき、黙って置換漏れになるのではなくコンパイルエラーになるようにするためのもの。
 */
export interface MCPServerConfigFields {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  httpUrl?: string;
  headers?: Record<string, string>;
}

/**
 * Build a virtual MCPServerConfig for an in-process MCP server hosted by the
 * SDK. The CLI never spawns or dials this server; instead, every JSON-RPC
 * request is ferried back to the SDK over the control protocol
 * (`control_request{subtype:'mcp_message'}`). See
 * {@link ../mcp/sdk-control-client-transport.ts} for the bridge.
 *
 * 日本語
 * SDK がホストするプロセス内 MCP サーバー用の、仮想的な MCPServerConfig を作る。CLI はこのサーバーを
 * 起動も接続もしない。代わりに、すべての JSON-RPC リクエストを制御プロトコル
 * （`control_request{subtype:'mcp_message'}`）で SDK 側へ送り返す。橋渡しの実装は
 * {@link ../mcp/sdk-control-client-transport.ts} を参照。
 * 【補足】コンストラクタは位置引数なので、`/* command *\/` のような行内コメントで各引数の意味を示している。
 */
export function createSdkMcpServerConfig(
  toolOverrides?: Record<string, McpToolRuntimeOverride>,
): MCPServerConfig {
  return new MCPServerConfig(
    /* command */ undefined, // （起動コマンドなし）
    /* args */ undefined, // （引数なし）
    /* env */ undefined, // （環境変数なし）
    /* cwd */ undefined, // （作業ディレクトリなし）
    /* url */ undefined, // （SSE の URL なし）
    /* httpUrl */ undefined, // （HTTP の URL なし）
    /* headers */ undefined, // （ヘッダーなし）
    /* tcp */ undefined, // （WebSocket なし）
    /* type */ 'sdk', // （SDK ホストであることを示す）
    /* timeout */ undefined, // （既定のタイムアウトを使う）
    /* trust */ undefined, // （信頼フラグなし）
    /* description */ undefined, // （説明なし）
    /* includeTools */ undefined, // （ツールの絞り込みなし）
    /* excludeTools */ undefined, // （ツールの除外なし）
    /* plugin */ undefined, // （プラグイン所有ではない）
    /* oauth */ undefined, // （OAuth なし）
    /* authProviderType */ undefined, // （認証プロバイダー指定なし）
    /* headersHelper */ undefined, // （ヘッダー生成スクリプトなし）
    /* disabled */ undefined, // （無効化しない）
    /* alwaysAllow */ undefined, // （自動許可ツールなし）
    /* scope */ undefined, // （出どころのタグなし）
    /* toolOverrides */ toolOverrides, // （ツールごとの上書き（呼び出し元から受け取る））
  );
}

export { AuthProviderType } from '@qwen-code/resource';
