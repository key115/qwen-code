/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー向け OAuth 2.0 認証フローの中核（MCPOAuthProvider）。
// 「ユーザーにブラウザでログインしてもらい、アクセストークンを取得・保存する」までを担当する。
// 主な流れ（authenticate()）:
//   1. OAuth 設定の補完（設定に無ければ MCP サーバー URL から ./utils.ts で自動検出）
//   2. 必要なら動的クライアント登録（RFC 7591）で client_id を取得
//   3. PKCE パラメーターを生成し、認可 URL を組み立ててブラウザを開く
//   4. localhost のコールバックサーバーで認可コードを受け取り、トークンと交換
//   5. トークンをストレージ（OS キーチェーン等）に保存
// その他、保存済みトークンの有効性確認と更新（getValidToken / getValidOAuthToken）も提供する。
// 主な呼び出し元: ../../../tools/mcp-auth-tool.ts（モデルが呼ぶ認証ツール）、
// ../../sessionMcpManager/sessionMcpManager.ts、./token-provider.ts、./transport.ts。
import * as crypto from 'node:crypto';
import { URL } from 'node:url';
import { openBrowserSecurely } from '../../../utils/secure-browser-launcher.js';
import { unmanagedRequest } from '../../../utils/fetch.js';
import type { OAuthToken } from '../../token-storage/types.js';

// 【補足】OAuth 関連の HTTP リクエスト（クライアント登録など）のタイムアウト（30 秒）。
const OAUTH_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Optional metadata passed to a custom MCP OAuth browser opener. Lets the
 * host correlate a browser-open request with the triggering MCP server.
 *
 * 日本語
 * カスタムの MCP OAuth ブラウザオープナーに渡される任意のメタデータ。ホストが、ブラウザを開く
 * 要求とそれを引き起こした MCP サーバーとを対応付けられるようにする。
 */
export interface McpOAuthBrowserOpenMeta {
  flowId?: string;
  serverName?: string;
  state?: string;
  scopes?: string[];
  redirectUri?: string;
}

/**
 * Possible return values from a custom {@link McpOAuthBrowserOpener}.
 *
 * - `void` / `undefined` — default: the opener only displayed the URL; the
 *   cli waits on its own local callback server to receive the redirect.
 * - `{ token }` — the host completed the entire OAuth flow out-of-band
 *   and hands the cli a ready token. The cli skips the callback server and
 *   code exchange, saves the token, and returns.
 * - `{ code, state? }` — the host already obtained the authorization code
 *   (e.g. the user pasted it back). The cli skips the callback server and
 *   proceeds directly to token exchange using this code.
 * - `{ callbackUrl }` — the host got the full redirect URL back (typical
 *   "paste the callback URL" flow). The cli parses `code` / `state` out of
 *   its query string and proceeds as above.
 *
 * When a code/state is supplied, the cli validates `state` against the
 * PKCE state it generated and throws on mismatch.
 *
 * 日本語
 * カスタムの {@link McpOAuthBrowserOpener} が返し得る値。
 *
 * - `void` / `undefined` — 既定: オープナーは URL を表示しただけ。CLI は自前のローカル
 *   コールバックサーバーでリダイレクトを受け取るのを待つ。
 * - `{ token }` — ホストが OAuth フロー全体を別経路（out-of-band）で完了させ、完成した
 *   トークンを CLI に渡す。CLI はコールバックサーバーとコード交換を省略し、トークンを保存して戻る。
 * - `{ code, state? }` — ホストが既に認可コードを取得している（例: ユーザーが貼り付けた）。
 *   CLI はコールバックサーバーを省略し、このコードで直接トークン交換へ進む。
 * - `{ callbackUrl }` — ホストがリダイレクト URL 全体を受け取った（典型的な「コールバック URL を
 *   貼り付ける」フロー）。CLI はそのクエリ文字列から `code` / `state` を取り出し、上と同様に進む。
 *
 * code/state が渡された場合、CLI は自身が生成した PKCE の state と `state` を照合し、
 * 一致しなければ例外を投げる（CSRF 対策）。
 * 【補足】`|` で連結したユニオン型。どの形かはプロパティの有無（'token' in result 等）で判別する。
 */
export type McpOAuthBrowserOpenResult =
  | { token: OAuthToken }
  | { code: string; state?: string }
  | { callbackUrl: string };

/**
 * Signature for a process-scoped MCP OAuth browser opener. When set via
 * {@link setMcpOAuthBrowserOpener}, the provider calls this instead of
 * `openBrowserSecurely` — typically installed by the StructuredIO session
 * so an Electron / SDK host can drive the user-agent step itself.
 *
 * Contract:
 *   - Resolve with `void` once the host has started showing the URL. The
 *     cli keeps its local callback server running and exchanges the code
 *     when the redirect arrives.
 *   - Resolve with a {@link McpOAuthBrowserOpenResult} to short-circuit the
 *     local callback server — useful when the redirect URI cannot hit the
 *     cli's `localhost:PORT` (remote / headless hosts, paste-the-URL UX).
 *   - Throw to fall back to the default browser launcher.
 *
 * 日本語
 * プロセス単位で設定する MCP OAuth ブラウザオープナーの関数シグネチャ。
 * {@link setMcpOAuthBrowserOpener} で設定すると、プロバイダーは `openBrowserSecurely` の代わりに
 * これを呼ぶ。通常は StructuredIO セッションが設定し、Electron / SDK のホストがユーザーエージェント
 * （ブラウザ）の操作を自分で行えるようにする。
 *
 * 契約:
 *   - ホストが URL の表示を始めたら `void` で resolve する。CLI はローカルのコールバックサーバーを
 *     動かし続け、リダイレクトが届いたらコードを交換する。
 *   - {@link McpOAuthBrowserOpenResult} で resolve すると、ローカルのコールバックサーバーを
 *     使わずに済ませられる。リダイレクト URI が CLI の `localhost:PORT` に届かない場合
 *     （リモート／ヘッドレス環境、URL を貼り付ける UX）に有用。
 *   - 例外を投げると、既定のブラウザ起動処理にフォールバックする。
 * 【補足】実際の設定箇所: ../../oauthOpenerRegistry.ts。
 */
export type McpOAuthBrowserOpener = (
  authUrl: string,
  meta: McpOAuthBrowserOpenMeta,
) => Promise<void | McpOAuthBrowserOpenResult>;

// 【補足】モジュールレベルの変数（プロセス全体で 1 つ。Java の static フィールドに相当）。
let customBrowserOpener: McpOAuthBrowserOpener | null = null;

/**
 * Install (or clear) a process-scoped MCP OAuth browser opener. Pass
 * `null` to restore the default `openBrowserSecurely` behaviour.
 *
 * 日本語
 * プロセス単位の MCP OAuth ブラウザオープナーを設定（または解除）する。`null` を渡すと
 * 既定の `openBrowserSecurely` の動作に戻る。
 */
export function setMcpOAuthBrowserOpener(
  opener: McpOAuthBrowserOpener | null,
): void {
  customBrowserOpener = opener;
}

/** Internal: returns the currently installed opener, for testing. （内部用: 現在設定されているオープナーを返す。テスト用） */
export function getMcpOAuthBrowserOpener(): McpOAuthBrowserOpener | null {
  return customBrowserOpener;
}
import { MCPOAuthTokenStorage } from '../../oauth-token-storage.js';
import { lockMcpOAuthCredential } from '../../oauthFileLock.js';
import type { FileLock } from '../../../utils/fileLock.js';
import { getErrorMessage, FatalCancellationError } from '../../../utils/errors.js';
import {
  OAuthUtils,
  ResourceMismatchError,
  buildMcpClientMetadata,
} from './utils.js';
import { coreEvents } from '../../../utils/events.js';
import { runLogger } from '../../../utils/runLogger.js';
import { getConsentForOauth } from '../../../utils/authConsent.js';
import {
  generatePKCEParams,
  startCallbackServer,
  getPortFromUrl,
  buildAuthorizationUrl,
  exchangeCodeForToken,
  isInvalidCredentialsError,
  refreshAccessToken as refreshAccessTokenShared,
  REDIRECT_PATH,
  type OAuthFlowConfig,
  type OAuthTokenResponse,
  type PKCEParams,
} from '../../../utils/oauth-flow.js';

