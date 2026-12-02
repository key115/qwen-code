/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { OpenAIContentGenerator } from '../core/openaiContentGenerator/index.js';
import { DashScopeOpenAICompatibleProvider } from '../core/openaiContentGenerator/provider/dashscope.js';
import type { IQwenOAuth2Client } from './qwenOAuth2.js';
import { SharedTokenManager } from './sharedTokenManager.js';
import { type Config } from '../config/config.js';
import type {
  GenerateContentParameters,
  GenerateContentResponse,
  EmbedContentParameters,
  EmbedContentResponse,
} from '@google/genai';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';
import { DEFAULT_DASHSCOPE_BASE_URL } from '../core/openaiContentGenerator/constants.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { retryContext } from '../utils/retryContext.js';

// 【補足】このファイルの役割: 認証種別 QWEN_OAUTH（qwen.ai アカウントでの OAuth ログイン）用の ContentGenerator
// （LLM 呼び出しを抽象化したインターフェースの実装）。OpenAI 互換 API を叩く OpenAIContentGenerator を継承し、
// 各リクエストの直前に OAuth アクセストークンとエンドポイントを差し替え、認証エラー時はトークンを更新して 1 回だけ再試行する。
// 生成元: packages/core/src/core/contentGenerator.ts の createContentGenerator()（AuthType.QWEN_OAUTH の分岐）。
// トークンの取得・更新・ファイル保存は ./sharedTokenManager.ts の SharedTokenManager（シングルトン）に委譲する。

/**
 * Qwen Content Generator that uses Qwen OAuth tokens with automatic refresh
 *
 * 日本語
 * Qwen OAuth トークンを使い、自動更新も行う Qwen 用のコンテンツ生成器（Content Generator）。
 */
export class QwenContentGenerator extends OpenAIContentGenerator {
  private readonly debugLogger = createDebugLogger('QWEN');
  private qwenClient: IQwenOAuth2Client;
  private sharedManager: SharedTokenManager;
  // 【補足】currentToken は現在は値が設定されない（下の getCurrentToken / clearToken のコメント参照）。テスト互換のために残っている。
  private currentToken?: string;

  constructor(
    qwenClient: IQwenOAuth2Client,
    contentGeneratorConfig: ContentGeneratorConfig,
    cliConfig: Config,
  ) {
    // Create DashScope provider for Qwen
    // Qwen 用に DashScope プロバイダーを作成する
    // 【補足】DashScope（Alibaba の LLM API）向けのリクエスト調整（ヘッダーやキャッシュ制御など）を行うプロバイダー。
    const dashscopeProvider = new DashScopeOpenAICompatibleProvider(
      contentGeneratorConfig,
      cliConfig,
    );

    // Initialize with DashScope provider
    // DashScope プロバイダーで親クラスを初期化する
    super(contentGeneratorConfig, cliConfig, dashscopeProvider);
    this.qwenClient = qwenClient;
    this.sharedManager = SharedTokenManager.getInstance();

    // Set default base URL, will be updated dynamically
    // 既定のベース URL を設定する（後でリクエストごとに動的に更新される）
    // 【補足】pipeline.client は内部の OpenAI SDK クライアント。apiKey は通常 QWEN_OAUTH_TOKEN_PLACEHOLDER（ダミー値）。
    if (contentGeneratorConfig?.baseUrl && contentGeneratorConfig?.apiKey) {
      this.pipeline.client.baseURL = contentGeneratorConfig?.baseUrl;
      this.pipeline.client.apiKey = contentGeneratorConfig?.apiKey;
    }
  }

  /**
   * Get the current endpoint URL with proper protocol and /v1 suffix
   *
   * 日本語
   * 適切なプロトコルと /v1 接尾辞を付けた現在のエンドポイント URL を取得する。
   * 【補足】resourceUrl は OAuth のトークン応答に含まれる「このユーザーが使うべき API ホスト」（スキーム無しの場合あり）。
   * 無ければ DEFAULT_DASHSCOPE_BASE_URL を使う。例: "portal.qwen.ai" → "https://portal.qwen.ai/v1"。
   */
  private getCurrentEndpoint(resourceUrl?: string): string {
    const baseEndpoint = resourceUrl || DEFAULT_DASHSCOPE_BASE_URL;
    const suffix = '/v1';

    // Normalize the URL: add protocol if missing, ensure /v1 suffix
    // URL を正規化する: プロトコルが無ければ付け、末尾を必ず /v1 にする
    const normalizedUrl = /^https?:\/\//i.test(baseEndpoint)
      ? baseEndpoint
      : `https://${baseEndpoint}`;

    return normalizedUrl.endsWith(suffix)
      ? normalizedUrl
      : `${normalizedUrl}${suffix}`;
  }

