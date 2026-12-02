/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * API Preconnect - Warm API connections to reduce TCP+TLS handshake latency
 *
 * Principle: Fire a fire-and-forget HEAD request early in startup to warm
 * the TCP+TLS connection. Subsequent actual API calls reuse this connection,
 * saving 100-200ms.
 *
 * The preconnect uses the same shared undici dispatcher as the SDK clients,
 * ensuring the warmed TCP+TLS connection is reused by subsequent API calls.
 *
 * 日本語
 * API への事前接続で、TCP と TLS のハンドシェイクにかかる時間を短縮する。
 * 起動時の早い段階で HEAD リクエストを送り、応答を待たずに TCP と TLS の接続を準備する。
 * 後続の API 呼び出しがこの接続を再利用することで、100～200 ms を節約する。
 * SDK クライアントと同じ undici の共有ディスパッチャーを使うため、
 * 準備した TCP と TLS の接続が後続の API 呼び出しで再利用される。
 */

import {
  createDebugLogger,
  detectRuntime,
  getAllProviderBaseUrls,
  getOrCreateSharedDispatcher,
  preloadRuntimeFetchModule,
  redactProxyCredentials,
} from '@qwen-code/qwen-code-core';
import { loadUndici } from './load-undici.js';

const debugLogger = createDebugLogger('PRECONNECT');

let preconnectFired = false;
let preconnectInFlight: Promise<void> | undefined;

/**
 * Default API base URLs by AuthType.
 *
 * 日本語
 * AuthType ごとの既定の API ベース URL。
 */
const DEFAULT_BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com',
  'qwen-oauth': 'https://coding.dashscope.aliyuncs.com',
  anthropic: 'https://api.anthropic.com',
  dashscope: 'https://dashscope.aliyuncs.com',
};

/**
 * All known default base URLs, including all registered provider endpoints.
 * Used by isDefaultBaseUrl() to accept any supported default endpoint.
 *
 * 日本語
 * 登録済みプロバイダーのエンドポイントを含む、既知の既定ベース URL の一覧。
 * isDefaultBaseUrl() はこれを使い、サポート対象の既定エンドポイントをすべて受け付ける。
 */
const ALL_DEFAULT_URLS: string[] = [
  ...Object.values(DEFAULT_BASE_URLS),
  ...getAllProviderBaseUrls(),
];

/**
 * Check if preconnect should be skipped due to environment conditions
 *
 * 日本語
 * 実行環境の条件から、事前接続を省くべきか確認する。
 */
function shouldSkipPreconnect(): boolean {
  // Skip for custom CA certificate (enterprise TLS inspection may interfere)
  //
  // 日本語
  // カスタム CA 証明書がある場合は省く。企業向けの TLS 検査が干渉する可能性がある。
  if (process.env['NODE_EXTRA_CA_CERTS']) {
    debugLogger.debug('Skipping preconnect: custom CA certificate configured');
    return true;
  }

  return false;
}

/**
 * Check if running in sandbox mode
 * In sandbox mode, preconnect is ineffective because the process will restart
 *
 * 日本語
 * サンドボックスモードで実行中かを確認する。
 * サンドボックスモードではプロセスが再起動するため、事前接続の効果がない。
 */
function isInSandboxMode(): boolean {
  return process.env['SANDBOX'] !== undefined;
}

/**
 * Check if baseUrl is a default URL
 *
 * 日本語
 * baseUrl が既定の URL か確認する。
 */
function isDefaultBaseUrl(baseUrl: string): boolean {
  const normalizedInput = baseUrl
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  return ALL_DEFAULT_URLS.some((defaultUrl) => {
    const normalizedDefault = defaultUrl
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '');
    return (
      normalizedInput === normalizedDefault ||
      normalizedInput.startsWith(normalizedDefault + '/')
    );
  });
}