// Re-export types that were moved to oauth-flow.ts for backward compatibility.
// 日本語: oauth-flow.ts へ移動した型を、後方互換のためここから再エクスポートする。
export type {
  OAuthAuthorizationResponse,
  OAuthTokenResponse,
} from '../../../utils/oauth-flow.js';

/**
 * OAuth configuration for an MCP server.
 *
 * 日本語: MCP サーバー用の OAuth 設定。
 * 【補足】settings.json の mcpServers.<name>.oauth に書く値、または自動検出の結果。主なフィールド:
 *   clientId/clientSecret = クライアント資格情報、authorizationUrl = 認可エンドポイント、
 *   tokenUrl = トークンエンドポイント、issuer = 発行者、scopes = 要求するスコープ、
 *   audiences = トークンの宛先、redirectUri = リダイレクト先、registrationUrl = 動的登録エンドポイント、
 *   resource = RFC 8707 の resource パラメーター。
 */
export interface MCPOAuthConfig {
  enabled?: boolean; // Whether OAuth is enabled for this server （このサーバーで OAuth を有効にするか）
  clientId?: string;
  clientSecret?: string;
  authorizationUrl?: string;
  issuer?: string;
  tokenUrl?: string;
  scopes?: string[];
  audiences?: string[];
  redirectUri?: string;
  tokenParamName?: string; // For SSE connections, specifies the query parameter name for the token （SSE 接続でトークンを渡すクエリパラメーター名）
  registrationUrl?: string;
  // Fixed port for OAuth callback (for servers requiring pre-registered redirect URIs).
  // 日本語: OAuth コールバック用の固定ポート（リダイレクト URI の事前登録が必要なサーバー向け）。
  callbackPort?: number;
  resource?: string;
}

/**
 * Opt-in behaviour switches for {@link MCPOAuthProvider.authenticate}.
 *
 * Default (no options) preserves the historical interactive flow: prompt
 * for consent, open a browser, wait for the callback. Callers running in
 * contexts without a TTY/browser (the `mcp_<server>_authenticate`
 * pseudo-tool, `-p` / print mode) can pass these to surface the URL to the
 * model instead of opening a browser.
 *
 * 日本語
 * {@link MCPOAuthProvider.authenticate} の動作を切り替える任意指定（オプトイン）のスイッチ。
 *
 * 何も指定しなければ従来の対話型フローのまま: 同意を求め、ブラウザを開き、コールバックを待つ。
 * TTY やブラウザが無い状況で実行する呼び出し元（`mcp_<server>_authenticate` 疑似ツールや
 * `-p` / print モード）は、これらを指定することでブラウザを開く代わりに URL をモデルに提示できる。
 */
export interface MCPAuthenticateOptions {
  flowId?: string;
  /** Checked under the credential lock and immediately before persistence. （認証情報ロックの取得中、かつ保存の直前にチェックされる。例外を投げれば保存を中止できる） */
  beforeTokenCommit?: () => void;
  /**
   * Skip `openBrowserSecurely` and the accompanying "Opening your browser…"
   * banner. The caller is responsible for relaying {@link onAuthUrl} to the
   * user (typically via a tool_result the model then narrates).
   *
   * 日本語
   * `openBrowserSecurely` と、それに伴う「ブラウザを開いています…」の表示を省略する。
   * {@link onAuthUrl} をユーザーに伝えるのは呼び出し元の責任（通常は tool_result で返し、
   * モデルがそれを説明する）。
   */
  skipBrowserOpen?: boolean;
  /**
   * Skip the interactive consent dialog. The caller is asserting that
   * consent was already granted out-of-band (e.g. the model was instructed
   * by the user to call this tool).
   *
   * 日本語
   * 対話式の同意ダイアログを省略する。呼び出し元は、同意が別経路で既に得られていることを
   * 保証する（例: ユーザーがモデルにこのツールを呼ぶよう指示した）。
   */
  skipConsent?: boolean;
  /**
   * Fires exactly once, synchronously, as soon as the authorization URL has
   * been built — before awaiting the OAuth callback. Enables a URL-first
   * pattern where the caller can race this callback against the full flow
   * and return the URL to the model immediately while the callback server
   * continues running in the background.
   *
   * 日本語
   * 認可 URL が組み立てられた直後、OAuth コールバックを待つ前に、同期的にちょうど 1 回呼ばれる。
   * 「URL 先行」パターンを可能にする: 呼び出し元はこのコールバックとフロー全体を競わせ
   * （Promise.race）、コールバックサーバーをバックグラウンドで動かしたまま URL をすぐモデルに返せる。
   */
  onAuthUrl?: (authUrl: string) => void;
  /**
   * Receives human-readable progress messages (e.g. "Opening your browser…").
   * When provided, messages are delivered here instead of broadcast via
   * `coreEvents.emitFeedback` — so an in-dialog caller (MCP browser) can
   * render them inline without also polluting the chat transcript.
   *
   * 日本語
   * 人が読む進捗メッセージ（例: 「ブラウザを開いています…」）を受け取る。指定すると、メッセージは
   * `coreEvents.emitFeedback` で全体に通知される代わりにここへ届く。これにより、ダイアログ内の
   * 呼び出し元（MCP ブラウザ）がチャット履歴を汚さずにインライン表示できる。
   */
  onMessage?: (message: string) => void;
  /**
   * The host receives the OAuth redirect itself and hands it back through the
   * custom browser opener (`setMcpOAuthBrowserOpener`). No local callback
   * server is started — the host's listener owns the redirect port — and the
   * flow fails instead of falling back to the system browser when no opener
   * takes it. Requires `config.redirectUri`.
   *
   * 日本語
   * ホストが OAuth のリダイレクトを自分で受け取り、カスタムブラウザオープナー
   * （`setMcpOAuthBrowserOpener`）経由で返す。ローカルのコールバックサーバーは起動しない
   * （リダイレクト先のポートはホストのリスナーが持っている）。オープナーが引き受けなければ、
   * システムのブラウザにフォールバックせずにフローは失敗する。`config.redirectUri` が必須。
   */
  hostDeliversCallback?: boolean;
}

/**
 * Dynamic client registration request (RFC 7591).
 *
 * 日本語: 動的クライアント登録のリクエスト（RFC 7591）。
 */
export interface OAuthClientRegistrationRequest {
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  scope?: string;
}

/**
 * Dynamic client registration response (RFC 7591).
 *
 * 日本語: 動的クライアント登録のレスポンス（RFC 7591）。
 */
export interface OAuthClientRegistrationResponse {
  client_id: string;
  client_secret?: string;
  client_id_issued_at?: number;
  client_secret_expires_at?: number;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  scope?: string;
}

/**
 * Provider for handling OAuth authentication for MCP servers.
 *
 * 日本語: MCP サーバーの OAuth 認証を扱うプロバイダー。
 * 【補足】tokenStorage はトークンの保存先。テストではモックを渡せるよう引数で差し替え可能
 * （省略時は既定のストレージ。TypeScript ではデフォルト引数で簡易な DI を行うことが多い）。
 */