  /**
   * Override error logging behavior to suppress auth errors during token refresh
   *
   * 日本語
   * エラーログの挙動を上書きし、トークン更新中の認証エラーはログに出さない。
   * 【補足】認証エラーは executeWithCredentialManagement で自動回復させるため、ユーザーに不要なエラーを見せないようにする。
   */
  protected override shouldSuppressErrorLogging(
    error: unknown,
    _request: GenerateContentParameters,
  ): boolean {
    // Suppress logging for authentication errors that we handle with token refresh
    // トークン更新で対処する認証エラーはログ出力を抑止する
    return this.isAuthError(error);
  }

  /**
   * Get valid token and endpoint using the shared token manager
   *
   * 日本語
   * 共有トークンマネージャーを使って、有効なトークンとエンドポイントを取得する。
   * 【補足】認証エラーはそのまま再スロー（呼び出し側のリトライ判定に使わせる）し、
   * それ以外の失敗は「再認証してください」という汎用エラーに包む。
   */
  private async getValidToken(): Promise<{ token: string; endpoint: string }> {
    try {
      // Use SharedTokenManager for consistent token/endpoint pairing and automatic refresh
      // トークンとエンドポイントの組を一貫させ、自動更新も行うため SharedTokenManager を使う
      const credentials = await this.sharedManager.getValidCredentials(
        this.qwenClient,
      );

      if (!credentials.access_token) {
        throw new Error('No access token available');
      }

      return {
        token: credentials.access_token,
        endpoint: this.getCurrentEndpoint(credentials.resource_url),
      };
    } catch (error) {
      // Propagate auth errors as-is for retry logic
      // リトライ処理のため、認証エラーはそのまま伝播させる
      if (this.isAuthError(error)) {
        throw error;
      }
      this.debugLogger.warn('Failed to get token from shared manager:', error);
      throw new Error(
        'Failed to obtain valid Qwen access token. Please re-authenticate.',
      );
    }
  }

  /**
   * Execute an operation with automatic credential management and retry logic.
   * This method handles:
   * - Dynamic token and endpoint retrieval
   * - Client configuration updates
   * - Retry logic on authentication errors with token refresh
   *
   * 日本語
   * 認証情報の自動管理とリトライ処理付きで操作を実行する。このメソッドが扱うもの:
   * - トークンとエンドポイントの動的な取得
   * - クライアント設定の更新
   * - 認証エラー時にトークンを更新して再試行する処理
   * 【補足】流れ: (1) 有効なトークンを取得して SDK クライアントに設定 → (2) 操作を実行 →
   * (3) 認証エラーなら forceRefresh=true でトークンを強制更新して 1 回だけ再実行。
   * retryContext（AsyncLocalStorage: 非同期呼び出しの連鎖に沿って値を伝える仕組み。Java の ThreadLocal に相当）に
   * singleAttempt が立っている場合は再試行しない（1 回限りの呼び出しとして要求されているため）。
   * ジェネリクス `<T>` で任意の戻り値型の操作を包めるようにしている。
   *
   * @param operation - The operation to execute with updated client configuration（更新済みクライアント設定で実行する操作）
   * @returns The result of the operation（操作の結果）
   */
  private async executeWithCredentialManagement<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    // Attempt the operation with credential management and retry logic
    // 認証情報管理とリトライ処理付きで操作を試みる
    const attemptOperation = async (): Promise<T> => {
      const { token, endpoint } = await this.getValidToken();

      // Apply dynamic configuration
      // 動的な設定を適用する
      this.pipeline.client.apiKey = token;
      this.pipeline.client.baseURL = endpoint;

      return await operation();
    };

