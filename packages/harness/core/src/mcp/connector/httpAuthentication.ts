/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// OAuth recovery for URL-based MCP servers. `HttpMcpConnector` exposes this as
// its authenticate phase: the runtime reports the failed handshake, the
// connector performs discovery/authentication and hands back transports to
// retry through the supplied connect callback.
//
// 日本語
// URL ベースの MCP サーバー向けの OAuth 回復処理。`HttpMcpConnector` はこれを自身の認証フェーズ
// （authenticate）として公開している。ランタイムが失敗したハンドシェイクを報告すると、コネクターが
// OAuth の発見（discovery）と認証を行い、渡された接続コールバックを通して再試行用の transport を返す。
//
// 【補足】このファイルの役割と全体の流れ:
// - 呼び出し元: httpConnector.ts の HttpMcpConnector.authenticate()（さらにその呼び出し元は
//   connectMcpServer.ts の接続処理で、401 などの認証エラーを受けたとき）。
// - authenticateHttpConnection() の大まかな手順:
//   1. ホスト仲介の認可アクションがあればそれを投げ直す（URL を開く処理は UI 側に任せる）。
//   2. 静的 Authorization ヘッダーを設定しているサーバーには OAuth を使わない。
//   3. 「OAuth が必要」と記録し、古い（失効した）トークンを削除する。
//   4. 設定で OAuth が有効でなければ「認証が必要」と通知して終了（例外）。
//   5. WWW-Authenticate ヘッダーから、または well-known エンドポイントの発見で OAuth 設定を得て、
//      ブラウザでの OAuth 認証（MCPOAuthProvider）を行う。
//   6. 得たアクセストークン付きの transport を作り、connectTransport で再接続する
//      （HTTP が 404 なら SSE にフォールバック）。

import type { Transport  } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import { MCPOAuthTokenStorage } from '../oauth-token-storage.js';
import { OAuthUtils } from './oauth/utils.js';
import { MCPOAuthProvider } from './oauth/provider.js';
import { runLogger } from '../../utils/runLogger.js';
import { getMcpErrorMessage } from '../errors.js';
import { findAuthorizationActionError } from '../authError.js';
import { UnauthorizedError } from '../../utils/errors.js';
import {
  mcpClientRequiresOAuth,
  mcpServerRequiresOAuth,
} from '../oauthState.js';
import type { McpClientContext } from '../mcpClientContext.js';
import {
  createSSETransportWithAuth,
  createTransportWithOAuth,
  getStoredOAuthToken,
} from './oauth/transport.js';
import { hasStaticAuthorization } from './transport/support.js';

/** A transport accepted by the connection orchestration for a retry. （再試行のために接続処理の司令塔（orchestration）へ渡す transport を受け取る関数） */
export type McpTransportConnector = (transport: Transport) => Promise<void>;

// 【補足】認証が必要になった接続失敗の情報。error は元のエラー。
export interface McpAuthenticationFailure {
  readonly error: unknown;
  /** The failing transport already returned 404, so retry SSE directly. （失敗した transport が既に 404 を返している＝Streamable HTTP 非対応なので、再試行は直接 SSE で行う） */
  readonly httpReturned404: boolean;
  /** Pool identity, so two same-named servers do not share auth state. （接続プール上の識別子。同名の 2 つのサーバーが認証状態を共有しないようにする） */
  readonly serverKeyId?: string;
}

/**
 * @visiblefortesting
 * Checks if the MCP server configuration has a network transport URL (SSE or HTTP).
 *
 * 日本語
 * MCP サーバー設定がネットワーク transport の URL（SSE または HTTP）を持つかを判定する。
 * 【補足】@visiblefortesting は「テストから使うために公開している」ことを示す目印。
 * `!!` は値を真偽値（boolean）に変換する慣用句。
 */
export function hasNetworkTransport(config: MCPServerConfig): boolean {
  return !!(
    config.url ||
    config.httpUrl ||
    config.type === 'http' ||
    config.type === 'sse' ||
    config.type === 'ws'
  );
}

