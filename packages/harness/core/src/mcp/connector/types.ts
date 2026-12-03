/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// How a connection to one kind of MCP server is established.
//
// The runtime resolves a config to a {@link McpTransportType} and looks the
// connector up in a map, so one slot can be replaced without the dispatch code
// changing: the runtime never learns what the substitute does differently.
//
// 日本語
// 特定の種類の MCP サーバーへの接続をどう確立するか（コネクターのインターフェース定義）。
//
// ランタイムは設定を {@link McpTransportType} に解決し、Map からコネクターを引く。
// そのため Map の 1 枠を差し替えても振り分け（dispatch）側のコードは変わらず、
// ランタイムは差し替え後のコネクターが何を変えたのかを知らずに済む。
//
// 【補足】このファイルの役割: コネクター（stdio / xcode / http / sdk-hosted）が実装する
// 共通インターフェース McpConnector と、その引数・戻り値の型を定義する。実装は同じディレクトリの
// stdioConnector.ts / httpConnector.ts / xcodeConnector.ts / sdkHostedConnector.ts など。
// 既定の Map は defaultConnectorMap.ts の createDefaultMcpConnectorMap() が作り、
// connectMcpServer.ts が実際の接続時に使う。Java でいう Strategy パターンの Strategy 側にあたる。

import type { Transport  } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import type { McpTransportType } from './transportType.js';
import type { McpClientContext } from '../mcpClientContext.js';
import type { McpProgressReporter } from '../client/progress.js';
import type {
  McpAuthenticationFailure,
  McpTransportConnector,
} from './httpAuthentication.js';

// 【補足】接続要求: どのサーバー（名前と設定）に接続するか。
export interface McpConnectRequest {
  /** Server name as the runtime knows it, used for diagnostics. （ランタイム上のサーバー名。診断メッセージ・ログ用） */
  readonly serverName: string;
  readonly config: MCPServerConfig;
}

// 【補足】接続時の実行コンテキスト。signal は中断シグナル（AbortSignal）で、ユーザーのキャンセルや
// タイムアウト時に接続処理を打ち切るために渡される。cliConfig は CLI 側の設定へのアクセス手段
// （mcpClientContext.ts 参照）。
export interface McpConnectorContext {
  readonly signal?: AbortSignal;
  readonly debugMode: boolean;
  readonly cliConfig: McpClientContext;
}

// 【補足】接続結果。MCP SDK の Transport（メッセージ送受信の土台）を返し、
// 呼び出し側（connectMcpServer.ts）がこれを MCP Client に接続して initialize ハンドシェイクを行う。
export interface McpConnectOutcome {
  readonly transport: Transport;
}

// 【補足】コネクター本体のインターフェース。`authenticate?` のように名前の後ろに `?` が付いたメソッドは
// 「実装しなくてもよい」オプショナルなメンバー（Java の default メソッドとは違い、実装が無ければ undefined）。
export interface McpConnector {
  connect(
    request: McpConnectRequest,
    ctx: McpConnectorContext,
  ): Promise<McpConnectOutcome>;
  /**
   * Second phase after a handshake was rejected. Runs discovery/authentication
   * and retries through the supplied connect callback. Connectors whose
   * transport has no auth flow omit it.
   *
   * 日本語
   * ハンドシェイクが拒否された後の第 2 段階。認証情報の探索（discovery）や認証を行い、
   * 渡された connect コールバック経由で接続を再試行する。トランスポートに認証フローが
   * ないコネクター（stdio など）はこのメソッドを省略する。
   *
   * 【補足】主に http コネクターで、サーバーが 401 を返したときに OAuth 等の認証を行うために使う。
   */
  authenticate?(
    request: McpConnectRequest,
    ctx: McpConnectorContext,
    failure: McpAuthenticationFailure,
    connectTransport: McpTransportConnector,
  ): Promise<void>;
  /**
   * Protocol extensions this connector wants advertised in the initialize
   * handshake. A connector override point for host-specific extensions, so the
   * client and pool carry no product knowledge.
   *
   * 日本語
   * initialize ハンドシェイクで通知（advertise）してほしいプロトコル拡張の一覧。
   * ホスト固有の拡張を差し込むためのオーバーライド箇所で、これによりクライアントや接続プールが
   * 特定製品の知識を持たずに済む。
   */
  clientExtensions?(request: McpConnectRequest): readonly string[];
  /**
   * Receives inbound `notifications/progress` for tool calls made over this
   * connector. Lets a host attach progress reporting without teaching the
   * session-agnostic client about it.
   *
   * 日本語
   * このコネクター経由で行ったツール呼び出しに対する、サーバーからの `notifications/progress`
   * （進捗通知）を受け取る。セッションに依存しないクライアントに手を入れずに、ホストが進捗表示を
   * 付け加えられるようにする。
   */
  readonly progressReporter?: McpProgressReporter;
}

// 【補足】トランスポート種別 → コネクター の読み取り専用 Map（ReadonlyMap は set/delete を型レベルで禁止）。
export type McpConnectorMap = ReadonlyMap<McpTransportType, McpConnector>;


/**
 * Everything a URL-based connector needs before it can build a transport.
 * Exported so a host connector can supply its own — that is the seam a managed
 * gateway uses to replace the endpoint and the authenticated fetch without the
 *
 * 日本語
 * URL ベースのコネクターがトランスポートを組み立てる前に必要なもの一式。
 * ホスト側コネクターが独自に用意できるよう export している。管理型ゲートウェイ（managed gateway）は
 * この継ぎ目（seam）を使って、接続先エンドポイントと認証付き fetch を差し替える。ランタイムは
 * どちらの存在も知らない。
 *
 * 【補足】同名のインターフェースがこのファイルの下にもう一度宣言されている。TypeScript では
 * 同名 interface は「宣言マージ（declaration merging）」で 1 つに合成されるため、エラーにはならない
 * （プロパティの型が同一である必要がある。ここでは import() 型と通常 import の型が同じ MCPServerConfig）。
 * runtime knowing either exists.
 */
export interface McpPreparedHttpConnection {
  /** Config whose `httpUrl`/`url` the transport is built from. （トランスポートの元になる `httpUrl`/`url` を持つ設定） */
  readonly config: import('../mcpServerConfig.js').MCPServerConfig;
  readonly transportOptions: McpUrlTransportOptions;
}

/** Options a URL-based transport is built from. （URL ベースのトランスポートを組み立てる際のオプション。Streamable HTTP 用か SSE 用のどちらか） */
export type McpUrlTransportOptions =
  | import('@modelcontextprotocol/client').StreamableHTTPClientTransportOptions
  | import('@modelcontextprotocol/client').SSEClientTransportOptions;

/**
 * Everything a URL-based connector needs before it can build a transport.
 * Exported so a host connector can supply its own — that is the seam a managed
 * gateway uses to replace the endpoint and the authenticated fetch without the
 *
 * 日本語
 * （上の同名インターフェースと同じ説明）URL ベースのコネクターがトランスポートを組み立てる前に
 * 必要なもの一式。ホスト側コネクターが独自に用意できるよう export している。
 * 【補足】上の宣言と宣言マージされ、結果として 1 つの型になる。
 * runtime knowing either exists.
 */
export interface McpPreparedHttpConnection {
  /** Config whose `httpUrl`/`url` the transport is built from. （トランスポートの元になる `httpUrl`/`url` を持つ設定） */
  readonly config: MCPServerConfig;
  readonly transportOptions: McpUrlTransportOptions;
}
