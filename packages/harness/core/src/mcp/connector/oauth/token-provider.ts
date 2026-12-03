/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP SDK の HTTP トランスポートに渡す OAuthClientProvider の実装。
// SDK はリクエストのたびに tokens() でアクセストークンを取得し、401 を受けたりトークンが
// 期限切れなら自分でリフレッシュして saveTokens() を呼ぶ。このクラスはその保存・取得を
// OS キーチェーン等の永続ストレージ（../../oauth-token-storage.ts）に橋渡しする。
// - 生成元: ../httpPreparation.ts（OAuth 設定のある HTTP 接続を準備するとき、authProvider として渡す）。
// - 対話的なブラウザ認証（redirectToAuthorization）は行わない。初回サインインは ./provider.ts の
//   MCPOAuthProvider.authenticate() が担当し、ここは「既にあるトークンの供給と更新」専門。
// - 難所は並行性: 複数リクエストの同時取得、他プロセス・他経路での再サインインや削除と競合しても、
//   古いトークンで新しい状態を上書きしないよう「世代番号（generation）」と「手渡したトークン
//   （handedOut）」で管理している。
import type {
  OAuthClientInformationContext,
  OAuthClientMetadata,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import type { OAuthClientProvider  } from '@modelcontextprotocol/client';
import { MCPOAuthProvider, type MCPOAuthConfig } from './provider.js';
import { MCPOAuthTokenStorage } from '../../oauth-token-storage.js';
import type { OAuthToken } from '../../token-storage/types.js';
import { buildMcpClientMetadata } from './utils.js';
import { runLogger } from '../../../utils/runLogger.js';
import { BRAND_PROTOCOL_NAMESPACE } from '../../../config/brand.js';

/**
 * Dynamically provides OAuth tokens to the SDK transport on every request,
 * enabling automatic token refresh when tokens expire mid-session.
 *
 * 日本語
 * リクエストのたびに SDK のトランスポートへ OAuth トークンを動的に提供し、セッション途中で
 * トークンが期限切れになっても自動更新できるようにする。
 */
export class McpOAuthTokenProvider implements OAuthClientProvider {
  private readonly mcpAuthProvider: MCPOAuthProvider;
  private readonly tokenStorage: MCPOAuthTokenStorage;
  private cachedToken?: StoredOAuthTokens;
  private cacheExpiresAt = 0;
  private cachedClientId?: string;
  private cachedClientIssuer?: string;
  /** Bumped by every save and clear; see {@link fetchTokens}. （保存・削除のたびに増える世代番号。{@link fetchTokens} 参照） */
  private generation = 0;
  /** The fetch in progress, shared by concurrent callers. （進行中の取得処理。同時に呼んだ呼び出し元で共有する） */
  private pending?: Promise<StoredOAuthTokens | undefined>;
  /**
   * The token behind what {@link tokens} last handed out, taken as the one
   * an SDK refresh started from. The SDK may run two refreshes at once; a
   * late one can then be matched to a token handed out after it began. The
   * stored-state check bounds the damage: only a token this instance handed
   * out can be replaced or removed.
   *
   * 日本語
   * {@link tokens} が最後に手渡したもの（の元になったトークン）。SDK のリフレッシュはこのトークンを
   * 起点に始まったものとみなす。SDK は 2 つのリフレッシュを同時に走らせることがあり、遅れて
   * 終わった方が、それが始まった後に手渡されたトークンと対応付けられてしまう可能性がある。
   * 保存済み状態との照合で被害を限定している: このインスタンスが手渡したトークンだけが
   * 置き換え・削除の対象になる。
   */
  private handedOut?: OAuthToken;

  // Must be truthy so the SDK treats this as an interactive-flow provider
  // and reaches the refresh_token path in authInternal(). Never used for
  // actual redirection (redirectToAuthorization is a no-op).
  //
  // 日本語
  // SDK にこれを対話型フローのプロバイダーとして扱わせ、authInternal() の refresh_token 経路まで
  // 到達させるため、真値（空でない値）でなければならない。実際のリダイレクトには使われない
  // （redirectToAuthorization は何もしない）。
  // 【補足】urn: 形式のダミー URI。
  readonly redirectUrl = `urn:${BRAND_PROTOCOL_NAMESPACE}:oauth:token-provider`;

  readonly clientMetadata: OAuthClientMetadata;

  constructor(
    private readonly serverName: string,
    private readonly oauthConfig: MCPOAuthConfig,
    tokenStorage: MCPOAuthTokenStorage = new MCPOAuthTokenStorage(),
    private readonly signal?: AbortSignal,
  ) {
    this.tokenStorage = tokenStorage;
    this.mcpAuthProvider = new MCPOAuthProvider(this.tokenStorage);
    this.clientMetadata = buildMcpClientMetadata(serverName);
  }

  /**
   * The tokens to use now. Concurrent callers share one fetch, so a token
   * expiring under several requests is refreshed once. A token only counts
   * when no save or clear came in while it was fetched; after a change the
   * fetch reads storage again, and gives up — no token rather than a stale
   * one — if changes keep coming.
   *
   * The result is also kept briefly because every transport request asks for
   * tokens and reading the OS keychain each time is costly. That is only an
   * optimisation: every save and clear drops it, and nothing decides
   * validity from it.
   *
   * 日本語
   * 今使うべきトークン。同時に呼ばれても 1 回の取得を共有するので、複数のリクエストの最中に
   * 期限切れになったトークンも更新は 1 回で済む。取得中に保存や削除が一度も入らなかった場合に
   * 限り、そのトークンを有効とみなす。変更があればストレージを読み直し、変更が続くようなら
   * 諦める（古いトークンを返すよりは、トークンなしを返す）。
   *
   * 結果は短時間キャッシュもする。トランスポートのリクエストのたびにトークンを求められ、毎回
   * OS のキーチェーンを読むのは高コストだから。ただしこれは最適化にすぎない: 保存や削除の
   * たびに破棄され、有効性の判断にキャッシュは使わない。
   *
   * 【補足】`this.pending ??= ...` は「pending が null/undefined のときだけ代入」する演算子。
   * これにより同時呼び出しは同じ Promise を await する（シングルフライト化）。
   * キャッシュの有効期間は handOut() で設定する 60 秒。
   */
  async tokens(
    _ctx?: OAuthClientInformationContext,
  ): Promise<StoredOAuthTokens | undefined> {
    this.signal?.throwIfAborted();
    if (this.cachedToken && Date.now() < this.cacheExpiresAt) {
      return this.cachedToken;
    }
    this.pending ??= this.readTokens();
    return this.pending;
  }

  // 【補足】取得処理を開始し、完了時（成功・失敗とも）に pending をクリアする。
  // `this.pending === pending` の確認は、その間に別の取得が始まっていた場合に消さないため。
  private readTokens(): Promise<StoredOAuthTokens | undefined> {
    const pending = this.fetchTokens().finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    return pending;
  }

  /** One fetch: a preemptive refresh on the first attempt, then storage. （1 回分の取得。初回の試行では先回りの更新を行い、その後はストレージから読む） */
  // 【補足】最大 3 回試行する。各試行の開始時の世代番号を控え、取得後も変わっていなければ
  // （= 途中で saveTokens/invalidateCredentials が走っていなければ）結果を採用する。
  // 変わっていたら、その古い結果は捨てて読み直す。
  private async fetchTokens(): Promise<StoredOAuthTokens | undefined> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const generation = this.generation;
      const token =
        (attempt === 0 ? await this.refreshedToken() : undefined) ??
        (await this.tokenStorage.getCredentials(this.serverName))?.token;
      // No await from this check on: nothing can change before it is used.
      // 日本語: この確認以降は await しないので、使うまでの間に何も変わり得ない。
      // 【補足】JavaScript はシングルスレッドで、await しない区間は他の処理に割り込まれない。
      this.signal?.throwIfAborted();
      if (generation === this.generation) return this.handOut(token);
    }
    runLogger.warn(
      `McpOAuthTokenProvider: token lookup for '${this.serverName}' abandoned after 3 concurrent credential changes`,
    );
    return undefined;
  }

  /**
   * A preemptive refresh (cross-process-safe via the refresh lock), used as
   * returned: it may not have been saved. Undefined when there is no valid
   * token; what is stored then still goes to the SDK, as an expired token
   * with a refresh token lets it refresh.
   *
   * 日本語
   * 先回りの更新（refresh ロックによりプロセス間でも安全）。返ってきたものをそのまま使うが、
   * 保存済みとは限らない。有効なトークンが無ければ undefined。その場合も保存済みのものは
   * SDK に渡される（期限切れでもリフレッシュトークンがあれば SDK が更新できるため）。
   * 【補足】更新失敗は致命的ではないのでログのみ。ただし中断（abort）なら例外として伝える。
   * `...(cond ? [x] : [])` は「条件を満たすときだけ引数を追加する」スプレッドのイディオム。
   */
  private async refreshedToken(): Promise<OAuthToken | undefined> {
    try {
      return (
        (await this.mcpAuthProvider.getValidOAuthToken(
          this.serverName,
          this.oauthConfig,
          ...(this.signal ? [this.signal] : []),
        )) ?? undefined
      );
    } catch (error) {
      this.signal?.throwIfAborted();
      runLogger.log(
        `McpOAuthTokenProvider: proactive refresh failed for '${this.serverName}': ${error}`,
      );
      return undefined;
    }
  }

  /** Converts, caches and records `token` as handed out. Synchronous. （`token` を SDK 形式に変換してキャッシュし、手渡し済みとして記録する。同期処理） */
  // 【補足】トークンが無い、または期限切れかつリフレッシュトークンも無い場合は使い物にならないので
  // キャッシュを無効化して undefined。アプリ内部形式（camelCase、expiresAt はミリ秒の絶対時刻）から
  // SDK / OAuth 標準形式（snake_case、expires_in は残り秒数）へ変換する。
  private handOut(
    token: OAuthToken | undefined,
  ): StoredOAuthTokens | undefined {
    if (!token || (this.tokenStorage.isTokenExpired(token) && !token.refreshToken)) {
      this.invalidateCache();
      return undefined;
    }

    const sdkTokens: StoredOAuthTokens = {
      access_token: token.accessToken,
      token_type: token.tokenType || 'Bearer',
    };

    if (token.refreshToken) {
      sdkTokens.refresh_token = token.refreshToken;
    }

    if (token.expiresAt) {
      sdkTokens.expires_in = Math.max(
        0,
        Math.floor((token.expiresAt - Date.now()) / 1000),
      );
    }

    if (token.scope) {
      sdkTokens.scope = token.scope;
    }

    if (token.issuer) {
      sdkTokens.issuer = token.issuer;
    }

    this.handedOut = token;
    this.cachedToken = sdkTokens;
    this.cacheExpiresAt = Date.now() + 60_000;
    return sdkTokens;
  }

  // 【補足】SDK がトークン更新時に使うクライアント情報（client_id と発行者 issuer）を返す。
  // 優先順: メモリキャッシュ → 保存済み認証情報 → 設定の clientId。無ければ undefined。
  async clientInformation(
    _ctx?: OAuthClientInformationContext,
  ): Promise<StoredOAuthClientInformation | undefined> {
    if (this.cachedClientId) {
      return {
        client_id: this.cachedClientId,
        ...(this.cachedClientIssuer ? { issuer: this.cachedClientIssuer } : {}),
      };
    }
    const credentials = await this.tokenStorage.getCredentials(this.serverName);
    const clientId = credentials?.clientId ?? this.oauthConfig.clientId;
    if (clientId) {
      this.cachedClientId = clientId;
      this.cachedClientIssuer = credentials?.issuer;
      return {
        client_id: clientId,
        ...(credentials?.issuer ? { issuer: credentials.issuer } : {}),
      };
    }
    return undefined;
  }

  // 【補足】SDK が動的クライアント登録などで得た client_id を保存するときに呼ぶ。
  saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
    ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    if (!clientInformation.client_id) return Promise.resolve();
    this.cachedClientId = clientInformation.client_id;
    this.cachedClientIssuer = clientInformation.issuer ?? ctx?.issuer;
    return this.tokenStorage.saveClientInformation(
      this.serverName,
      clientInformation.client_id,
      clientInformation.issuer ?? ctx?.issuer,
    );
  }

  // 【補足】SDK がトークンを更新した後に呼ぶ。SDK 形式 → アプリ内部形式へ変換し、
  // 「手渡した元トークンが今もストレージにある場合に限り」置き換える（saveRefreshedToken）。
  async saveTokens(
    tokens: StoredOAuthTokens,
    ctx?: OAuthClientInformationContext,
  ): Promise<void> {
    this.signal?.throwIfAborted();
    const oauthToken: OAuthToken = {
      accessToken: tokens.access_token,
      tokenType: tokens.token_type || 'Bearer',
    };

    if (tokens.refresh_token) {
      oauthToken.refreshToken = tokens.refresh_token;
    }

    if (tokens.expires_in !== undefined) {
      oauthToken.expiresAt = Date.now() + tokens.expires_in * 1000;
    }

    if (tokens.scope) {
      oauthToken.scope = tokens.scope;
    }

    // The SDK refreshed the token it was handed, so that is the one these
    // replace: when the stored one is no longer it — cleared or signed in
    // again meanwhile — that is the newer state and nothing is saved.
    //
    // 日本語
    // SDK は手渡されたトークンを更新したのだから、置き換えるべきはそのトークン。保存済みのものが
    // もうそれでない（その間に削除された、または再サインインされた）なら、そちらが新しい状態なので
    // 何も保存しない。
    const refreshedFrom = this.handedOut;
    if (!refreshedFrom) {
      runLogger.debug(
        `McpOAuthTokenProvider: SDK token save for '${this.serverName}' skipped because no token was handed out`,
      );
      this.invalidateCache();
      return;
    }
    const existing = await this.tokenStorage.getCredentials(this.serverName);
    const issuer =
      tokens.issuer ??
      ctx?.issuer ??
      this.handedOut?.issuer ??
      existing?.issuer;
    if (issuer) {
      oauthToken.issuer = issuer;
    }

    try {
      await this.tokenStorage.saveRefreshedToken(
        this.serverName,
        refreshedFrom,
        oauthToken,
        existing?.clientId ?? this.oauthConfig.clientId,
        existing?.tokenUrl ?? this.oauthConfig.tokenUrl,
        existing?.mcpServerUrl,
        existing?.resource ?? this.oauthConfig.resource,
        ...(this.signal ? [() => this.signal!.throwIfAborted()] : []),
      );
    } finally {
      // The SDK refreshed because the cached token was rejected; it is no
      // use whether or not the new one was stored.
      // 日本語: SDK が更新したのはキャッシュ中のトークンが拒否されたから。新しいトークンが保存
      // されたかどうかに関係なく、キャッシュはもう役に立たない。
      this.invalidateCache();
    }
  }

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): Promise<void> {
    // The SDK calls this when the server rejected the credentials it was
    // handed, so those are what go — not a sign-in made since.
    // 日本語: SDK がこれを呼ぶのは、手渡した認証情報がサーバーに拒否されたとき。だから消すのは
    // その認証情報であり、その後に行われたサインインではない。
    // 【補足】scope は消す範囲: 'all' = すべて、'client' = クライアント情報、'tokens' = トークン など。
    const rejected = this.handedOut;
    try {
      if ((scope === 'all' || scope === 'tokens') && rejected) {
        await this.tokenStorage.deleteInvalidToken(this.serverName, rejected);
      }
    } finally {
      // A clear that failed still ends what this instance hands out.
      // 日本語: 削除に失敗しても、このインスタンスが手渡すもの（キャッシュ）は終わらせる。
      if (scope === 'all' || scope === 'client') {
        this.cachedClientId = undefined;
        this.cachedClientIssuer = undefined;
      }
      this.invalidateCache();
    }
  }

  // 【補足】以下 3 つは OAuthClientProvider インターフェースが要求する、対話的な認可コードフロー
  // （ブラウザリダイレクト、PKCE の code verifier）用のメソッド。このクラスは更新専用なので空実装。
  async redirectToAuthorization(_authorizationUrl: URL): Promise<void> {}

  saveCodeVerifier(_codeVerifier: string): void {}

  codeVerifier(): string {
    return '';
  }

  /** Also ends the validity of whatever a `tokens()` still in flight found. （実行中の `tokens()` が見つけたものも無効にする） */
  // 【補足】世代番号を進めることで、進行中の fetchTokens() は結果を採用せず読み直しになる。
  private invalidateCache(): void {
    this.cachedToken = undefined;
    this.cacheExpiresAt = 0;
    this.generation += 1;
  }
}