/**
 * Authenticates a URL-based server after its handshake was rejected. Throws the
 * original failure when authentication is impossible or declined.
 *
 * 日本語
 * ハンドシェイクが拒否された URL ベースのサーバーを認証する。認証が不可能な場合や拒否された場合は、
 * 元の失敗を例外として投げる。
 * 【注意: 実装との差異】実際には元のエラーそのものではなく、多くの場合は新しく作った
 * UnauthorizedError や Error を投げる（認可アクションがある場合のみ元のエラー内のものを投げ直す）。
 */
export async function authenticateHttpConnection(
  serverName: string,
  config: MCPServerConfig,
  cliConfig: McpClientContext,
  failure: McpAuthenticationFailure,
  connectTransport: McpTransportConnector,
): Promise<void> {
  // A typed authorization action already tells the host which URL to open.
  // Running the generic OAuth fallback would replace it with a plain failure.
  // 型付きの認可アクションがあれば、どの URL を開くべきかが既にホストに伝わる。ここで汎用の
  // OAuth フォールバックを走らせると、それが単なる失敗に置き換わってしまう。
  const authorizationAction = findAuthorizationActionError(failure.error);
  if (authorizationAction) throw authorizationAction;

  // Static credentials are never completed or replaced by an OAuth flow.
  // 静的な資格情報を OAuth フローで補完したり置き換えたりすることは決してしない。
  // 【補足】ユーザーが明示的に設定したトークンが拒否されたのなら、設定の誤りとして報告するのが正しい。
  if (hasStaticAuthorization(config.headers)) {
    throw new Error(
      `MCP server '${serverName}' rejected its static Authorization header; OAuth is not used for a server that sets one.`,
    );
  }
  mcpServerRequiresOAuth.set(serverName, true);
  if (failure.serverKeyId) {
    mcpClientRequiresOAuth.set(failure.serverKeyId, true);
  }

  // Clear a stale token so the UI does not report "Authenticated" for a
  // revoked credential.
  // 古いトークンを消しておく。そうしないと、失効した資格情報なのに UI が「認証済み」と表示してしまう。
  await MCPOAuthTokenStorage.forServer(serverName, config).deleteCredentials(
    serverName,
  );

  // Only trigger automatic OAuth when explicitly enabled in config.
  // 自動 OAuth は、設定で明示的に有効化されている場合にだけ起動する。
  // 【補足】showAuthRequiredMessage() は戻り値の型が Promise<never> で、必ず例外を投げる。
  // つまり OAuth が無効ならここで処理は終わり、以降は oauth.enabled の場合だけ実行される。
  if (!config.oauth?.enabled) {
    await showAuthRequiredMessage(serverName, config, cliConfig);
  }

  // 【補足】WWW-Authenticate ヘッダーは、サーバーが「どの認可サーバー・リソースで認証すべきか」を
  // 伝える HTTP ヘッダー。取得できればそれを手がかりに、できなければ URL からの発見で OAuth 設定を得る。
  const wwwAuthenticate = await resolveWwwAuthenticate(
    serverName,
    config,
    failure,
  );
  if (wwwAuthenticate) {
    await authenticateFromHeader(
      serverName,
      config,
      wwwAuthenticate,
      failure.httpReturned404,
      cliConfig,
      connectTransport,
    );
    return;
  }
  await discoverAndAuthenticate(
    serverName,
    config,
    cliConfig,
    connectTransport,
  );
}

/**
 * Extract WWW-Authenticate header from error message string.
 * This is a more robust approach than regex matching.
 *
 * 日本語
 * エラーメッセージ文字列から WWW-Authenticate ヘッダーの値を取り出す。
 * 正規表現 1 本で一致を取るより頑健な方法である。
 * 【補足】実際には複数の正規表現パターン（ヘッダー行形式、JSON 形式、シングルクォート形式）を
 * 順に試している。SDK のエラーにヘッダーがどの形式で埋め込まれていても拾えるようにするため。
 */
function extractWWWAuthenticateHeader(errorString: string): string | null {
  const patterns = [
    /www-authenticate:\s*([^\n\r]+)/i,
    /WWW-Authenticate:\s*([^\n\r]+)/i,
    /"www-authenticate":\s*"([^"]+)"/i,
    /'www-authenticate':\s*'([^']+)'/i,
  ];
  for (const pattern of patterns) {
    const match = errorString.match(pattern);
    if (match) return match[1].trim();
  }
  return null;
}