    // Execute with retry logic for auth errors
    // 認証エラー時のリトライ処理付きで実行する
    try {
      return await attemptOperation();
    } catch (error) {
      if (!retryContext.getStore()?.singleAttempt && this.isAuthError(error)) {
        // Use SharedTokenManager to properly refresh and persist the token
        // This ensures the refreshed token is saved to oauth_creds.json
        //
        // 日本語
        // SharedTokenManager を使ってトークンを正しく更新し、永続化する。
        // これにより更新後のトークンが oauth_creds.json に保存される。
        await this.sharedManager.getValidCredentials(this.qwenClient, true);
        return await attemptOperation();
      }
      throw error;
    }
  }

  /**
   * Override to use dynamic token and endpoint with automatic retry
   *
   * 日本語
   * 動的なトークンとエンドポイント、自動リトライを使うよう上書きする。
   * 【補足】通常（非ストリーミング）の生成呼び出し。`super.generateContent` で親クラスの実装を呼ぶ。
   */
  override async generateContent(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<GenerateContentResponse> {
    return this.executeWithCredentialManagement(() =>
      super.generateContent(request, userPromptId),
    );
  }

  /**
   * Override to use dynamic token and endpoint with automatic retry
   *
   * 日本語
   * 動的なトークンとエンドポイント、自動リトライを使うよう上書きする。
   * 【補足】ストリーミング生成。認証エラーの再試行はストリーム開始（AsyncGenerator を得るまで）に対してのみ効き、
   * 読み出し途中のエラーはこのメソッドでは再試行されない。
   */
  override async generateContentStream(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    return this.executeWithCredentialManagement(() =>
      super.generateContentStream(request, userPromptId),
    );
  }

  /**
   * Override to use dynamic token and endpoint with automatic retry
   *
   * 日本語
   * 動的なトークンとエンドポイント、自動リトライを使うよう上書きする（埋め込みベクトル生成）。
   */
  override async embedContent(
    request: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    return this.executeWithCredentialManagement(() =>
      super.embedContent(request),
    );
  }

  /**
   * Check if an error is related to authentication/authorization
   *
   * 日本語
   * エラーが認証・認可に関するものか判定する。
   * 【補足】HTTP ステータス（401/403、数値でも文字列でも）か、メッセージ中のキーワード
   * （unauthorized, token expired 等）で判定する。SDK やサーバーによってエラー形式がまちまちなため、ゆるく広めに拾っている。
   */
  private isAuthError(error: unknown): boolean {
    if (!error) return false;

    const errorMessage =
      error instanceof Error
        ? error.message.toLowerCase()
        : String(error).toLowerCase();

    // Define a type for errors that might have status or code properties
    // status や code プロパティを持つ可能性があるエラーの型を定義する
    const errorWithCode = error as {
      status?: number | string;
      code?: number | string;
    };
    const errorCode = errorWithCode?.status || errorWithCode?.code;

    return (
      errorCode === 401 ||
      errorCode === 403 ||
      errorCode === '401' ||
      errorCode === '403' ||
      errorMessage.includes('unauthorized') ||
      errorMessage.includes('forbidden') ||
      errorMessage.includes('invalid api key') ||
      errorMessage.includes('invalid access token') ||
      errorMessage.includes('token expired') ||
      errorMessage.includes('authentication') ||
      errorMessage.includes('access denied') ||
      (errorMessage.includes('token') && errorMessage.includes('expired'))
    );
  }

  /**
   * Get the current cached token (may be expired)
   *
   * 日本語
   * 現在キャッシュされているトークンを取得する（期限切れの可能性あり）。
   */
  getCurrentToken(): string | null {
    // First check internal state for backwards compatibility with tests
    // テストとの後方互換のため、まず内部状態を確認する
    if (this.currentToken) {
      return this.currentToken;
    }
    // Fall back to SharedTokenManager
    // 無ければ SharedTokenManager にフォールバックする
    const credentials = this.sharedManager.getCurrentCredentials();
    return credentials?.access_token || null;
  }

  /**
   * Clear the cached token
   *
   * 日本語
   * キャッシュ済みトークンを消去する。
   */
  clearToken(): void {
    // Clear internal state for backwards compatibility with tests
    // テストとの後方互換のため内部状態を消去する
    this.currentToken = undefined;
    // Also clear SharedTokenManager
    // SharedTokenManager のキャッシュも消去する
    this.sharedManager.clearCache();
  }
}
