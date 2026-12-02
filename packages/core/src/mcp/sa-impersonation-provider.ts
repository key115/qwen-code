/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  OAuthClientInformation,
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { GoogleAuth } from 'google-auth-library';
import type { MCPServerConfig } from '../config/config.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { MCP_SA_IMPERSONATION_CLIENT_NAME } from './constants.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('MCP_SA_IMPERSONATION');

const fiveMinBufferMs = 5 * 60 * 1000;

function createIamApiUrl(targetSA: string): string {
  return `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(targetSA)}:generateIdToken`;
}

export class ServiceAccountImpersonationProvider
  implements OAuthClientProvider
{
  private readonly targetServiceAccount: string;
  private readonly targetAudience: string; // OAuth Client Id（OAuth クライアント ID）
  private readonly auth: GoogleAuth;
  private cachedToken?: OAuthTokens;
  private tokenExpiryTime?: number;

  // Properties required by OAuthClientProvider, with no-op values
  //
  // 日本語
  // OAuthClientProvider が要求するプロパティです。ここでは何もしない値を設定します。
  readonly redirectUrl = '';
  readonly clientMetadata: OAuthClientMetadata = {
    client_name: MCP_SA_IMPERSONATION_CLIENT_NAME,
    redirect_uris: [],
    grant_types: [],
    response_types: [],
    token_endpoint_auth_method: 'none',
  };
  private _clientInformation?: OAuthClientInformationFull;

  constructor(private readonly config: MCPServerConfig) {
    // This check is done in mcp-client.ts. This is just an additional check.
    //
    // 日本語
    // この確認は mcp-client.ts で行います。ここでは念のため追加で確認します。
    if (!this.config.httpUrl && !this.config.url) {
      throw new Error(
        'A url or httpUrl must be provided for the Service Account Impersonation provider',
      );
    }

    if (!config.targetAudience) {
      throw new Error(
        'targetAudience must be provided for the Service Account Impersonation provider',
      );
    }
    this.targetAudience = config.targetAudience;

    if (!config.targetServiceAccount) {
      throw new Error(
        'targetServiceAccount must be provided for the Service Account Impersonation provider',
      );
    }
    this.targetServiceAccount = config.targetServiceAccount;

    this.auth = new GoogleAuth();
  }

  clientInformation(): OAuthClientInformation | undefined {
    return this._clientInformation;
  }

  saveClientInformation(clientInformation: OAuthClientInformationFull): void {
    this._clientInformation = clientInformation;
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    // 1. Check if we have a valid, non-expired cached token.
    //
    // 日本語
    // 1. 有効で期限切れでないキャッシュ済みトークンがあるか確認します。
    if (
      this.cachedToken &&
      this.tokenExpiryTime &&
      Date.now() < this.tokenExpiryTime - fiveMinBufferMs
    ) {
      return this.cachedToken;
    }

    // 2. Clear any invalid/expired cache.
    //
    // 日本語
    // 2. 無効または期限切れのキャッシュを消去します。
    this.cachedToken = undefined;
    this.tokenExpiryTime = undefined;

    // 3. Fetch a new ID token.
    //
    // 日本語
    // 3. 新しい ID トークンを取得します。
    const client = await this.auth.getClient();
    const url = createIamApiUrl(this.targetServiceAccount);

    let idToken: string;
    try {
      const res = await client.request<{ token: string }>({
        url,
        method: 'POST',
        data: {
          audience: this.targetAudience,
          includeEmail: true,
        },
      });
      idToken = res.data.token;

      if (!idToken || idToken.length === 0) {
        debugLogger.error('Failed to get ID token from Google');
        return undefined;
      }
    } catch (e) {
      debugLogger.error(`Failed to fetch ID token from Google: ${e}`);
      return undefined;
    }

    const expiryTime = this.parseTokenExpiry(idToken);
    // Note: We are placing the OIDC ID Token into the `access_token` field.
    // This is because the CLI uses this field to construct the
    // `Authorization: Bearer <token>` header, which is the correct way to
    // present an ID token.
    //
    // 日本語
    // OIDC の ID トークンは `access_token` フィールドに格納します。
    // CLI がこの値で `Authorization: Bearer <token>` ヘッダーを
    // 組み立てるためです。このヘッダーを使うのが、
    // ID トークンの正しい提示方法です。
    const newTokens: OAuthTokens = {
      access_token: idToken,
      token_type: 'Bearer',
    };

    if (expiryTime) {
      this.tokenExpiryTime = expiryTime;
      this.cachedToken = newTokens;
    }

    return newTokens;
  }

  saveTokens(_tokens: OAuthTokens): void {
    // No-op
    //
    // 日本語
    // 何もしません。
  }

  redirectToAuthorization(_authorizationUrl: URL): void {
    // No-op
    //
    // 日本語
    // 何もしません。
  }

  saveCodeVerifier(_codeVerifier: string): void {
    // No-op
    //
    // 日本語
    // 何もしません。
  }

  codeVerifier(): string {
    // No-op
    //
    // 日本語
    // 何もしません。
    return '';
  }

  /**
   * Parses a JWT string to extract its expiry time.
   *
   * 日本語
   * JWT 文字列を解析して有効期限を取り出します。
   * @param idToken The JWT ID token.
   *
   * JWT の ID トークン
   * @returns The expiry time in **milliseconds**, or undefined if parsing fails.
   *
   * ミリ秒単位の有効期限。解析に失敗した場合は undefined
   */
  private parseTokenExpiry(idToken: string): number | undefined {
    try {
      const payload = JSON.parse(
        Buffer.from(idToken.split('.')[1], 'base64').toString(),
      );

      if (payload && typeof payload.exp === 'number') {
        return payload.exp * 1000; // Convert seconds to milliseconds（秒をミリ秒に変換します。）
      }
    } catch (e) {
      debugLogger.error(
        `Failed to parse ID token for expiry time with error: ${e}`,
      );
    }

    // Return undefined if try block fails or 'exp' is missing/invalid
    //
    // 日本語
    // try ブロックが失敗するか、'exp' がない、または不正な場合は undefined を返します。
    return undefined;
  }
}
