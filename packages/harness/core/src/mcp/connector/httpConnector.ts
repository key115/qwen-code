/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: URL で接続する MCP サーバー（Streamable HTTP / 旧 SSE / WebSocket）
// 用の標準コネクター HttpMcpConnector を定義する。
// - defaultConnectorMap.ts で 'http' 種別の担当として登録される。
// - 接続準備（URL の環境変数展開・OAuth・ヘッダー）は httpPreparation.ts、
//   401 等を受けたときの認証処理は httpAuthentication.ts、transport の生成は transport/url.ts に任せる。
// - connectMcpServer.ts から connect() / authenticate() が呼ばれる。
import type { Transport  } from '@modelcontextprotocol/client';
import { authenticateHttpConnection } from './httpAuthentication.js';
import { prepareHttpConnection } from './httpPreparation.js';
import { createUrlTransport } from './transport/url.js';
import { WebsocketMcpConnector } from './websocketConnector.js';
import type {
  McpAuthenticationFailure,
  McpTransportConnector,
} from './httpAuthentication.js';
import type {
  McpConnectOutcome,
  McpConnectRequest,
  McpConnector,
  McpConnectorContext,
  McpPreparedHttpConnection,
} from './types.js';

/**
 * Shared setup for every URL-based transport: `${VAR}` expansion in the url
 * fields, an OAuth provider that can refresh mid-session, and headers from
 * `headersHelper`.
 *
 * A free function rather than a base class so `WebsocketMcpConnector` can reuse
 * it without `HttpMcpConnector` having to hold an instance of its own subclass.
 *
 * 日本語
 * URL ベースのすべての transport に共通する準備処理: URL 欄の `${VAR}` 展開、セッション途中でも
 * トークンを更新できる OAuth プロバイダー、`headersHelper` から得るヘッダー。
 *
 * 基底クラスではなく独立した関数にしてあるので、`HttpMcpConnector` が自分のサブクラスの
 * インスタンスを抱えることなく、`WebsocketMcpConnector` もこれを再利用できる。
 *
 * 【注意: 実装との差異】このコメントは httpPreparation.ts の prepareHttpConnection() の説明で、
 * このファイルには対応する関数が無い（関数が別ファイルへ移された後に残ったコメントと思われる）。
 */

/**
 * Standard HTTP-family connector: Streamable HTTP and legacy SSE, with OAuth.
 *
 * `type: 'ws'` is delegated to {@link WebsocketMcpConnector}. Subclassing and
 * overriding {@link HttpMcpConnector.prepareManaged} is the supported way to
 * route some servers to a different endpoint; replacing the `http` slot in the
 * connector map installs the subclass.
 *
 * 日本語
 * 標準の HTTP 系コネクター: Streamable HTTP と旧来の SSE を、OAuth 付きで扱う。
 *
 * `type: 'ws'` は {@link WebsocketMcpConnector} に委譲する。一部のサーバーを別のエンドポイントへ
 * 振り向けたい場合は、サブクラスを作って {@link HttpMcpConnector.prepareManaged} を override する
 * のが想定された方法で、コネクター対応表の `http` 枠を差し替えるとそのサブクラスが使われる。
 */
export class HttpMcpConnector implements McpConnector {
  private readonly websocket = new WebsocketMcpConnector();

  async connect(
    request: McpConnectRequest,
    ctx: McpConnectorContext,
  ): Promise<McpConnectOutcome> {
    // A host subclass gets first refusal: whatever it prepares replaces the
    // standard url expansion / OAuth / headers path entirely.
    // ホストのサブクラスに最初の判断権がある。サブクラスが準備した結果は、標準の
    // URL 展開 / OAuth / ヘッダーの経路を丸ごと置き換える。
    // 【補足】その後の分岐: httpUrl が無く url と type: 'ws' があれば WebSocket へ委譲し、
    // それ以外は prepareHttpConnection() で標準の準備をして transport を作る。
    const managed = await this.prepareManaged(request, ctx);
    if (managed) {
      return {
        transport: this.createUrlTransport(request.serverName, managed),
      };
    }
    const { config } = request;
    if (!config.httpUrl && config.url && config.type === 'ws') {
      return this.websocket.connect(request, ctx);
    }
    const prepared = await prepareHttpConnection(request, ctx);
    return {
      transport: this.createUrlTransport(request.serverName, prepared),
    };
  }

  /**
   * Decides whether a server is reached through a substituted endpoint rather
   * than the one in its config. Returning `undefined` means "no substitution,
   * use the standard preparation". The base implementation always declines.
   *
   * 日本語
   * サーバーに、設定に書かれたものではなく代替のエンドポイント経由で到達させるかを決める。
   * `undefined` を返すと「代替なし、標準の準備を使う」という意味。基底クラスの実装は常に断る（undefined）。
   */
  protected prepareManaged(
    _request: McpConnectRequest,
    _ctx: McpConnectorContext,
  ): Promise<McpPreparedHttpConnection | undefined> {
    return Promise.resolve(undefined);
  }

  // 【補足】接続時に認証エラー（401 など）が起きたとき connectMcpServer.ts から呼ばれる。
  // 実際の OAuth フロー等は httpAuthentication.ts の authenticateHttpConnection() に委譲する。
  // connectTransport は「認証後に transport を作り直して接続を試す」ための関数。
  async authenticate(
    request: McpConnectRequest,
    ctx: McpConnectorContext,
    failure: McpAuthenticationFailure,
    connectTransport: McpTransportConnector,
  ): Promise<void> {
    await authenticateHttpConnection(
      request.serverName,
      request.config,
      ctx.cliConfig,
      failure,
      connectTransport,
    );
  }

  /**
   * Picks the concrete URL transport. Overridable so a host connector can keep
   * the shared preparation and still change which transport is built.
   *
   * 日本語
   * 具体的な URL transport を選んで生成する。override 可能にしてあるので、ホストのコネクターは
   * 共通の準備処理を使ったまま、生成する transport だけを変えられる。
   */
  protected createUrlTransport(
    serverName: string,
    prepared: McpPreparedHttpConnection,
  ): Transport {
    return createUrlTransport(
      serverName,
      prepared.config,
      prepared.transportOptions,
    );
  }
}