/**
 * Get the target URL for preconnect.
 * Uses the already-resolved base URL from the model config, falling back
 * to default URLs by authType.
 *
 * Only preconnects to known default URLs — custom URLs may not accept HEAD
 * requests or may require mTLS / private deployment configurations.
 *
 * 日本語
 * 事前接続先の URL を取得する。
 * モデル設定で解決済みのベース URL を使い、なければ authType ごとの既定 URL を使う。
 * 事前接続は既知の既定 URL に限る。カスタム URL には HEAD を受け付けないものや、
 * mTLS またはプライベートなデプロイ設定が必要なものがある。
 */
function getPreconnectTargetUrl(
  authType: string | undefined,
  resolvedBaseUrl: string | undefined,
): string | undefined {
  // 1. Use the resolved base URL from model config (already incorporates
  //    modelProviders > cli > env > settings priority chain)
  //
  // 日本語
  // 1. モデル設定で解決済みのベース URL を使う。設定を解決する段階で、
  // modelProviders > cli > env > settings の優先順位がすでに適用されている。
  if (resolvedBaseUrl && /^https?:\/\//i.test(resolvedBaseUrl)) {
    if (isDefaultBaseUrl(resolvedBaseUrl)) {
      return resolvedBaseUrl;
    }
    debugLogger.debug(
      'Skipping preconnect: resolved baseUrl is not a default URL',
    );
    return undefined;
  }

  // 2. Fall back to default value by authType
  //
  // 日本語
  // 2. なければ authType ごとの既定値を使う。
  if (authType && DEFAULT_BASE_URLS[authType]) {
    return DEFAULT_BASE_URLS[authType];
  }

  return undefined;
}

/**
 * Execute API preconnect
 * Use HEAD request to establish TCP+TLS connection without sending actual request body.
 * Uses the shared undici dispatcher to ensure connection pool is shared with SDK clients.
 *
 *
 * 日本語
 * API への事前接続を実行する。
 * HEAD リクエストを使い、実際のリクエスト本文を送らずに TCP と TLS の接続を確立する。
 * undici の共有ディスパッチャーを使い、SDK クライアントと接続プールを共有する。
 * @param authType - Authentication type (openai, qwen-oauth, anthropic, etc.)
 *
 * 認証種別（openai、qwen-oauth、anthropic など）
 * @param options - Configuration options
 *
 * 設定オプション
 */