export class MCPOAuthProvider {
  private readonly tokenStorage: MCPOAuthTokenStorage;

  constructor(tokenStorage: MCPOAuthTokenStorage = new MCPOAuthTokenStorage()) {
    this.tokenStorage = tokenStorage;
  }

  /**
   * Register a client dynamically with the OAuth server.
   *
   * @param serverName The name of the MCP server, used for client_name
   * @param registrationUrl The client registration endpoint URL
   * @param config OAuth configuration
   * @param redirectPort The port to use for the redirect URI
   * @returns The registered client information
   *
   * 日本語
   * OAuth サーバーにクライアントを動的に登録する。
   * 引数の訳: serverName = MCP サーバー名（client_name に使う）、registrationUrl = クライアント登録
   * エンドポイントの URL、config = OAuth 設定、redirectPort = リダイレクト URI に使うポート。
   * 戻り値: 登録されたクライアント情報（client_id など）。
   * 【補足】事前に client_id を発行してもらわなくても、サーバーが登録エンドポイントを公開していれば
   * CLI が自分で登録して client_id を得られる。HTTP エラー時は本文付きで例外を投げる。
   */
  private async registerClient(
    serverName: string,
    registrationUrl: string,
    config: MCPOAuthConfig,
    redirectPort: number,
  ): Promise<OAuthClientRegistrationResponse> {
    const redirectUri =
      config.redirectUri || `http://localhost:${redirectPort}${REDIRECT_PATH}`;

    const registrationRequest: OAuthClientRegistrationRequest =
      buildMcpClientMetadata(serverName, {
        redirect_uris: [redirectUri],
        scope: config.scopes?.join(' ') || '',
      }) as OAuthClientRegistrationRequest;

    const response = await unmanagedRequest(
      registrationUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(registrationRequest),
      },
      { timeoutMs: OAUTH_REQUEST_TIMEOUT_MS },
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Client registration failed: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    return (await response.json()) as OAuthClientRegistrationResponse;
  }

  /**
   * Discover OAuth configuration from an MCP server URL.
   *
   * @param mcpServerUrl The MCP server URL
   * @returns OAuth configuration if discovered, null otherwise
   *
   * 日本語
   * MCP サーバーの URL から OAuth 設定を検出する。
   * 引数 mcpServerUrl: MCP サーバーの URL。戻り値: 検出できれば OAuth 設定、できなければ null。
   */
  private async discoverOAuthFromMCPServer(
    mcpServerUrl: string,
  ): Promise<MCPOAuthConfig | null> {
    // Use the full URL with path preserved for OAuth discovery
    // 日本語: OAuth 検出にはパスを保持した完全な URL を使う
    return OAuthUtils.discoverOAuthConfig(mcpServerUrl);
  }

  // 【補足】クライアント登録のために、issuer（または認可エンドポイント URL）から認可サーバー
  // メタデータを探す。URL の形はサーバー製品ごとにまちまちなので、候補を複数作って順に試す:
  //   例: http://host/realms/r/protocol/openid-connect/auth を受け取ったら
  //     候補1: http://host（オリジン）
  //     候補2: http://host/realms/r（OIDC 固有の末尾パスを除去したもの）
  //     候補3: 末尾が v2.0 のようなバージョンなら、それを除いたパス
  // 最初に取得できた候補を採用し、全滅なら例外。
  // 戻り値型の `NonNullable<Awaited<ReturnType<typeof ...>>>` は「その関数の戻り値（Promise を
  // 剥がし、null を除いた型）」を型レベルで取り出す書き方。
  private async discoverAuthServerMetadataForRegistration(
    issuer: string,
  ): Promise<{
    issuerUrl: string;
    metadata: NonNullable<
      Awaited<ReturnType<typeof OAuthUtils.discoverAuthorizationServerMetadata>>
    >;
  }> {
    const authUrl = new URL(issuer);

    // Preserve path components for issuers with path-based discovery (e.g., Keycloak)
    // Extract issuer by removing the OIDC protocol-specific path suffix
    // For example: http://localhost:8888/realms/my-realm/protocol/openid-connect/auth
    //           -> http://localhost:8888/realms/my-realm
    //
    // 日本語
    // パスベースの検出を行う issuer（例: Keycloak）のため、パス部分を保持する。
    // OIDC プロトコル固有の末尾パスを取り除いて issuer を取り出す。
    // 例: http://localhost:8888/realms/my-realm/protocol/openid-connect/auth
    //   -> http://localhost:8888/realms/my-realm
    const oidcPatterns = [
      '/protocol/openid-connect/auth',
      '/protocol/openid-connect/authorize',
      '/oauth2/authorize',
      '/oauth/authorize',
      '/authorize',
    ];

    let pathname = authUrl.pathname.replace(/\/$/, ''); // Trim trailing slash （末尾のスラッシュを除去）
    for (const pattern of oidcPatterns) {
      if (pathname.endsWith(pattern)) {
        pathname = pathname.slice(0, -pattern.length);
        break;
      }
    }

    const issuerCandidates = new Set<string>();
    issuerCandidates.add(authUrl.origin);

    if (pathname) {
      issuerCandidates.add(`${authUrl.origin}${pathname}`);

      const versionSegmentPattern = /^v\d+(\.\d+)?$/i;
      const segments = pathname.split('/').filter(Boolean);
      const lastSegment = segments.at(-1);
      if (lastSegment && versionSegmentPattern.test(lastSegment)) {
        const withoutVersionPath = segments.slice(0, -1);
        if (withoutVersionPath.length) {
          issuerCandidates.add(
            `${authUrl.origin}/${withoutVersionPath.join('/')}`,
          );
        }
      }
    }

    // URI-template issuers (e.g. Entra ID's `{tenantid}`) are not fetchable
    // discovery URLs; keep the concrete origin/path candidates only.
    // 日本語: URI テンプレート形式の issuer（例: Entra ID の `{tenantid}`）は取得可能な検出 URL では
    // ないので、具体的なオリジン／パスの候補だけを残す。
    const attemptedIssuers = Array.from(issuerCandidates).filter(
      (candidate) => !/[{}]/.test(candidate),
    );
    let selectedIssuer = attemptedIssuers[0];
    let discoveredMetadata: NonNullable<
      Awaited<ReturnType<typeof OAuthUtils.discoverAuthorizationServerMetadata>>
    > | null = null;

    for (const issuer of attemptedIssuers) {
      runLogger.debug(`   Trying issuer URL: ${issuer}`);
      const metadata =
        await OAuthUtils.discoverAuthorizationServerMetadata(issuer);
      if (metadata) {
        selectedIssuer = issuer;
        discoveredMetadata = metadata;
        break;
      }
    }

    if (!discoveredMetadata) {
      throw new Error(
        `Failed to fetch authorization server metadata for client registration (attempted issuers: ${attemptedIssuers.join(', ')})`,
      );
    }

    runLogger.debug(`   Selected issuer URL: ${selectedIssuer}`);
    return {
      issuerUrl: selectedIssuer,
      metadata: discoveredMetadata,
    };
  }