// 【補足】WWW-Authenticate の値を得る。
// 1. まずエラーメッセージから取り出す。
// 2. 無ければ（かつネットワーク transport なら）サーバーに HEAD リクエストを 5 秒のタイムアウトで送り、
//    401 応答のヘッダーから読む。失敗しても例外にはせず null を返す（後段で発見処理に回る）。
async function resolveWwwAuthenticate(
  serverName: string,
  config: MCPServerConfig,
  failure: McpAuthenticationFailure,
): Promise<string | null> {
  let wwwAuthenticate = extractWWWAuthenticateHeader(
    String(failure.error),
  );
  if (wwwAuthenticate || !hasNetworkTransport(config)) {
    return wwwAuthenticate;
  }

  runLogger.log(
    `No www-authenticate header in error, trying to fetch it from server...`,
  );
  try {
    const urlToFetch = config.httpUrl || config.url!;
    const response = await fetch(urlToFetch, {
      method: 'HEAD',
      headers: { Accept: authenticateProbeAcceptHeader(config, failure) },
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 401) {
      wwwAuthenticate = response.headers.get('www-authenticate');
      if (wwwAuthenticate) {
        runLogger.log(
          `Found www-authenticate header from server: ${wwwAuthenticate}`,
        );
      }
    }
  } catch (fetchError) {
    runLogger.debug(
      `Failed to fetch www-authenticate header: ${getMcpErrorMessage(
        fetchError,
      )}`,
    );
  }
  return wwwAuthenticate;
}

/** The transport that last failed decides which auth scheme to probe for. （直前に失敗した transport の種類によって、どの方式向けに問い合わせるかを決める） */
// 【補足】Accept ヘッダーで Streamable HTTP（application/json）か SSE（text/event-stream）かを示す。
// サーバーによっては Accept によって返す 401 応答（ヘッダー）が変わるため。
function authenticateProbeAcceptHeader(
  config: MCPServerConfig,
  failure: McpAuthenticationFailure,
): string {
  if (config.httpUrl) return 'application/json';
  if (config.type === 'http') return 'application/json';
  if (config.type === 'sse') return 'text/event-stream';
  return failure.httpReturned404 ? 'text/event-stream' : 'application/json';
}

/**
 * Handle automatic OAuth discovery and authentication for a server.
 *
 * 日本語
 * サーバーに対して、OAuth 設定の自動発見と認証を行う。
 * 【補足】手順: WWW-Authenticate から OAuth 設定を発見 → 無ければサーバー URL から発見
 * （OAuthUtils.discoverOAuthConfig）→ 発見した認可 URL・トークン URL 等と設定ファイルの値を合成
 * → MCPOAuthProvider.authenticate() でブラウザを使った認可フローを実行し、トークンを保存する。
 * 失敗は例外にせず診断メッセージを出して false を返す。
 *
 * @returns True if OAuth was successfully configured and authenticated. （OAuth の設定と認証に成功したら true）
 */
async function handleAutomaticOAuth(
  serverName: string,
  config: MCPServerConfig,
  wwwAuthenticate: string,
  cliConfig: McpClientContext,
): Promise<boolean> {
  try {
    runLogger.log(`🔐 '${serverName}' requires OAuth authentication`);

    const serverUrl = config.httpUrl || config.url;

    let oauthConfig = await OAuthUtils.discoverOAuthFromWWWAuthenticate(
      wwwAuthenticate,
      serverUrl,
    );
    if (!oauthConfig && hasNetworkTransport(config)) {
      oauthConfig = await OAuthUtils.discoverOAuthConfig(serverUrl!);
    }
    if (!oauthConfig) {
      cliConfig.emitMcpDiagnostic(
        'error',
        `Could not configure OAuth for '${serverName}'. Check the server's OAuth settings.`,
        undefined,
        serverName,
      );
      return false;
    }

    const oauthAuthConfig = {
      ...config.oauth,
      enabled: true,
      authorizationUrl: oauthConfig.authorizationUrl,
      issuer: oauthConfig.issuer,
      tokenUrl: oauthConfig.tokenUrl,
      scopes: oauthConfig.scopes || [],
      resource: oauthConfig.resource ?? config.oauth?.resource,
      // An explicitly configured client wins over the one advertised by the
      // resource in WWW-Authenticate / protected resource metadata.
      // 設定で明示されたクライアント ID を、WWW-Authenticate や保護リソースのメタデータで
      // リソース側が提示するものより優先する。
      clientId: config.oauth?.clientId || oauthConfig.clientId,
    };

    runLogger.log(`Starting OAuth authentication for server '${serverName}'...`);
    const authProvider = new MCPOAuthProvider(
      MCPOAuthTokenStorage.forServer(serverName, config),
    );
    await authProvider.authenticate(serverName, oauthAuthConfig, serverUrl);
    runLogger.log(`OAuth authentication successful for server '${serverName}'`);
    return true;
  } catch (error) {
    cliConfig.emitMcpDiagnostic(
      'error',
      `Failed to handle automatic OAuth for server '${serverName}': ${getMcpErrorMessage(error)}`,
      error,
      serverName,
    );
    return false;
  }
}

// 【補足】「認証が必要」（または保存済みトークンが拒否された）旨の診断メッセージを出し、
// UnauthorizedError を投げる。戻り値型 Promise<never> は「正常には決して戻らない」ことを表す。
// 投げたエラーは authError.ts の findAuthRequiredError() で認証エラーと判定され、
// サーバーは AUTH_REQUIRED（認証待ち）として保留される。
async function showAuthRequiredMessage(
  serverName: string,
  config: MCPServerConfig,
  cliConfig: McpClientContext,
): Promise<never> {
  const hasRejectedToken = !!(await getStoredOAuthToken(serverName, config));
  const message = hasRejectedToken
    ? `MCP server '${serverName}' rejected the stored OAuth token.`
    : `MCP server '${serverName}' requires authentication.`;
  cliConfig.emitMcpDiagnostic('info', message, undefined, serverName);
  throw new UnauthorizedError(message);
}

// 【補足】WWW-Authenticate ヘッダーが得られた場合の経路: 自動 OAuth → 保存されたトークンを読み直す
// → retryWithOAuth() でトークン付き transport による再接続。
async function authenticateFromHeader(
  serverName: string,
  config: MCPServerConfig,
  wwwAuthenticate: string,
  httpReturned404: boolean,
  cliConfig: McpClientContext,
  connectTransport: McpTransportConnector,
): Promise<void> {
  runLogger.log(
    `Received 401 with www-authenticate header: ${wwwAuthenticate}`,
  );

  const oauthSuccess = await handleAutomaticOAuth(
    serverName,
    config,
    wwwAuthenticate,
    cliConfig,
  );
  if (!oauthSuccess) {
    throw new Error(
      `Failed to handle automatic OAuth for server '${serverName}'`,
    );
  }

  const accessToken = await getStoredOAuthToken(serverName, config);
  if (!accessToken) {
    throw new Error(`Failed to get OAuth token for server '${serverName}'`);
  }
  await retryWithOAuth(
    serverName,
    config,
    accessToken,
    httpReturned404,
    cliConfig,
    connectTransport,
  );
}

async function discoverAndAuthenticate(
  serverName: string,
  config: MCPServerConfig,
  cliConfig: McpClientContext,
  connectTransport: McpTransportConnector,
): Promise<void> {
  // No header found, but we got a 401: only discover when OAuth is enabled.
  // ヘッダーは見つからなかったが 401 は受けた。OAuth が有効な場合にだけ発見処理を行う。
  // 【補足】このあと: サーバー URL から OAuth 設定を発見 → 認証 → トークン付き transport を作り再接続。
  if (!config.oauth?.enabled) {
    await showAuthRequiredMessage(serverName, config, cliConfig);
  }
  if (!hasNetworkTransport(config)) {
    throw new Error(
      `MCP server '${serverName}' requires authentication. Please configure OAuth or check server settings.`,
    );
  }

  runLogger.log(`🔍 Attempting OAuth discovery for '${serverName}'...`);
  const fullServerUrl = config.httpUrl || config.url!;
  const oauthConfig = await OAuthUtils.discoverOAuthConfig(fullServerUrl);
  if (!oauthConfig) {
    throw new Error(
      `OAuth configuration failed for '${serverName}'. Check the server's OAuth settings.`,
    );
  }
  runLogger.log(`Discovered OAuth configuration for server '${serverName}'`);

  const oauthAuthConfig = {
    ...config.oauth,
    enabled: true,
    authorizationUrl: oauthConfig.authorizationUrl,
    issuer: oauthConfig.issuer,
    tokenUrl: oauthConfig.tokenUrl,
    scopes: oauthConfig.scopes || [],
    resource: oauthConfig.resource ?? config.oauth?.resource,
  };

  runLogger.log(`Starting OAuth authentication for server '${serverName}'...`);
  const authProvider = new MCPOAuthProvider(
    MCPOAuthTokenStorage.forServer(serverName, config),
  );
  await authProvider.authenticate(
    serverName,
    oauthAuthConfig,
    config.httpUrl || config.url,
  );

  const accessToken = await getStoredOAuthToken(serverName, config);
  if (!accessToken) {
    throw new Error(`Failed to get OAuth token for server '${serverName}'`);
  }
  const oauthTransport = await createTransportWithOAuth(
    serverName,
    config,
    accessToken,
    cliConfig,
  );
  if (!oauthTransport) {
    throw new Error(
      `Failed to create OAuth transport for server '${serverName}'`,
    );
  }
  await connectTransport(oauthTransport);
}

// 【補足】アクセストークン付きで再接続する。
// - 最初から 404（HTTP 非対応）と分かっていれば SSE で接続する。
// - そうでなければ Streamable HTTP で試し、404 が返り、かつ設定で type も httpUrl も指定されていない
//   （自動判定に任されている）場合だけ SSE にフォールバックする。
async function retryWithOAuth(
  serverName: string,
  config: MCPServerConfig,
  accessToken: string,
  httpReturned404: boolean,
  cliConfig: McpClientContext,
  connectTransport: McpTransportConnector,
): Promise<void> {
  if (httpReturned404) {
    runLogger.log(
      `Retrying SSE connection to '${serverName}' with OAuth token...`,
    );
    await connectSseWithOAuth(
      serverName,
      config,
      accessToken,
      cliConfig,
      connectTransport,
    );
    runLogger.log(
      `Successfully connected to '${serverName}' using SSE with OAuth.`,
    );
    return;
  }

  runLogger.log(`Retrying connection to '${serverName}' with OAuth token...`);
  const httpTransport = await createTransportWithOAuth(
    serverName,
    config,
    accessToken,
    cliConfig,
  );
  if (!httpTransport) {
    throw new Error(
      `Failed to create OAuth transport for server '${serverName}'`,
    );
  }

  try {
    await connectTransport(httpTransport);
    runLogger.log(
      `Successfully connected to '${serverName}' using HTTP with OAuth.`,
    );
  } catch (httpError) {
    // If HTTP+OAuth returns 404 and auto-detection is enabled, try SSE+OAuth.
    // HTTP+OAuth が 404 を返し、自動判定が有効なら、SSE+OAuth を試す。
    if (
      String(httpError).includes('404') &&
      config.url &&
      !config.type &&
      !config.httpUrl
    ) {
      runLogger.log(`HTTP with OAuth returned 404, trying SSE with OAuth...`);
      await connectSseWithOAuth(
        serverName,
        config,
        accessToken,
        cliConfig,
        connectTransport,
      );
      runLogger.log(
        `Successfully connected to '${serverName}' using SSE with OAuth.`,
      );
      return;
    }
    throw httpError;
  }
}

// 【補足】トークン付きの SSE transport を作って接続を試す。
async function connectSseWithOAuth(
  serverName: string,
  config: MCPServerConfig,
  accessToken: string,
  cliConfig: McpClientContext,
  connectTransport: McpTransportConnector,
): Promise<void> {
  const transport = await createSSETransportWithAuth(
    serverName,
    config,
    accessToken,
    cliConfig,
  );
  await connectTransport(transport);
}