export function preconnectApi(
  authType: string | undefined,
  options: {
    resolvedBaseUrl?: string;
    proxy?: string;
  } = {},
): void {
  if (preconnectFired) {
    return;
  }

  // Check if disabled
  //
  // 日本語
  // 無効になっているか確認する。
  if (process.env['QWEN_CODE_DISABLE_PRECONNECT'] === '1') {
    debugLogger.debug('Preconnect disabled by environment variable');
    preconnectFired = true;
    return;
  }

  // Check if in sandbox mode (process will restart, preconnect is ineffective)
  //
  // 日本語
  // サンドボックスモードか確認する。プロセスが再起動するため、事前接続の効果がない。
  if (isInSandboxMode()) {
    debugLogger.debug('Skipping preconnect: sandbox mode detected');
    preconnectFired = true;
    return;
  }

  // Check environment skip conditions (custom CA)
  //
  // 日本語
  // 事前接続を省く環境条件（カスタム CA）を確認する。
  if (shouldSkipPreconnect()) {
    preconnectFired = true;
    return;
  }

  // Skip on non-Node runtimes (e.g. Bun) — they use independent connection
  // pools, so warming undici's pool provides no benefit.
  //
  // 日本語
  // Node.js 以外のランタイム（Bun など）では事前接続を省く。
  // 独立した接続プールを使うため、undici のプールを準備しても効果がない。
  if (detectRuntime() !== 'node') {
    debugLogger.debug('Skipping preconnect: unsupported runtime');
    preconnectFired = true;
    return;
  }

  // Skip dispatcher creation when no proxy configured - SDK uses built-in fetch
  // with its own connection pool, so warming undici dispatcher provides no benefit.
  // This mirrors the logic in buildFetchOptionsWithDispatcher() which also skips
  // custom dispatcher creation when no proxy is set, ensuring consistent behavior.
  //
  // 日本語
  // プロキシ設定がなければディスパッチャーを作らない。SDK は組み込みの fetch と
  // 独自の接続プールを使うため、undici のプールを事前に準備しても効果がない。
  // buildFetchOptionsWithDispatcher() と動作をそろえる。
  // そちらも、プロキシを設定していない場合はカスタムディスパッチャーを作らない。
  if (!options.proxy) {
    debugLogger.debug('Skipping preconnect dispatcher: no proxy configured');
    return;
  }
  const proxy = options.proxy;

  const targetUrl = getPreconnectTargetUrl(authType, options.resolvedBaseUrl);

  if (!targetUrl) {
    debugLogger.debug('No target URL for preconnect');
    return;
  }

  // Mark as fired before async operation — prevents duplicate fires.
  // If the request fails, we don't retry (fire-and-forget semantics).
  //
  // 日本語
  // 非同期処理の前に送信済みと記録して、重複送信を防ぐ。
  // 応答の完了を待たないため、リクエストが失敗しても再試行しない。
  preconnectFired = true;
  debugLogger.debug(`Preconnecting to: ${targetUrl}`);

  // Fire-and-forget: undici loads behind a dynamic import to keep it out of
  // the eager startup closure (issue #7264).
  //
  // 日本語
  // 応答は待たない。起動直後の依存関係に undici を含めないよう、
  // 動的インポートで読み込む（issue #7264）。
  preconnectInFlight = (async () => {
    // Use the same shared undici dispatcher that SDK clients will use,
    // so the warmed TCP+TLS connection is reused by subsequent API calls.
    //
    // 日本語
    // SDK クライアントも使用する undici の共有ディスパッチャーを使う。
    // これにより、準備した TCP と TLS の接続を後続の API 呼び出しで再利用する。
    await preloadRuntimeFetchModule();
    const dispatcher = getOrCreateSharedDispatcher(proxy);

    // Fire HEAD request to warm connection (fire-and-forget).
    // Use undici's own fetch (not Node's built-in fetch) so the dispatcher
    // and fetch come from the same undici version — Node's bundled undici
    // may differ in major version from the packaged one (e.g. v8 vs v7),
    // causing handler-interface mismatches like `invalid onError method`.
    //
    // 日本語
    // HEAD リクエストを送り、応答を待たずに接続を準備する。
    // undici の fetch を使い、ディスパッチャーと fetch の undici のバージョンをそろえる。
    // Node.js 同梱版と、依存パッケージが使う版では
    // メジャーバージョンが異なる場合がある（v8 と v7 など）。
    // その場合、ハンドラーのインターフェースが合わず `invalid onError method` などが発生する。
    const { fetch: undiciFetch } = await loadUndici();
    await undiciFetch(targetUrl, {
      method: 'HEAD',
      signal: AbortSignal.timeout(5_000),
      headers: {
        'User-Agent': 'QwenCode-Preconnect/1.0',
      },
      dispatcher,
    });
    debugLogger.debug('Preconnect completed');
  })().catch((error) => {
    // Preconnect failure doesn't affect main flow
    //
    // 日本語
    // 事前接続が失敗しても主処理には影響しない。
    const redactedError = redactProxyCredentials(String(error));
    debugLogger.debug(`Preconnect failed (ignored): ${redactedError}`);
  });
}

/**
 * Reset preconnect state (for testing only)
 *
 * 日本語
 * 事前接続の状態をリセットする。テスト専用。
 * @internal
 */
export function resetPreconnectState(): void {
  preconnectFired = false;
  preconnectInFlight = undefined;
}

/**
 * Wait for the in-flight preconnect request, if any (for testing only)
 *
 * 日本語
 * 事前接続のリクエストが進行中なら完了を待つ。テスト専用。
 * @internal
 */
export function waitForPreconnect(): Promise<void> {
  return preconnectInFlight ?? Promise.resolve();
}