  /**
   * The authorization-page resource: the server address the user configured.
   * Metadata-discovered resources are not substituted for it.
   *
   * 日本語
   * 認可ページに渡す resource: ユーザーが設定したサーバーアドレスそのもの。メタデータから
   * 検出した resource で置き換えることはしない。
   * 【補足】URL が不正なら警告して undefined（resource パラメーターなしで続行）。
   */
  private buildResourceParam(mcpServerUrl?: string): string | undefined {
    if (!mcpServerUrl) return undefined;
    try {
      return OAuthUtils.buildResourceParameter(mcpServerUrl);
    } catch (error) {
      runLogger.warn(
        `Could not add resource parameter: ${getErrorMessage(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Refresh an access token using a refresh token.
   *
   * @param config OAuth configuration
   * @param refreshToken The refresh token
   * @param tokenUrl The token endpoint URL
   * @returns The new token response
   *
   * 日本語
   * リフレッシュトークンを使ってアクセストークンを更新する。
   * 引数の訳: config = OAuth 設定、refreshToken = リフレッシュトークン、tokenUrl = トークン
   * エンドポイントの URL。戻り値: 新しいトークンレスポンス。
   */

  async refreshAccessToken(
    config: MCPOAuthConfig,
    refreshToken: string,
    tokenUrl: string,
    signal?: AbortSignal,
  ): Promise<OAuthTokenResponse> {
    if (!config.clientId) {
      throw new Error('Missing required clientId for token refresh');
    }

    // Refreshes carry no resource (Work's gateway expects none).
    // 日本語: 更新リクエストには resource を付けない（Work のゲートウェイが付けないことを前提としているため）。
    // 【補足】実際の HTTP 処理は ../../../utils/oauth-flow.ts の refreshAccessToken に委譲する。
    // signal があるときだけ「resource 引数 = undefined, signal」を末尾に追加している。
    return refreshAccessTokenShared(
      {
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        scopes: config.scopes,
        audiences: config.audiences,
      },
      refreshToken,
      tokenUrl,
      ...((signal ? [undefined, signal] : []) as [string?, AbortSignal?]),
    );
  }

  /**
   * Perform the full OAuth authorization code flow with PKCE.
   *
   * @param serverName The name of the MCP server
   * @param config OAuth configuration
   * @param mcpServerUrl Optional MCP server URL for OAuth discovery
   * @param options Optional behaviour switches for callers (e.g. the
   *   `mcp_<server>_authenticate` pseudo-tool) that want to surface the auth
   *   URL to the model instead of opening a browser themselves.
   * @returns The obtained OAuth token
   *
   * 日本語
   * PKCE を使った OAuth 認可コードフローを最初から最後まで実行する。
   * 引数の訳: serverName = MCP サーバー名、config = OAuth 設定、mcpServerUrl = OAuth 検出に使う
   * MCP サーバー URL（任意）、options = 呼び出し元（例: `mcp_<server>_authenticate` 疑似ツール）向けの
   * 動作スイッチ。ブラウザを自分で開く代わりに認可 URL をモデルへ提示したい場合に使う。
   * 戻り値: 取得した OAuth トークン。
   *
   * 【補足】処理の流れ:
   *   1. beforeTokenCommit 指定時は、現在の保存済みトークンを「期待値」として控える
   *      （保存直前に別経路で変わっていないか確認するため）
   *   2. 認可 URL が未設定なら、MCP サーバーに HEAD リクエストを送り、401 の WWW-Authenticate
   *      ヘッダーから設定を検出。だめなら well-known エンドポイントで標準検出
   *   3. PKCE パラメーター生成 → コールバックサーバー起動（ポート確保）
   *   4. authorizeAndExchange() でクライアント登録・ブラウザ操作・コード交換
   *   5. 成功・失敗にかかわらず finally でコールバックサーバーを閉じる
   * PKCE（Proof Key for Code Exchange）: ランダムな code_verifier のハッシュを認可時に送り、
   * トークン交換時に元の値を送ることで、認可コードを横取りされても使えないようにする仕組み。
   */
  async authenticate(
    serverName: string,
    config: MCPOAuthConfig,
    mcpServerUrl?: string,
    options: MCPAuthenticateOptions = {},
  ): Promise<OAuthToken> {
    const expectedToken = options.beforeTokenCommit
      ? ((await this.tokenStorage.getCredentials(serverName))?.token ?? null)
      : undefined;
    if (options.hostDeliversCallback && !config.redirectUri) {
      throw new Error('hostDeliversCallback requires config.redirectUri');
    }

    // If no authorization URL is provided, try to discover OAuth configuration
    // 日本語: 認可 URL が指定されていなければ、OAuth 設定の検出を試みる
    if (!config.authorizationUrl && mcpServerUrl) {
      runLogger.debug(`Starting OAuth for MCP server "${serverName}"…
✓ No authorization URL; using OAuth discovery`);

      // First check if the server requires authentication via WWW-Authenticate header
      // 日本語: まず、サーバーが WWW-Authenticate ヘッダーで認証を要求しているか確認する
      // 【補足】HEAD リクエストで 401 を受け取り、ヘッダー内の resource_metadata から PRM を辿る。
      // 307（リダイレクト）でもヘッダーを見るのは、一部サーバーの挙動に合わせたもの【推測】。
      try {
        const headers: HeadersInit = OAuthUtils.isSSEEndpoint(mcpServerUrl)
          ? { Accept: 'text/event-stream' }
          : { Accept: 'application/json' };

        const response = await unmanagedRequest(
          mcpServerUrl,
          { method: 'HEAD', headers },
          { timeoutMs: OAUTH_REQUEST_TIMEOUT_MS },
        );

        if (response.status === 401 || response.status === 307) {
          const wwwAuthenticate = response.headers.get('www-authenticate');

          if (wwwAuthenticate) {
            const discoveredConfig =
              await OAuthUtils.discoverOAuthFromWWWAuthenticate(
                wwwAuthenticate,
                mcpServerUrl,
              );
            if (discoveredConfig) {
              // Merge discovered config with existing config, preserving clientId and clientSecret
              // 日本語: 検出した設定を既存の設定にマージする。clientId と clientSecret は既存のものを残す
              config = {
                ...config,
                authorizationUrl: discoveredConfig.authorizationUrl,
                issuer: discoveredConfig.issuer,
                tokenUrl: discoveredConfig.tokenUrl,
                scopes: config.scopes || discoveredConfig.scopes || [],
                resource: discoveredConfig.resource ?? config.resource,
                // Preserve existing client credentials; fall back to the
                // client_id advertised by the resource, if any.
                // 日本語: 既存のクライアント資格情報を保持する。無ければ、リソースが通知した client_id を使う。
                clientId: config.clientId || discoveredConfig.clientId,
                clientSecret: config.clientSecret,
              };
            }
          }
        }
      } catch (error) {
        // Re-throw security validation errors
        // 日本語: セキュリティ検証のエラーは再送出する（それ以外の失敗はログのみで、次の検出方法へ進む）
        if (error instanceof ResourceMismatchError) {
          throw error;
        }

        runLogger.debug(
          `Failed to check endpoint for authentication requirements: ${getErrorMessage(error)}`,
        );
      }

      // If we still don't have OAuth config, try the standard discovery
      // 日本語: まだ OAuth 設定が得られていなければ、標準の検出（well-known エンドポイント）を試す
      if (!config.authorizationUrl) {
        const discoveredConfig =
          await this.discoverOAuthFromMCPServer(mcpServerUrl);
        if (discoveredConfig) {
          // Merge discovered config with existing config, preserving clientId and clientSecret
          // 日本語: 検出した設定を既存の設定にマージする。clientId と clientSecret は既存のものを残す
          config = {
            ...config,
            authorizationUrl: discoveredConfig.authorizationUrl,
            tokenUrl: discoveredConfig.tokenUrl,
            issuer: discoveredConfig.issuer,
            scopes: config.scopes || discoveredConfig.scopes || [],
            registrationUrl: discoveredConfig.registrationUrl,
            resource: discoveredConfig.resource ?? config.resource,
            // Preserve existing client credentials
            // 日本語: 既存のクライアント資格情報を保持する
            clientId: config.clientId,
            clientSecret: config.clientSecret,
          };
        } else {
          throw new Error(
            'Failed to discover OAuth configuration from MCP server',
          );
        }
      }
    }

    // Generate PKCE parameters
    // 日本語: PKCE パラメーター（code_verifier / code_challenge / state）を生成する
    const pkceParams = generatePKCEParams();

    // Determine preferred port: explicit callbackPort takes precedence,
    // then fall back to extracting from redirectUri.
    // 日本語: 優先ポートを決める。明示された callbackPort を優先し、無ければ redirectUri から取り出す。
    const preferredPort =
      config.callbackPort ?? getPortFromUrl(config.redirectUri);

    // Start callback server first to allocate port
    // This ensures we only create one server and eliminates race conditions.
    // When the host delivers the callback its own listener owns the redirect
    // port, so none of ours may sit on it.
    //
    // When skipBrowserOpen is set, the caller (typically the pseudo-tool in
    // -p mode) is surfacing the URL to the model rather than driving the
    // browser themselves. In that case the user may never complete the flow
    // from the same process, so we unref the server / timeout to let the
    // event loop exit naturally once the main logic finishes.
    //
    // 日本語
    // ポートを確保するため、先にコールバックサーバーを起動する。こうすればサーバーは 1 つだけで済み、
    // 競合状態（race condition）も無くなる。ホストがコールバックを受け取る場合は、リダイレクト先の
    // ポートをホストのリスナーが持っているので、こちらのサーバーはそこに立ててはならない。
    //
    // skipBrowserOpen が指定されている場合、呼び出し元（通常は -p モードの疑似ツール）はブラウザを
    // 自ら操作するのではなく URL をモデルに提示している。その場合ユーザーは同じプロセス内でフローを
    // 完了しないかもしれないので、サーバーとタイムアウトを unref し、メイン処理の終了後に
    // イベントループが自然に終了できるようにする。
    // 【補足】unref() は Node.js の機能で「このタイマー／サーバーだけが残っていてもプロセスを
    // 終了してよい」という印を付ける。
    const callbackServer = options.hostDeliversCallback
      ? undefined
      : startCallbackServer(pkceParams.state, preferredPort, {
          unref: options.skipBrowserOpen ?? false,
        });
    try {
      return await this.authorizeAndExchange(
        serverName,
        config,
        mcpServerUrl,
        options,
        pkceParams,
        callbackServer,
        expectedToken,
      );
    } finally {
      // Every exit frees the port: a cancel, a refused consent, a failed
      // registration, as well as a finished flow.
      // 日本語: どの終わり方でもポートを解放する: キャンセル、同意拒否、登録失敗、そして正常完了。
      callbackServer?.close();
    }
  }

  /**
   * The part of {@link authenticate} that runs while the callback server (if
   * any) is up: client registration, the browser step, and the code exchange.
   *
   * 日本語
   * {@link authenticate} のうち、コールバックサーバー（あれば）が動いている間に実行する部分:
   * クライアント登録、ブラウザでの操作、認可コードの交換。
   *
   * 【補足】処理の流れ:
   *   1. リダイレクト用ポートを確定（コールバックサーバーの実ポート、無ければ redirectUri のポート）
   *   2. clientId が無ければ動的クライアント登録（登録 URL が無ければ issuer から検出）
   *   3. 必須設定（clientId / authorizationUrl / tokenUrl）を検証し、認可 URL を組み立てる
   *   4. 同意確認（skipConsent でなければダイアログ）→ onAuthUrl で URL を通知
   *   5. ブラウザを開く（カスタムオープナー優先、失敗時は既定のブラウザ）
   *   6. オープナーがトークンを返したら保存して終了。コード／コールバック URL を返したらそれを使い、
   *      何も返さなければコールバックサーバーへのリダイレクトを待つ
   *   7. 認可コードをトークンに交換し、保存して返す
   */
  private async authorizeAndExchange(
    serverName: string,
    config: MCPOAuthConfig,
    mcpServerUrl: string | undefined,
    options: MCPAuthenticateOptions,
    pkceParams: PKCEParams,
    callbackServer: ReturnType<typeof startCallbackServer> | undefined,
    expectedToken?: OAuthToken | null,
  ): Promise<OAuthToken> {
    const {
      skipBrowserOpen = false,
      skipConsent = false,
      hostDeliversCallback = false,
      onAuthUrl,
      onMessage,
    } = options;
    // Route progress messages to the caller-supplied handler when present,
    // otherwise broadcast via the shared feedback bus (default behaviour for
    // tool/structuredIO callers that do want transcript entries).
    // 日本語: 進捗メッセージは、呼び出し元がハンドラーを渡していればそこへ送り、無ければ共有の
    // フィードバックバスで全体通知する（履歴に残したいツール／structuredIO 呼び出し元向けの既定動作）。
    const displayMessage = (message: string) => {
      if (onMessage) {
        onMessage(message);
        return;
      }
      coreEvents.emitFeedback('info', message);
    };

    // The port feeds client registration and the auth URL; both prefer
    // config.redirectUri, so without a server of ours it is only a fallback.
    // 日本語: このポートはクライアント登録と認可 URL に使われる。どちらも config.redirectUri を優先するので、
    // 自前のサーバーが無い場合はあくまで予備の値。
    // 【補足】callbackServer.port は Promise（サーバーが listen を完了してから実ポートが決まる。
    // ポート 0 を指定すると OS が空きポートを割り当てるため）。
    let redirectPort = getPortFromUrl(config.redirectUri) ?? 0;
    if (callbackServer) {
      redirectPort = await callbackServer.port;
      runLogger.debug(`Callback server listening on port ${redirectPort}`);
    }

    // If no client ID is provided, try dynamic client registration
    // 日本語: クライアント ID が無ければ、動的クライアント登録を試みる
    if (!config.clientId) {
      let registrationUrl = config.registrationUrl;

      // If no registration URL was previously discovered, try to discover it
      // 日本語: 登録 URL がまだ検出されていなければ、検出を試みる
      if (!registrationUrl) {
        // Use the issuer to discover registration endpoint
        // 日本語: issuer を使って登録エンドポイントを検出する
        if (!config.issuer) {
          throw new Error('Cannot perform dynamic registration without issuer');
        }

        runLogger.debug('→ Attempting dynamic client registration...');
        const { metadata: authServerMetadata } =
          await this.discoverAuthServerMetadataForRegistration(config.issuer);
        registrationUrl = authServerMetadata.registration_endpoint;
      }

      // Register client if registration endpoint is available
      // 日本語: 登録エンドポイントがあればクライアントを登録する
      // 【補足】得た client_id / client_secret は config に直接書き込む（引数オブジェクトの変更）。
      if (registrationUrl) {
        const clientRegistration = await this.registerClient(
          serverName,
          registrationUrl,
          config,
          redirectPort,
        );

        config.clientId = clientRegistration.client_id;
        if (clientRegistration.client_secret) {
          config.clientSecret = clientRegistration.client_secret;
        }

        runLogger.debug('✓ Dynamic client registration successful');
      } else {
        throw new Error(
          'No client ID provided and dynamic registration not supported',
        );
      }
    }

    // Validate configuration
    // 日本語: 設定を検証する（検出・登録を経ても必須項目が欠けていればエラー）
    if (!config.clientId || !config.authorizationUrl || !config.tokenUrl) {
      throw new Error(
        'Missing required OAuth configuration after discovery and registration',
      );
    }

    // Build flow config for shared utilities
    // 日本語: 共通ユーティリティ（oauth-flow.ts）用のフロー設定を組み立てる
    const flowConfig: OAuthFlowConfig = {
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      authorizationUrl: config.authorizationUrl,
      tokenUrl: config.tokenUrl,
      scopes: config.scopes,
      audiences: config.audiences,
      redirectUri: config.redirectUri,
    };

    // The authorization page names the user-configured MCP address.
    // 日本語: 認可ページには、ユーザーが設定した MCP のアドレスを resource として渡す。
    const resource = this.buildResourceParam(mcpServerUrl);
    const authUrl = buildAuthorizationUrl(
      flowConfig,
      pkceParams,
      redirectPort,
      resource,
    );

    // Consent: when skipConsent is true the caller (typically the
    // mcp_<server>_authenticate pseudo-tool) is asserting that the model's
    // explicit invocation of that tool IS the consent signal — no interactive
    // dialog is needed or possible (e.g. in -p / non-interactive mode).
    //
    // 日本語
    // 同意確認: skipConsent が true の場合、呼び出し元（通常は mcp_<server>_authenticate 疑似ツール）は
    // 「モデルがそのツールを明示的に呼び出したこと自体が同意の合図である」と主張している。対話式の
    // ダイアログは不要であり、そもそも表示できない（例: -p / 非対話モード）。
    // 【補足】同意を拒否されたら FatalCancellationError（ユーザーによる取り消しを表す専用エラー）を投げる。
    if (!skipConsent) {
      const userConsent = await getConsentForOauth(
        `Authentication required for MCP Server: '${serverName}.'`,
      );
      if (!userConsent) {
        throw new FatalCancellationError('Authentication cancelled by user.');
      }
    }

    // Surface the URL to the caller as soon as it's built. When
    // skipBrowserOpen is set, the caller (e.g. pseudo-tool) is responsible
    // for relaying the URL to the user — so don't ALSO print a
    // "opening browser…" banner, which would be misleading.
    //
    // 日本語
    // URL ができたらすぐに呼び出し元へ知らせる。skipBrowserOpen 指定時は、呼び出し元（例: 疑似ツール）が
    // URL をユーザーに伝える責任を持つので、誤解を招く「ブラウザを開いています…」の表示は「さらに」
    // 出すことはしない。
    onAuthUrl?.(authUrl);

    // Captured outside the browser-open branch so the code/token/callbackUrl
    // returned by a custom opener can short-circuit the callback server.
    // 日本語: ブラウザを開く分岐の外で受け取っておく。カスタムオープナーが返した code/token/callbackUrl で
    // コールバックサーバーを経由せずに済ませられるようにするため。
    let openerResult: McpOAuthBrowserOpenResult | null = null;

    if (!skipBrowserOpen) {
      displayMessage(`→ Opening your browser for OAuth sign-in...

If the browser does not open, copy and paste this URL into your browser:
${authUrl}

💡 TIP: Triple-click to select the entire URL, then copy and paste it into your browser.
⚠️  Make sure to copy the COMPLETE URL - it may wrap across multiple lines.`);

      // Prefer a host-installed opener (StructuredIO / SDK scenarios) so the
      // authorization step can happen in an Electron BrowserWindow, deep
      // link, or paste-the-URL flow instead of a local system browser. If
      // the opener throws, fall back to the default launcher so
      // single-process usage still works.
      //
      // 日本語
      // ホストが設定したオープナー（StructuredIO / SDK の場合）を優先する。これにより認可の操作を、
      // ローカルのシステムブラウザではなく Electron の BrowserWindow、ディープリンク、URL 貼り付けフローで
      // 行える。オープナーが例外を投げたら既定の起動処理にフォールバックし、単一プロセスでの利用も動くようにする。
      // 【補足】delegated = オープナーが処理を引き受けたかどうか。
      let delegated = false;
      if (customBrowserOpener) {
        try {
          const result = await customBrowserOpener(authUrl, {
            ...(options.flowId ? { flowId: options.flowId } : {}),
            serverName,
            state: pkceParams.state,
            scopes: config.scopes,
            redirectUri: config.redirectUri,
          });
          delegated = true;
          if (result) openerResult = result;
        } catch (error) {
          // Nobody else would receive the redirect: a browser opened here
          // could never complete the flow.
          // 日本語: 他に誰もリダイレクトを受け取らない状況なので、ここでブラウザを開いてもフローは決して完了しない。
          // 【補足】hostDeliversCallback か flowId 指定時はホスト経由が前提なので、フォールバックせず失敗させる。
          if (hostDeliversCallback || options.flowId) throw error;
          runLogger.warn(
            'Custom MCP OAuth browser opener failed, falling back:',
            getErrorMessage(error),
          );
        }
      }
      if (!delegated && (hostDeliversCallback || options.flowId)) {
        throw new Error('No host is handling the OAuth callback');
      }
      if (!delegated) {
        try {
          await openBrowserSecurely(authUrl);
        } catch (error) {
          runLogger.warn(
            'Failed to open browser automatically:',
            getErrorMessage(error),
          );
        }
      }
    }

    // If the opener supplied a ready token, save and return immediately.
    // The local callback server is no longer needed.
    // 日本語: オープナーが完成したトークンを返したら、保存してすぐに戻る。ローカルのコールバックサーバーはもう不要。
    // 【補足】トークンに issuer が無く設定にあれば補う。beforeTokenCommit があるときだけ、保存処理に
    // 「直前チェック関数」と「期待する現トークン」を追加引数として渡す。

    if (openerResult && 'token' in openerResult) {
      try {
        const openerToken: OAuthToken = {
          ...openerResult.token,
          ...(openerResult.token.issuer || !config.issuer
            ? {}
            : { issuer: config.issuer }),
        };
        await this.tokenStorage.saveToken(
          serverName,
          openerToken,
          config.clientId,
          config.tokenUrl,
          mcpServerUrl,
          resource,
          ...((options.beforeTokenCommit
            ? [options.beforeTokenCommit, expectedToken]
            : []) as [(() => void)?, (OAuthToken | null)?]),
        );
        runLogger.debug('✓ Token provided by opener saved for MCP server.');
      } catch (saveError) {
        runLogger.error(
          'Failed to save opener-provided auth token.',
          saveError,
        );
        throw saveError;
      }
      return openerResult.token;
    }

    // Extract an authorization code from the opener result when provided —
    // either directly (`{code, state?}`) or by parsing a full callback URL
    // the host pasted back (`{callbackUrl}`).
    // 日本語: オープナーの結果があれば、そこから認可コードを取り出す。直接（`{code, state?}`）か、
    // ホストが貼り付け返したコールバック URL 全体（`{callbackUrl}`）を解析するかのどちらか。
    let code: string;
    if (openerResult) {
      code = extractCodeFromOpenerResult(openerResult, pkceParams.state);
    } else if (!callbackServer) {
      throw new Error('The host returned no OAuth callback');
    } else {
      // Default: wait for the local callback server to receive the redirect.
      // 日本語: 既定: ローカルのコールバックサーバーがリダイレクトを受け取るのを待つ。
      // 【補足】ユーザーがブラウザでログインを終えるまでここで await し続ける（タイムアウトはサーバー側で管理）。
      const response = await callbackServer.response;
      code = response.code;
    }

    runLogger.debug('✓ Authorization code received, exchanging for tokens...');

    // Exchange code for tokens
    // The token exchange carries no resource (Work's gateway expects none).
    // 日本語: 認可コードをトークンと交換する。トークン交換リクエストには resource を付けない
    // （Work のゲートウェイが付けないことを前提としているため）。
    // 【補足】PKCE の code_verifier をここで送り、認可時の code_challenge と照合される。
    const tokenResponse = await exchangeCodeForToken(
      flowConfig,
      code,
      pkceParams.codeVerifier,
      redirectPort,
    );

    // Convert to our token format
    // 日本語: このアプリのトークン形式に変換する（expires_in の残り秒数 → expiresAt の絶対時刻ミリ秒）
    if (!tokenResponse.access_token) {
      throw new Error('No access token received from token endpoint');
    }

    const token: OAuthToken = {
      accessToken: tokenResponse.access_token,
      tokenType: tokenResponse.token_type || 'Bearer',
      refreshToken: tokenResponse.refresh_token,
      scope: tokenResponse.scope,
    };

    if (tokenResponse.expires_in) {
      token.expiresAt = Date.now() + tokenResponse.expires_in * 1000;
    }
    if (config.issuer) {
      token.issuer = config.issuer;
    }

    // Save token
    // 日本語: トークンを保存する
    try {
      await this.tokenStorage.saveToken(
        serverName,
        token,
        config.clientId,
        config.tokenUrl,
        mcpServerUrl,
        resource,
        ...((options.beforeTokenCommit
          ? [options.beforeTokenCommit, expectedToken]
          : []) as [(() => void)?, (OAuthToken | null)?]),
      );
      runLogger.debug('✓ Authentication successful! Token saved.');

      // Verify token was saved
      // 日本語: トークンが保存されたことを確認する（読み直せなくても警告ログのみで処理は続行）
      const savedToken = await this.tokenStorage.getCredentials(serverName);
      if (savedToken && savedToken.token && savedToken.token.accessToken) {
        // Avoid leaking token material; log a short SHA-256 fingerprint instead.
        // 日本語: トークンの中身を漏らさないよう、代わりに SHA-256 の短い指紋（先頭 8 桁）をログに出す。
        const tokenFingerprint = crypto
          .createHash('sha256')
          .update(savedToken.token.accessToken)
          .digest('hex')
          .slice(0, 8);
        runLogger.debug(
          `✓ Token verification successful (fingerprint: ${tokenFingerprint})`,
        );
      } else {
        runLogger.warn(
          'Token verification failed: token not found or invalid after save',
        );
      }
    } catch (saveError) {
      runLogger.error('Failed to save auth token.', saveError);
      throw saveError;
    }

    return token;
  }

  /**
   * Get a valid access token for an MCP server, refreshing if necessary.
   *
   * @param serverName The name of the MCP server
   * @param config OAuth configuration
   * @returns A valid access token or null if not authenticated
   *
   * 日本語
   * MCP サーバー用の有効なアクセストークンを取得する。必要なら更新する。
   * 引数の訳: serverName = MCP サーバー名、config = OAuth 設定。
   * 戻り値: 有効なアクセストークン。認証されていなければ null。
   * 【補足】呼び出し元の例: ./transport.ts の getStoredOAuthToken()。
   */
  async getValidToken(
    serverName: string,
    config: MCPOAuthConfig,
  ): Promise<string | null> {
    return (
      (await this.getValidOAuthToken(serverName, config))?.accessToken ?? null
    );
  }

  /**
   * Like {@link getValidToken}, with the whole token (access, refresh,
   * expiry). After a refresh it is the refreshed token itself, so a caller
   * gets it even when it could not be saved.
   *
   * 日本語
   * {@link getValidToken} と同様だが、トークン全体（アクセストークン、リフレッシュトークン、
   * 有効期限）を返す。更新した場合は更新後のトークンそのものを返すので、保存に失敗した場合でも
   * 呼び出し元はそれを受け取れる。
   * 【補足】判定: 保存なし → null / 期限内 → そのまま返す / 期限切れでリフレッシュトークン・clientId・
   * tokenUrl が揃っていれば refreshTokenWithLock() で更新 / それ以外 → null。
   * 呼び出し元: ./token-provider.ts の refreshedToken()（先回りの更新）など。
   */
  async getValidOAuthToken(
    serverName: string,
    config: MCPOAuthConfig,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    runLogger.debug(`Getting valid token for server: ${serverName}`);
    const credentials = await this.tokenStorage.getCredentials(serverName);
    signal?.throwIfAborted();

    if (!credentials) {
      runLogger.debug(`No credentials found for server: ${serverName}`);
      return null;
    }

    const { token } = credentials;
    runLogger.debug(
      `Found token for server: ${serverName}, expired: ${this.tokenStorage.isTokenExpired(token)}`,
    );

    // Check if token is expired
    // 日本語: トークンが期限切れかどうかを確認する
    if (!this.tokenStorage.isTokenExpired(token)) {
      runLogger.debug(`Returning valid token for server: ${serverName}`);
      return token;
    }

    // Try to refresh if we have a refresh token.
    // Use a cross-process file lock to serialize refresh across multiple CLI
    // instances — prevents race conditions where concurrent refreshes
    // invalidate a one-time-use refresh_token.
    //
    // 日本語
    // リフレッシュトークンがあれば更新を試みる。複数の CLI インスタンス間で更新処理を直列化するため、
    // プロセス間ファイルロックを使う。同時に更新すると一度しか使えない refresh_token が無効化される、
    // という競合状態を防ぐ。
    // 【補足】リフレッシュトークンのローテーション（使うたびに新しい値が発行され古い値は無効になる）を
    // 採用するサーバーでは、2 プロセスが同じ値で同時に更新すると片方が失敗し、最悪ログアウト扱いになる。
    if (token.refreshToken && config.clientId && credentials.tokenUrl) {
      return this.refreshTokenWithLock(
        serverName,
        config,
        credentials.tokenUrl,
        credentials.mcpServerUrl,
        signal,
      );
    }

    return null;
  }

  /**
   * Refresh an expired token with cross-process locking.
   *
   * Uses proper-lockfile to serialize token refresh across multiple CLI
   * instances. Implements double-check locking: after acquiring the lock,
   * re-reads the token to see if another process already refreshed it.
   *
   * 日本語
   * プロセス間ロックを使って期限切れトークンを更新する。
   *
   * proper-lockfile を使い、複数の CLI インスタンス間でトークン更新を直列化する。ダブルチェック
   * ロッキングを実装している: ロック取得後にトークンを読み直し、他のプロセスが既に更新済みでないか確認する。
   *
   * 【補足】処理の流れ:
   *   1. 認証情報ごとのロックを取得。取れなければ（他プロセスが長く保持中）、その間に保存された
   *      有効なトークンがあればそれを返し、無ければ null
   *   2. ロック下で読み直し: 削除済みなら null、既に期限内なら（他プロセスが更新済み）それを返す
   *   3. ロックを失っていないか確認（失っていれば他プロセスが同じトークンを使用中かもしれない）
   *   4. リフレッシュを実行し、新トークンを「元トークンがまだ保存されている場合のみ」保存
   *   5. 失敗時、サーバーが「認証情報が無効」と答えた場合だけ保存済みトークンを削除
   *   6. finally で必ずロックを解放
   */
  private async refreshTokenWithLock(
    serverName: string,
    config: MCPOAuthConfig,
    tokenUrl: string,
    mcpServerUrl?: string,
    signal?: AbortSignal,
  ): Promise<OAuthToken | null> {
    let refreshLock: FileLock;
    try {
      // One lock per stored credential, shared with every other process.
      // 日本語: 保存済み認証情報 1 つにつきロック 1 つ。他のすべてのプロセスと共有される。
      refreshLock = await lockMcpOAuthCredential(
        'refresh',
        this.tokenStorage.credentialKey(serverName),
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      // Another process held the refresh lock longer than we wait. If it
      // stored a token meanwhile, that token is the answer: refreshing again
      // with the same refresh token is the race the lock exists to prevent.
      // 日本語: 待機時間を超えて他プロセスが更新ロックを保持していた。その間にそのプロセスがトークンを
      // 保存していれば、それが答え。同じリフレッシュトークンで再度更新することこそ、ロックが防ぎたい競合である。
      const refreshed = await this.tokenStorage
        .getCredentials(serverName)
        .catch(() => null);
      if (refreshed && !this.tokenStorage.isTokenExpired(refreshed.token)) {
        runLogger.debug(
          `Token for MCP server ${serverName} was refreshed elsewhere while waiting for the lock`,
        );
        return refreshed.token;
      }
      runLogger.warn(
        `Token refresh for MCP server ${serverName} is busy elsewhere: ${getErrorMessage(error)}`,
      );
      return null;
    }
    let storedToken: OAuthToken | undefined;
    try {
      signal?.throwIfAborted();
      // Double-check: another process may have refreshed while we waited
      // 日本語: ダブルチェック: 待っている間に他のプロセスが更新したかもしれない
      const freshCredentials =
        await this.tokenStorage.getCredentials(serverName);
      if (!freshCredentials) {
        // Cleared while this waited: there is nothing to refresh.
        // 日本語: 待っている間に削除された。更新するものは何もない。
        return null;
      }
      storedToken = freshCredentials.token;
      if (!this.tokenStorage.isTokenExpired(storedToken)) {
        runLogger.debug(
          `Token for ${serverName} was already refreshed by another process`,
        );
        return storedToken;
      }

      // The latest refresh token: another process may have stored a new one.
      // 日本語: 最新のリフレッシュトークン（他のプロセスが新しいものを保存したかもしれないので読み直した値を使う）。
      const currentRefreshToken = storedToken.refreshToken;
      if (!currentRefreshToken) {
        return null;
      }

      // A lost refresh lock may mean a peer is already spending this token.
      // 日本語: 更新ロックを失っているなら、他のプロセスが既にこのトークンを使っているかもしれない。
      // 【補足】その場合は自分では更新せず、保存済みの有効なトークンがあればそれを使う。
      try {
        refreshLock.assertHeld();
      } catch {
        const refreshed = await this.tokenStorage
          .getCredentials(serverName)
          .catch(() => null);
        if (refreshed && !this.tokenStorage.isTokenExpired(refreshed.token)) {
          return refreshed.token;
        }
        return null;
      }

      runLogger.log(`Refreshing expired token for MCP server: ${serverName}`);

      const newTokenResponse = await this.refreshAccessToken(
        config,
        currentRefreshToken,
        tokenUrl,
        ...(signal ? [signal] : []),
      );
      signal?.throwIfAborted();

      // Update stored token
      // 日本語: 保存するトークンを組み立てる。サーバーが新しいリフレッシュトークンやスコープを
      // 返さなかった場合は、元の値を引き継ぐ。
      const newToken: OAuthToken = {
        accessToken: newTokenResponse.access_token,
        tokenType: newTokenResponse.token_type,
        refreshToken: newTokenResponse.refresh_token || currentRefreshToken,
        scope: newTokenResponse.scope || storedToken.scope,
      };

      if (newTokenResponse.expires_in) {
        newToken.expiresAt = Date.now() + newTokenResponse.expires_in * 1000;
      }
      const issuer = storedToken.issuer ?? config.issuer;
      if (issuer) {
        newToken.issuer = issuer;
      }

      try {
        const saved = await this.tokenStorage.saveRefreshedToken(
          serverName,
          storedToken,
          newToken,
          config.clientId,
          tokenUrl,
          mcpServerUrl,
          ...((signal ? [undefined, () => signal.throwIfAborted()] : []) as [
            string?,
            (() => void)?,
          ]),
        );
        if (!saved) {
          // Cleared or signed in again while refreshing: that is the newer
          // state, so it is what counts.
          // 日本語: 更新中に削除または再サインインされた。そちらが新しい状態なので、そちらを優先する。
          runLogger.debug(
            `Refreshed token for MCP server ${serverName} dropped: its sign-in changed meanwhile`,
          );
          return (
            (await this.tokenStorage.getCredentials(serverName))?.token ?? null
          );
        }
      } catch (saveError) {
        signal?.throwIfAborted();
        // The refresh worked; only keeping it did not. The stored credentials
        // are not invalid, so they stay, and the fresh token still serves now.
        // 日本語: 更新自体は成功し、保存だけが失敗した。保存済みの認証情報は無効ではないので残し、
        // 新しいトークンは今回の用途には引き続き使える。
        runLogger.warn(
          `Refreshed token for MCP server ${serverName} could not be saved: ${getErrorMessage(saveError)}`,
        );
      }

      return newToken;
    } catch (error) {
      signal?.throwIfAborted();
      coreEvents.emitFeedback('error', 'Failed to refresh auth token.', error);
      // Only an answer that the credentials are invalid removes them, and
      // only while they are still the ones refreshed. Any other failure — the
      // network, the server — says nothing about them: they stay for the
      // next attempt.
      //
      // 日本語
      // 認証情報が無効だという回答（例: invalid_grant）があった場合に限り、しかもそれがまだ更新対象の
      // 認証情報である間だけ、削除する。それ以外の失敗（ネットワークやサーバーの障害）は認証情報について
      // 何も語らないので、次の試行のために残す。
      if (storedToken && isInvalidCredentialsError(error)) {
        await this.tokenStorage
          .deleteInvalidToken(serverName, storedToken)
          .catch((deleteError) => {
            runLogger.warn(
              `Invalid token for MCP server ${serverName} could not be removed: ${getErrorMessage(deleteError)}`,
            );
          });
      }
      return null;
    } finally {
      await refreshLock.release().catch((error) => {
        runLogger.warn(
          `[mcp-oauth] refresh lock for ${serverName} could not be released`,
          error,
        );
      });
    }

  }
}

/**
 * Extract `code` from a non-token opener result, validating `state` against
 * the PKCE state the cli generated. Accepts either a raw {code, state?} or
 * a full callback URL ({callbackUrl}).
 *
 * 日本語
 * トークン以外のオープナー結果から `code` を取り出し、CLI が生成した PKCE の state と `state` を
 * 照合する。生の {code, state?} と、コールバック URL 全体（{callbackUrl}）のどちらも受け付ける。
 * 【補足】引数型の `Exclude<Union, { token: OAuthToken }>` は「ユニオン型から token 形を除いた型」。
 * コールバック URL に error パラメーターがあれば（ユーザーが拒否した等）その内容で例外を投げる。
 */
function extractCodeFromOpenerResult(
  result: Exclude<McpOAuthBrowserOpenResult, { token: OAuthToken }>,
  expectedState: string,
): string {
  let code: string;
  let state: string | undefined;

  if ('callbackUrl' in result) {
    let parsed: URL;
    try {
      parsed = new URL(result.callbackUrl);
    } catch {
      throw new Error(
        `OAuth opener returned an invalid callbackUrl: ${result.callbackUrl}`,
      );
    }
    const error = parsed.searchParams.get('error');
    if (error) {
      const description = parsed.searchParams.get('error_description');
      throw new Error(
        description
          ? `OAuth error: ${error} — ${description}`
          : `OAuth error: ${error}`,
      );
    }
    const pastedCode = parsed.searchParams.get('code');
    if (!pastedCode) {
      throw new Error(
        'OAuth opener returned a callbackUrl without a `code` parameter',
      );
    }
    code = pastedCode;
    state = parsed.searchParams.get('state') ?? undefined;
  } else {
    code = result.code;
    state = result.state;
  }

  // State is optional on the wire (host may not echo it), but if present it
  // MUST match — mismatch indicates CSRF or mixed-up concurrent flows.
  // 日本語: state は通信上は省略可能（ホストが返さないこともある）が、あるなら必ず一致しなければならない。
  // 不一致は CSRF 攻撃か、同時進行中の別フローとの取り違えを示す。

  if (state !== undefined && state !== expectedState) {
    throw new Error('OAuth state mismatch — possible CSRF or mixed flow');
  }

  return code;
}
