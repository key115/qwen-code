/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatcher } from 'undici';

import { createDebugLogger } from './debugLogger.js';
// 【補足】このファイルの役割: LLM SDK（OpenAI / Anthropic / Google GenAI）や MCP クライアントが HTTP 通信に使う
// fetch の設定（undici の Dispatcher＝接続プール、プロキシ、タイムアウト、TLS 検証）を、実行ランタイム
// （Node.js / Bun）に応じて組み立てる。あわせてプロキシ URL 中の認証情報をエラーメッセージから伏せ字にする関数を提供する。
// 主な呼び出し元: packages/core/src/core/openaiContentGenerator/provider/default.ts・dashscope.ts、
// packages/core/src/core/anthropicContentGenerator/anthropicContentGenerator.ts、
// packages/core/src/core/contentGenerator.ts（preloadRuntimeFetchModule）、packages/core/src/tools/mcp-client.ts
// （getOrCreateMcpDispatcher）、packages/core/src/config/config.ts（setResolvedProxyUrlForRuntimeFetch）、
// packages/cli/src/utils/apiPreconnect.ts（起動時の事前接続で同じ接続プールを温める）。
// 【補足】undici は Node.js 組み込み fetch の実装でもある HTTP クライアントライブラリ。Dispatcher は
// 「どの接続でリクエストを送るか」を決めるオブジェクトで、Agent（直接接続）や ProxyAgent（プロキシ経由）がある。

const debugLogger = createDebugLogger('RUNTIME_FETCH');

// 【補足】`typeof import('undici')` は「undici モジュール全体の型」。型だけを参照し、ここでは読み込まない。
// undiciModule は読み込み済みのモジュール、undiciModulePromise は読み込み中の Promise（多重読み込み防止）。
type UndiciModule = typeof import('undici');

let undiciModule: UndiciModule | undefined;
let undiciModulePromise: Promise<UndiciModule> | undefined;

/**
 * Load undici behind a dynamic import so it stays out of the eager startup
 * closure (issue #7264). esbuild compiles the CJS undici package into a
 * default-only dynamic chunk (no named exports), while Node and vitest
 * expose named exports directly — unwrap only the default-only shape.
 *
 * 日本語
 * undici を動的 import の裏で読み込み、起動時に即座に読み込まれる依存の範囲に入れないようにする
 * （issue #7264）。esbuild は CJS の undici パッケージを default だけを持つ動的チャンク（名前付き
 * エクスポート無し）にコンパイルする一方、Node や vitest は名前付きエクスポートを直接公開する —
 * そのため default だけの形の場合に限って中身を取り出す。
 * 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。2 回目以降は同じ Promise を返す。
 */
export async function loadUndici(): Promise<UndiciModule> {
  undiciModulePromise ??= import('undici').then((mod) => {
    const keys = Object.keys(mod);
    if (keys.length === 1 && keys[0] === 'default') {
      return (mod as unknown as { default: UndiciModule }).default;
    }
    return mod;
  });
  return undiciModulePromise;
}

/**
 * Async entry points that lead to the synchronous dispatcher builders below
 * (content generator creation, preconnect) must await this before calling
 * them.
 *
 * 日本語
 * 下の同期的な Dispatcher 構築関数に至る非同期の入口（コンテンツ生成器の作成、事前接続）は、
 * それらを呼ぶ前にこの関数を await しなければならない。
 */
export async function preloadRuntimeFetchModule(): Promise<void> {
  if (undiciModule) return;
  undiciModule = await loadUndici();
}

// 【補足】同期関数から undici を使うためのアクセサ。事前に preloadRuntimeFetchModule() で読み込んでいなければ例外。
function requireUndici(): UndiciModule {
  if (!undiciModule) {
    throw new Error(
      'undici is not loaded yet; await preloadRuntimeFetchModule() before ' +
        'building runtime fetch options or dispatchers',
    );
  }
  return undiciModule;
}

/**
 * JavaScript runtime type （JavaScript ランタイムの種類）
 */
export type Runtime = 'node' | 'bun' | 'unknown';

/**
 * Determine whether TLS certificate verification should be disabled for
 * outbound API connections.
 *
 * This is an opt-in escape hatch for self-hosted / lab environments that use
 * self-signed certificates. Because Qwen Code installs its own undici
 * dispatcher (to control timeouts), Node's global `NODE_TLS_REJECT_UNAUTHORIZED`
 * is not automatically honored by that dispatcher — this helper feeds the
 * setting back into the dispatcher's TLS connect options.
 *
 * Sources (any one enables it):
 * - `QWEN_TLS_INSECURE` env var (`1`/`true`/`yes`/`on`, case-insensitive).
 *   The `--insecure` CLI flag sets this.
 * - `NODE_TLS_REJECT_UNAUTHORIZED=0` (Node convention, for parity)
 *
 * WARNING: disabling verification removes protection against
 * man-in-the-middle attacks. Only use it for trusted, private endpoints.
 *
 * 日本語
 * 外向きの API 接続で TLS 証明書の検証を無効にすべきかを判定する。
 *
 * これは自己署名証明書を使う自前ホスティング/検証環境向けの、オプトイン式の抜け道である。Qwen Code は
 * （タイムアウトを制御するため）独自の undici Dispatcher を設定するので、Node のグローバルな
 * `NODE_TLS_REJECT_UNAUTHORIZED` はその Dispatcher に自動では反映されない — このヘルパーはその設定を
 * Dispatcher の TLS 接続オプションに反映させるためのもの。
 *
 * 情報源（どれか 1 つで有効になる）:
 * - 環境変数 `QWEN_TLS_INSECURE`（`1`/`true`/`yes`/`on`、大文字小文字を区別しない）。
 *   CLI の `--insecure` フラグがこれを設定する。
 * - `NODE_TLS_REJECT_UNAUTHORIZED=0`（Node の慣習。挙動を揃えるため）
 *
 * 警告: 検証を無効にすると中間者攻撃（man-in-the-middle）への防御が無くなる。信頼できる
 * プライベートなエンドポイントにだけ使うこと。
 *
 * @returns true when certificate verification should be skipped （証明書の検証を省略すべきなら true）
 */
export function isTlsVerificationDisabled(): boolean {
  const flag = process.env['QWEN_TLS_INSECURE'];
  if (flag !== undefined && /^(1|true|yes|on)$/i.test(flag.trim())) {
    return true;
  }
  return process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0';
}

/**
 * Detect the current JavaScript runtime （現在の JavaScript ランタイムを検出する）
 */
export function detectRuntime(): Runtime {
  if (typeof process !== 'undefined' && process.versions?.['bun']) {
    return 'bun';
  }
  if (typeof process !== 'undefined' && process.versions?.node) {
    return 'node';
  }
  return 'unknown';
}

/**
 * Runtime fetch options for OpenAI SDK （OpenAI SDK 用のランタイム別 fetch オプション）
 */
export type OpenAIRuntimeFetchOptions =
  | {
      fetchOptions?: {
        dispatcher?: Dispatcher;
        timeout?: false;
      };
      // Optional fetch override. When a custom dispatcher is being passed,
      // we pin this to the bundled undici's fetch so the dispatcher and
      // fetch share a single undici version — otherwise Node's built-in
      // fetch (newer undici) rejects a dispatcher from the bundled undici
      // with errors such as `invalid onError method`.
      //
      // 日本語
      // 任意の fetch の差し替え。独自の Dispatcher を渡す場合は、これを同梱の undici の fetch に固定し、
      // Dispatcher と fetch が同じバージョンの undici を共有するようにする — そうしないと Node 組み込みの
      // fetch（より新しい undici）が、同梱 undici の Dispatcher を `invalid onError method` のようなエラーで拒否する。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetch?: any;
    }
  | undefined;

/**
 * Runtime fetch options backed by a shared undici dispatcher. （共有の undici Dispatcher に基づくランタイム fetch オプション）
 */
export type DispatcherFetchOptions = {
  fetchOptions?: {
    dispatcher?: Dispatcher;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch?: any;
};

/**
 * Runtime fetch options for Anthropic SDK （Anthropic SDK 用のランタイム fetch オプション）
 */
export type AnthropicRuntimeFetchOptions = DispatcherFetchOptions;

/**
 * Runtime fetch options for Google GenAI (Gemini / Vertex) SDK （Google GenAI（Gemini / Vertex）SDK 用のランタイム fetch オプション）
 */
export type GeminiRuntimeFetchOptions = DispatcherFetchOptions;

/**
 * SDK type identifier （SDK の種類を表す識別子）
 */
export type SDKType = 'openai' | 'anthropic' | 'gemini';

// 【補足】ここから 3 つはオーバーロードのシグネチャ宣言で、その後の 4 つ目が唯一の実装本体
// （Java のオーバーロードと違い、実装は 1 つにまとめ、中で sdkType により分岐する）。
// sdkType の文字列リテラルに応じて戻り値の型が変わるよう、呼び出し側の型推論のために宣言している。
/**
 * Build runtime-specific fetch options for OpenAI SDK （OpenAI SDK 用のランタイム別 fetch オプションを構築する）
 */
export function buildRuntimeFetchOptions(
  sdkType: 'openai',
  proxyUrl?: string,
): OpenAIRuntimeFetchOptions;
/**
 * Build runtime-specific fetch options for Anthropic SDK （Anthropic SDK 用のランタイム別 fetch オプションを構築する）
 */
export function buildRuntimeFetchOptions(
  sdkType: 'anthropic',
  proxyUrl?: string,
): AnthropicRuntimeFetchOptions;
/**
 * Build runtime-specific fetch options for Google GenAI (Gemini / Vertex) SDK （Google GenAI（Gemini / Vertex）SDK 用のランタイム別 fetch オプションを構築する）
 */
export function buildRuntimeFetchOptions(
  sdkType: 'gemini',
  proxyUrl?: string,
): GeminiRuntimeFetchOptions;
/**
 * Build runtime-specific fetch options based on the detected runtime and SDK type
 * This function applies runtime-specific configurations to handle timeout differences
 * across Node.js and Bun, ensuring user-configured timeout works as expected.
 *
 * 日本語
 * 検出したランタイムと SDK の種類に基づいて、ランタイム別の fetch オプションを構築する。
 * Node.js と Bun のタイムアウトの違いに対処するランタイム別の設定を適用し、ユーザーが設定した
 * タイムアウトが期待どおりに働くようにする。
 *
 * @param sdkType - The SDK type ('openai', 'anthropic', or 'gemini') to determine return type （戻り値の型を決める SDK の種類。'openai'・'anthropic'・'gemini' のいずれか）
 * @returns Runtime-specific options compatible with the specified SDK （指定 SDK と互換性のあるランタイム別のオプション）
 */
export function buildRuntimeFetchOptions(
  sdkType: SDKType,
  proxyUrl?: string,
):
  | OpenAIRuntimeFetchOptions
  | AnthropicRuntimeFetchOptions
  | GeminiRuntimeFetchOptions {
  const runtime = detectRuntime();

  // When using a custom dispatcher (proxy mode), disable undici timeouts (set to 0)
  // to let SDK's timeout parameter control the total request time. This ensures
  // user-configured timeouts work as expected for long-running requests.
  // When no proxy is configured, a bundled undici Agent with disabled timeouts
  // is used so local LLM backends (LM Studio, Ollama, etc.) are not limited
  // by undici's 300s default bodyTimeout.
  //
  // 日本語
  // 独自の Dispatcher を使う場合（プロキシモード）は undici のタイムアウトを無効化し（0 に設定）、
  // SDK の timeout パラメーターがリクエスト全体の時間を制御するようにする。これにより、長時間かかる
  // リクエストでもユーザーが設定したタイムアウトが期待どおりに働く。
  // プロキシが設定されていない場合も、タイムアウトを無効化した同梱 undici の Agent を使うので、
  // ローカルの LLM バックエンド（LM Studio、Ollama など）が undici の既定の 300 秒の bodyTimeout に制限されない。

  switch (runtime) {
    case 'bun': {
      if (sdkType === 'openai') {
        // Bun: Disable built-in 300s timeout to let OpenAI SDK timeout control
        // This ensures user-configured timeout works as expected without interference
        // Bun: 組み込みの 300 秒タイムアウトを無効化し、OpenAI SDK のタイムアウトに制御を任せる。
        // これにより、ユーザーが設定したタイムアウトが干渉なく期待どおりに働く。
        return {
          fetchOptions: {
            timeout: false,
          },
        };
      } else {
        // Bun: Use custom fetch to disable built-in 300s timeout so the
        // Anthropic SDK timeout and Gemini (Google GenAI) connect and
        // stream-guard timeouts control request lifecycle instead of Bun's
        // default timeout.
        // Note: Bun's fetch automatically uses proxy settings from environment
        // variables (HTTP_PROXY, HTTPS_PROXY, NO_PROXY), so proxy behavior is
        // preserved.
        //
        // 日本語
        // Bun: 独自の fetch を使って組み込みの 300 秒タイムアウトを無効化し、Bun の既定のタイムアウトではなく
        // Anthropic SDK のタイムアウトと Gemini（Google GenAI）の接続・ストリーム監視タイムアウトが
        // リクエストのライフサイクルを制御するようにする。
        // 注: Bun の fetch は環境変数（HTTP_PROXY、HTTPS_PROXY、NO_PROXY）のプロキシ設定を自動的に使うので、
        // プロキシの挙動は保たれる。
        const bunFetch: typeof fetch = async (
          input: RequestInfo | URL,
          init?: RequestInit,
        ) => {
          const bunFetchOptions: RequestInit = {
            ...init,
            // @ts-expect-error - Bun-specific timeout option
            timeout: false,
          };
          return fetch(input, bunFetchOptions);
        };
        return {
          fetch: bunFetch,
        };
      }
    }

    case 'node': {
      // Node.js: Use a custom undici dispatcher with disabled timeouts in both
      // proxy and no-proxy paths so SDK timeout controls the total request time.
      // No-proxy uses a plain Agent (not ProxyAgent) for local LLM backends.
      // Node.js: プロキシあり/なしの両方の経路で、タイムアウトを無効化した独自の undici Dispatcher を使い、
      // SDK のタイムアウトがリクエスト全体の時間を制御するようにする。
      // プロキシなしの場合は、ローカル LLM バックエンド向けに（ProxyAgent ではなく）素の Agent を使う。
      return buildFetchOptionsWithDispatcher(sdkType, proxyUrl);
    }

    default: {
      // Unknown runtime: treat as Node.js-like environment.
      // 不明なランタイム: Node.js に近い環境として扱う。
      return buildFetchOptionsWithDispatcher(sdkType, proxyUrl);
    }
  }
}

/**
 * Cache of shared dispatcher instances keyed by proxy URL.
 * Ensures preconnect and SDK clients share the same connection pool.
 *
 * 日本語
 * プロキシ URL をキーにした、共有 Dispatcher インスタンスのキャッシュ。
 * 事前接続（preconnect）と SDK クライアントが同じ接続プールを共有することを保証する。
 */
const dispatcherCache = new Map<string, Dispatcher>();

/**
 * Proxy dispatcher creation failure counts keyed by sanitized host. （プロキシ Dispatcher の作成失敗回数。キーは認証情報を除いたホスト）
 */
const proxyFailureCounts = new Map<string, number>();

/**
 * Fallback return value when no custom dispatcher is used.
 * OpenAI SDK accepts `undefined` for fetchOptions to use runtime built-in fetch;
 * Anthropic SDK and Google GenAI (Gemini) transport callers read properties from
 * the returned options object directly and require an empty object `{}`.
 *
 * 日本語
 * 独自の Dispatcher を使わない場合のフォールバックの戻り値。
 * OpenAI SDK は fetchOptions に `undefined` を受け付け、ランタイム組み込みの fetch を使う。
 * Anthropic SDK と Google GenAI（Gemini）の通信層の呼び出し元は、返されたオプションオブジェクトの
 * プロパティを直接読むので、空オブジェクト `{}` が必要。
 */
const NO_DISPATCHER_FALLBACK = {
  openai: undefined,
  anthropic: {},
  gemini: {},
} as const;

/**
 * Get or create a shared undici dispatcher for the given proxy configuration.
 * The dispatcher is cached so that preconnect and subsequent SDK requests
 * share the same connection pool, enabling TCP+TLS connection reuse.
 *
 * 日本語
 * 指定のプロキシ設定に対応する共有の undici Dispatcher を取得または作成する。
 * Dispatcher はキャッシュされるので、事前接続とその後の SDK リクエストが同じ接続プールを共有し、
 * TCP+TLS 接続を再利用できる。
 * 【補足】EnvHttpProxyAgent は NO_PROXY 環境変数を尊重し、対象ホストには直接接続する。
 *
 * @param proxyUrl - Proxy URL used to create a cached proxy dispatcher （キャッシュされたプロキシ Dispatcher を作るためのプロキシ URL）
 * @returns A cached undici dispatcher that honors NO_PROXY （NO_PROXY を尊重するキャッシュ済みの undici Dispatcher）
 */
export function getOrCreateSharedDispatcher(
  proxyUrl: string,
  insecure: boolean = isTlsVerificationDisabled(),
): Dispatcher {
  // Secure and insecure dispatchers must not share a cache entry, otherwise a
  // preconnect warmed without the flag could hand a verifying dispatcher to a
  // client that expects verification disabled (or vice versa).
  // 安全な（検証あり）Dispatcher と安全でない（検証なし）Dispatcher はキャッシュのエントリを共有しては
  // ならない。さもないと、フラグなしで温めた事前接続が、検証無効を期待するクライアントに検証ありの
  // Dispatcher を渡してしまう（逆も同様）。
  const cacheKey = insecure ? `${proxyUrl}#insecure` : proxyUrl;
  const cached = dispatcherCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const { EnvHttpProxyAgent } = requireUndici();
  const dispatcher = new EnvHttpProxyAgent({
    httpProxy: proxyUrl,
    httpsProxy: proxyUrl,
    headersTimeout: 0,
    bodyTimeout: 0,
    keepAliveTimeout: 60_000,
    // EnvHttpProxyAgent can dispatch either directly or through a proxy.
    // `connect` covers a direct NO_PROXY connection, `requestTls` covers the
    // origin through a proxy, and `proxyTls` covers an HTTPS proxy itself.
    // EnvHttpProxyAgent は直接にもプロキシ経由にも送信できる。`connect` は NO_PROXY による直接接続を、
    // `requestTls` はプロキシ経由での接続先（オリジン）を、`proxyTls` は HTTPS プロキシ自体への接続を対象とする。
    ...(insecure
      ? {
          connect: { rejectUnauthorized: false },
          requestTls: { rejectUnauthorized: false },
          proxyTls: { rejectUnauthorized: false },
        }
      : {}),
  });

  dispatcherCache.set(cacheKey, dispatcher);
  return dispatcher;
}

// 【補足】Config が解決した明示的なプロキシ URL を保持するモジュール変数（MCP の fetch などが参照する）。
let resolvedProxyUrlForRuntimeFetch: string | undefined;

/**
 * Records the explicit proxy URL (`--proxy` / `settings.proxy`, resolved by
 * `Config.getProxy()`) at the moment the config installs the process-wide
 * proxy dispatcher. Paths without a Config reference — the MCP transport
 * fetch below — read it back so an explicitly configured proxy is honored
 * even off the global dispatcher.
 *
 * 日本語
 * 設定がプロセス全体のプロキシ Dispatcher を設定した時点で、明示的なプロキシ URL（`--proxy` /
 * `settings.proxy`。`Config.getProxy()` で解決されるもの）を記録する。Config への参照を持たない経路
 * — 下の MCP 通信の fetch — がそれを読み戻すことで、グローバル Dispatcher を使わない経路でも
 * 明示的に設定したプロキシが尊重される。
 * 【補足】呼び出し元: packages/core/src/config/config.ts。空文字は undefined として扱う。
 */
export function setResolvedProxyUrlForRuntimeFetch(
  proxyUrl: string | undefined,
): void {
  resolvedProxyUrlForRuntimeFetch = proxyUrl || undefined;
}

/**
 * Cached dispatcher for the MCP streamable HTTP fetch (#7147/#7195): the MCP
 * transport pins undici's own fetch with a dedicated dispatcher (Node's
 * bundled fetch stalls same-origin POSTs behind the transport's standalone
 * SSE stream), and that dispatcher must still honor proxies:
 *
 * - With an explicit `--proxy`/settings proxy (recorded via
 *   {@link setResolvedProxyUrlForRuntimeFetch}) it reuses the same cached
 *   proxy-aware dispatcher as the LLM path (`getOrCreateSharedDispatcher`),
 *   so MCP and LLM traffic share one pool and one timeout policy.
 * - Otherwise it uses a cached `EnvHttpProxyAgent` with no explicit URL,
 *   which honors `HTTP(S)_PROXY`/`NO_PROXY` from the environment and
 *   dispatches directly when none are set — with the same disabled
 *   header/body timeouts (a standalone SSE stream legitimately idles past
 *   undici's 300s defaults).
 *
 * 日本語
 * MCP の Streamable HTTP 用 fetch のためのキャッシュ済み Dispatcher（#7147/#7195）: MCP の通信層は
 * 専用の Dispatcher で undici 自身の fetch を固定している（Node 同梱の fetch では、通信層の独立した
 * SSE ストリームの後ろで同一オリジンへの POST が詰まってしまう）。それでもこの Dispatcher は
 * プロキシを尊重しなければならない:
 *
 * - 明示的な `--proxy`/設定のプロキシがある場合（{@link setResolvedProxyUrlForRuntimeFetch} で記録）、
 *   LLM の経路と同じキャッシュ済みのプロキシ対応 Dispatcher（`getOrCreateSharedDispatcher`）を再利用し、
 *   MCP と LLM の通信が 1 つの接続プールと 1 つのタイムアウト方針を共有する。
 * - そうでなければ、URL を明示しないキャッシュ済みの `EnvHttpProxyAgent` を使う。これは環境変数の
 *   `HTTP(S)_PROXY`/`NO_PROXY` を尊重し、何も設定されていなければ直接送信する — ヘッダー/本文の
 *   タイムアウトも同じく無効化する（独立した SSE ストリームは undici の既定の 300 秒を超えて
 *   正当にアイドル状態になり得るため）。
 */
export function getOrCreateMcpDispatcher(
  insecure: boolean = isTlsVerificationDisabled(),
): Dispatcher {
  if (resolvedProxyUrlForRuntimeFetch) {
    return getOrCreateSharedDispatcher(
      resolvedProxyUrlForRuntimeFetch,
      insecure,
    );
  }
  const cacheKey = insecure ? '__env_proxy__#insecure' : '__env_proxy__';
  const cached = dispatcherCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const { EnvHttpProxyAgent } = requireUndici();
  const dispatcher = new EnvHttpProxyAgent({
    headersTimeout: 0,
    bodyTimeout: 0,
    keepAliveTimeout: 60_000,
    ...(insecure
      ? {
          connect: { rejectUnauthorized: false },
          requestTls: { rejectUnauthorized: false },
          proxyTls: { rejectUnauthorized: false },
        }
      : {}),
  });
  dispatcherCache.set(cacheKey, dispatcher);
  return dispatcher;
}

/**
 * Reset the dispatcher cache (for testing only) （Dispatcher のキャッシュをリセットする（テスト専用））
 * @internal
 */
export function resetDispatcherCache(): void {
  dispatcherCache.clear();
  proxyFailureCounts.clear();
  resolvedProxyUrlForRuntimeFetch = undefined;
}

/**
 * Extract hostname (with port) from a proxy URL for deduplication.
 *
 * This function extracts just the host part from a proxy URL, removing any
 * credentials. This allows different credentials for the same host to be
 * logged separately when dispatcher creation fails, enabling administrators
 * to diagnose credential issues.
 *
 * Examples:
 * - `http://user:pass@proxy.example.com:8080` → `proxy.example.com:8080`
 * - `https://proxy.example.com:8080` → `proxy.example.com:8080`
 *
 * 日本語
 * 重複排除のために、プロキシ URL からホスト名（ポート付き）を取り出す。
 *
 * この関数はプロキシ URL からホスト部分だけを取り出し、認証情報を取り除く。これにより、
 * Dispatcher の作成が失敗したとき、同じホストに対する異なる認証情報を別々にログに残せるので、
 * 管理者が認証情報の問題を診断できる。
 *
 * 例:
 * - `http://user:pass@proxy.example.com:8080` → `proxy.example.com:8080`
 * - `https://proxy.example.com:8080` → `proxy.example.com:8080`
 *
 * @param proxyUrl - Proxy URL that may contain credentials （認証情報を含み得るプロキシ URL）
 * @returns Hostname with port (credentials removed) （ポート付きのホスト名（認証情報は除去済み））
 */
export function extractHostnameFromProxyUrl(proxyUrl: string): string {
  try {
    const url = new URL(proxyUrl);
    if (url.hostname) {
      return url.port ? `${url.hostname}:${url.port}` : url.hostname;
    }
  } catch {
    // Fall through to the regex fallback below.
    // 下の正規表現によるフォールバックへ進む。
  }

  // 【補足】URL として解釈できない場合は '@' の後ろのホスト部分を正規表現で拾い、それも無理なら全体を伏せ字処理して返す。
  const match = proxyUrl.match(/@([^:/\s]+)(:\d+)?/);
  return match ? match[1] + (match[2] ?? '') : redactProxyCredentials(proxyUrl);
}

// 【補足】以下 4 つは redactProxyCredentials のヘルパー。スキーム無しで「token@host:port」の形の文字列が
// プロキシの認証情報らしいか（メールアドレスや git@github.com:22 のような SSH 形式ではないか）を判定する。
// hasPlausibleProxyPort: ホストに 80〜65535 のポートが付いているか。
function hasPlausibleProxyPort(host: string): boolean {
  const portMatch = host.match(/:(\d{1,5})$/);
  if (!portMatch) {
    return false;
  }

  const port = Number(portMatch[1]);
  return port >= 80 && port <= 65535;
}

// 【補足】localhost、IPv4 アドレス、または proxy/gateway/gw/squid というラベルを含むホスト名か。
function hasLocalOrProxyLikeHost(host: string): boolean {
  const hostWithoutPort = host.replace(/:\d{1,5}$/, '').toLowerCase();
  if (hostWithoutPort === 'localhost') {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostWithoutPort)) {
    return true;
  }
  return hostWithoutPort
    .split(/[.-]/)
    .some((label) => /^(proxy|gateway|gw|squid)\d*$/.test(label));
}

// 【補足】該当箇所の直前 80 文字に、接続エラーやプロキシに関する単語が出てくるか。
function hasNetworkErrorContext(message: string, offset: number): boolean {
  const context = message.slice(Math.max(0, offset - 80), offset).toLowerCase();
  return /\b(connect|dispatcher|econnrefused|econnreset|enotfound|etimedout|proxy|tunnel)\b/.test(
    context,
  );
}

// 【補足】パスワードを含まない（token だけの）userinfo を伏せ字にすべきかの最終判定。
function shouldRedactTokenOnlyCredential(
  host: string,
  message: string,
  offset: number,
): boolean {
  return (
    hasPlausibleProxyPort(host) &&
    (hasLocalOrProxyLikeHost(host) || hasNetworkErrorContext(message, offset))
  );
}

/**
 * Redact proxy credentials from error messages to prevent credential leakage.
 *
 * Per RFC 3986, userinfo cannot contain unencoded '@', so `[^/\s]*` correctly
 * matches only the userinfo portion without over-consuming hostname or unrelated '@'.
 * The /g flag ensures all credential occurrences in multi-line error chains are redacted.
 *
 * Two patterns are supported:
 * - With scheme: `http://user:pass@proxy.local` → `http://<redacted>@proxy.local`
 * - Without scheme (Node.js native errors): `token@proxy.local:8080` → `<redacted>@proxy.local:8080`
 *
 * Scheme-less token-only credentials are only redacted when the host has a
 * plausible proxy port and either local/proxy-like host structure or nearby
 * network-error context. This avoids mangling email or SSH-like strings such
 * as `git@github.com:22` and `user@example.com:123`.
 *
 * 日本語
 * 認証情報の漏洩を防ぐため、エラーメッセージからプロキシの認証情報を伏せ字にする。
 *
 * RFC 3986 では userinfo にエンコードされていない '@' を含められないので、`[^/\s]*` はホスト名や
 * 無関係な '@' まで食い込まずに userinfo 部分だけに正しく一致する。
 * /g フラグにより、複数行にわたるエラーの連鎖に含まれるすべての認証情報が伏せ字になる。
 *
 * 2 つのパターンに対応する:
 * - スキームあり: `http://user:pass@proxy.local` → `http://<redacted>@proxy.local`
 * - スキームなし（Node.js ネイティブのエラー）: `token@proxy.local:8080` → `<redacted>@proxy.local:8080`
 *
 * スキームなしで token だけの認証情報は、ホストにプロキシらしいポートがあり、かつ、ローカル/プロキシらしい
 * ホスト構造か近くにネットワークエラーの文脈がある場合にだけ伏せ字にする。これにより、
 * `git@github.com:22` や `user@example.com:123` のようなメールや SSH 風の文字列を壊さないようにしている。
 *
 * @param message - Error message that may contain proxy URLs with credentials （認証情報付きのプロキシ URL を含み得るエラーメッセージ）
 * @returns Message with all proxy credentials replaced by '<redacted>' （すべてのプロキシ認証情報を '<redacted>' に置き換えたメッセージ）
 */
export function redactProxyCredentials(message: string): string {
  // Primary: match URLs with scheme (http://user:pass@host or https://user:pass@host)
  // 主処理: スキーム付きの URL（http://user:pass@host や https://user:pass@host）に一致させる
  let result = message.replace(/\/\/[^/\s]*@/g, '//<redacted>@');
  // Fallback: match bare credential patterns without scheme (e.g., Node.js
  // native errors). Redact password-bearing userinfo, or token-only userinfo
  // when the host has an explicit non-low port that looks like a proxy endpoint
  // rather than an SSH port or email line reference.
  //
  // 日本語
  // フォールバック: スキームの無い素の認証情報パターン（例: Node.js ネイティブのエラー）に一致させる。
  // パスワードを含む userinfo は伏せ字にし、token だけの userinfo は、ホストに SSH のポートやメールの行参照
  // ではなくプロキシのエンドポイントらしい、低すぎない明示的なポートがある場合に伏せ字にする。
  // 【補足】replace の第 2 引数のコールバックは (一致全体, キャプチャ1, キャプチャ2, 一致位置, 元文字列) を受け取る。
  result = result.replace(
    /(^|[\s([=:])([^\s/@()[\]=]+@[^@\s/()[\]=]+)/g,
    (
      match,
      prefix: string,
      candidate: string,
      offset: number,
      message: string,
    ) => {
      const atIndex = candidate.indexOf('@');
      const userInfo = candidate.slice(0, atIndex);
      const host = candidate.slice(atIndex + 1);

      if (
        !userInfo.includes(':') &&
        !shouldRedactTokenOnlyCredential(host, message, offset)
      ) {
        return match;
      }

      return `${prefix}<redacted>@${host}`;
    },
  );
  return result;
}

/**
 * Redact proxy credentials from thrown SDK errors in-place where possible.
 *
 * Preserving or cloning from the original error object keeps SDK-specific
 * fields such as status, code, and retry metadata intact while preventing
 * proxy credentials from leaking through message, stack, logs, or upstream
 * crash reports.
 *
 * 日本語
 * 投げられた SDK のエラーから、可能な限りその場で（in-place）プロキシの認証情報を伏せ字にする。
 *
 * 元のエラーオブジェクトを保持するか、そこから複製することで、status・code・リトライ用のメタデータ
 * といった SDK 固有のフィールドを保ちつつ、プロキシの認証情報が message・stack・ログ・上流の
 * クラッシュレポートを通じて漏れるのを防ぐ。
 * 【補足】処理の流れ（redactProxyErrorValue）:
 * 1. 文字列ならそのまま伏せ字処理、オブジェクトでなければそのまま返す
 * 2. message/stack に変更が無く cause/errors も無ければ元のオブジェクトを返す
 * 3. 書き込めないプロパティがあればプロトタイプを引き継いだ複製を作って伏せ字の値を設定する
 * 4. 書き込めるならその場で書き換え（失敗したら複製にフォールバック）
 * cause や errors（AggregateError など）は再帰的に処理し、WeakMap で循環参照を検出する。
 *
 * @param error - Error-like value that may contain proxy credentials （プロキシの認証情報を含み得るエラーのような値）
 * @returns A redacted error value, reusing the original object when writable （伏せ字処理済みのエラー値。書き込み可能なら元のオブジェクトを再利用する）
 */
export function redactProxyError(error: unknown): unknown {
  return redactProxyErrorValue(error, new WeakMap<object, unknown>());
}

// 【補足】redactProxyError の本体。seen は処理済みオブジェクト → 結果の対応表（循環参照と重複処理の防止）。
function redactProxyErrorValue(
  error: unknown,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof error === 'string') {
    return redactProxyCredentials(error);
  }

  if (!error || typeof error !== 'object') {
    return error;
  }

  if (seen.has(error)) {
    return seen.get(error);
  }

  const errorRecord = error as {
    message?: unknown;
    stack?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  const redactedMessage =
    typeof errorRecord.message === 'string'
      ? redactProxyCredentials(errorRecord.message)
      : undefined;
  const redactedStack =
    typeof errorRecord.stack === 'string'
      ? redactProxyCredentials(errorRecord.stack)
      : undefined;
  let redactedCause: unknown = errorRecord.cause;
  let redactedErrors: unknown = errorRecord.errors;

  const messageUnchanged =
    redactedMessage === undefined || redactedMessage === errorRecord.message;
  const stackUnchanged =
    redactedStack === undefined || redactedStack === errorRecord.stack;

  if (
    messageUnchanged &&
    stackUnchanged &&
    errorRecord.cause === undefined &&
    errorRecord.errors === undefined
  ) {
    seen.set(error, error);
    return error;
  }

  // 【補足】message 等が読み取り専用（getter のみ・writable=false・凍結済みなど）なら複製が必要。
  const needsClone = shouldCloneForRedaction(error, errorRecord);

  if (needsClone) {
    const { clone, messageApplied } = createRedactedClone(
      error,
      redactedMessage,
    );
    seen.set(error, clone);

    if (errorRecord.cause !== undefined) {
      redactedCause = redactProxyErrorValue(errorRecord.cause, seen);
    }
    if (errorRecord.errors !== undefined) {
      redactedErrors = redactProxyErrorCollection(errorRecord.errors, seen);
    }

    cloneErrorWithRedactedFields(
      error,
      clone,
      messageApplied,
      redactedMessage,
      redactedStack,
      redactedCause,
      redactedErrors,
    );
    return clone;
  }

  seen.set(error, error);

  // 【補足】書き込み可能ならその場で書き換える。予期せず例外が出た場合は catch で複製に切り替える。
  try {
    if (redactedMessage !== undefined) {
      errorRecord.message = redactedMessage;
    }
    if (redactedStack !== undefined) {
      errorRecord.stack = redactedStack;
    }
    if (errorRecord.cause !== undefined) {
      redactedCause = redactProxyErrorValue(errorRecord.cause, seen);
      errorRecord.cause = redactedCause;
    }
    if (errorRecord.errors !== undefined) {
      redactedErrors = redactProxyErrorCollection(errorRecord.errors, seen);
      errorRecord.errors = redactedErrors;
    }
    return error;
  } catch {
    const { clone, messageApplied } = createRedactedClone(
      error,
      redactedMessage,
    );
    seen.set(error, clone);
    if (errorRecord.cause !== undefined) {
      redactedCause = redactProxyErrorValue(errorRecord.cause, seen);
    }
    if (errorRecord.errors !== undefined) {
      redactedErrors = redactProxyErrorCollection(errorRecord.errors, seen);
    }
    cloneErrorWithRedactedFields(
      error,
      clone,
      messageApplied,
      redactedMessage,
      redactedStack,
      redactedCause,
      redactedErrors,
    );
    return clone;
  }
}

// 【補足】DOMException（fetch の AbortError などで使われる Web 標準の例外）かどうかを判定する型ガード。
function isDomException(
  value: object,
): value is { name: string; message: string } {
  return (
    (typeof DOMException === 'function' && value instanceof DOMException) ||
    Object.prototype.toString.call(value) === '[object DOMException]'
  );
}

// 【補足】伏せ字用の複製の「器」を作る。DOMException は特別扱いでコンストラクタから作り直し、
// それ以外は同じプロトタイプを持つ空オブジェクトを作る（instanceof の判定が元と同じになる）。
function createRedactedClone(
  error: object,
  redactedMessage: string | undefined,
): { clone: object; messageApplied: boolean } {
  // DOMException prototype accessors (.name, .message, .code) enforce an
  // internal WebIDL brand check in Node.js; Object.create(DOMException.prototype)
  // produces an unbranded object whose .name getter throws ERR_INVALID_THIS.
  // DOMException のプロトタイプのアクセサ（.name、.message、.code）は、Node.js では内部的に WebIDL の
  // ブランドチェックを行う。Object.create(DOMException.prototype) はブランドの無いオブジェクトを作るので、
  // その .name の getter は ERR_INVALID_THIS を投げてしまう。
  if (isDomException(error) && typeof DOMException === 'function') {
    return {
      clone: new DOMException(redactedMessage ?? error.message, error.name),
      messageApplied: true,
    };
  }
  return {
    clone: Object.create(Object.getPrototypeOf(error)),
    messageApplied: false,
  };
}

// 【補足】errors プロパティ（AggregateError の内包エラー配列など）を要素ごとに伏せ字処理する。
function redactProxyErrorCollection(
  errors: unknown,
  seen: WeakMap<object, unknown>,
): unknown {
  if (!Array.isArray(errors)) {
    return redactProxyErrorValue(errors, seen);
  }

  if (seen.has(errors)) {
    return seen.get(errors);
  }

  const redactedErrors: unknown[] = [];
  seen.set(errors, redactedErrors);
  for (const error of errors) {
    redactedErrors.push(redactProxyErrorValue(error, seen));
  }
  return redactedErrors;
}

// 【補足】伏せ字にしたいプロパティのうち、1 つでも代入できないものがあれば複製が必要と判定する。
function shouldCloneForRedaction(
  error: object,
  errorRecord: {
    message?: unknown;
    stack?: unknown;
    cause?: unknown;
    errors?: unknown;
  },
): boolean {
  return (
    (typeof errorRecord.message === 'string' &&
      !canAssignProperty(error, 'message')) ||
    (typeof errorRecord.stack === 'string' &&
      !canAssignProperty(error, 'stack')) ||
    (errorRecord.cause !== undefined && !canAssignProperty(error, 'cause')) ||
    (errorRecord.errors !== undefined && !canAssignProperty(error, 'errors'))
  );
}

// 【補足】プロトタイプチェーンを遡ってプロパティ記述子を探し、代入可能か判定する。
// データプロパティなら writable、アクセサプロパティなら setter の有無で判断し、見つからなければ拡張可能かで判断する。
function canAssignProperty(target: object, key: PropertyKey): boolean {
  let current: object | null = target;

  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) {
      if ('writable' in descriptor) {
        return descriptor.writable === true;
      }
      return typeof descriptor.set === 'function';
    }
    current = Object.getPrototypeOf(current);
  }

  return Object.isExtensible(target);
}

// 【補足】元のエラーの自身のプロパティ（シンボルキーや列挙不可のものも含む）を、伏せ字の値に差し替えつつ
// 複製へコピーする。元に存在しなかった message/stack/cause/errors は列挙不可で追加する。
function cloneErrorWithRedactedFields(
  error: object,
  clone: object,
  messageApplied: boolean,
  redactedMessage: string | undefined,
  redactedStack: string | undefined,
  redactedCause: unknown,
  redactedErrors: unknown,
): void {
  const copiedKeys = new Set<PropertyKey>();
  for (const key of Reflect.ownKeys(error)) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    if (!descriptor) {
      continue;
    }

    copiedKeys.add(key);
    const updatedDescriptor = getRedactedPropertyDescriptor(
      key,
      descriptor,
      redactedMessage,
      redactedStack,
      redactedCause,
      redactedErrors,
    );

    try {
      Object.defineProperty(clone, key, updatedDescriptor);
    } catch {
      // Ignore non-critical metadata that cannot be copied.
      // コピーできない重要でないメタデータは無視する。
    }
  }

  if (!messageApplied) {
    defineMissingRedactedValue(clone, copiedKeys, 'message', redactedMessage);
  }
  defineMissingRedactedValue(clone, copiedKeys, 'stack', redactedStack);
  defineMissingRedactedValue(clone, copiedKeys, 'cause', redactedCause);
  defineMissingRedactedValue(clone, copiedKeys, 'errors', redactedErrors);
}

// 【補足】キーが伏せ字対象なら値を差し替えたプロパティ記述子を返す。getter だったものは値プロパティに変換する。
function getRedactedPropertyDescriptor(
  key: PropertyKey,
  descriptor: PropertyDescriptor,
  redactedMessage: string | undefined,
  redactedStack: string | undefined,
  redactedCause: unknown,
  redactedErrors: unknown,
): PropertyDescriptor {
  const redactedValue =
    key === 'message'
      ? redactedMessage
      : key === 'stack'
        ? redactedStack
        : key === 'cause'
          ? redactedCause
          : key === 'errors'
            ? redactedErrors
            : undefined;

  if (redactedValue === undefined) {
    return { ...descriptor };
  }

  if ('value' in descriptor) {
    return { ...descriptor, value: redactedValue };
  }

  return {
    configurable: descriptor.configurable,
    enumerable: descriptor.enumerable,
    value: redactedValue,
    writable: true,
  };
}

// 【補足】複製にまだ無いプロパティだけを列挙不可の値として定義する。
function defineMissingRedactedValue(
  target: object,
  copiedKeys: Set<PropertyKey>,
  key: PropertyKey,
  value: unknown,
): void {
  if (value === undefined || copiedKeys.has(key)) {
    return;
  }

  try {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: false,
      value,
      writable: true,
    });
  } catch {
    // Ignore non-critical metadata that cannot be copied.
    // コピーできない重要でないメタデータは無視する。
  }
}

// 【補足】ホストごとのプロキシ Dispatcher 作成失敗回数を加算して返す（ログに何回目の失敗かを出すため）。
function recordProxyFailure(hostname: string): number {
  const failureCount = (proxyFailureCounts.get(hostname) ?? 0) + 1;
  proxyFailureCounts.set(hostname, failureCount);
  return failureCount;
}

// 【補足】Node.js（および不明なランタイム）用の fetch オプションを作る。
// - プロキシなし: タイムアウト無効の素の Agent（キャッシュ）＋ undici の fetch
// - プロキシあり: 共有のプロキシ Dispatcher ＋ undici の fetch
// - プロキシ Dispatcher の作成に失敗: ログを出して NO_DISPATCHER_FALLBACK（直接接続）を返す
function buildFetchOptionsWithDispatcher(
  sdkType: SDKType,
  proxyUrl?: string,
):
  | OpenAIRuntimeFetchOptions
  | AnthropicRuntimeFetchOptions
  | GeminiRuntimeFetchOptions {
  const insecure = isTlsVerificationDisabled();
  const { Agent, fetch: undiciFetch } = requireUndici();
  // When no proxy is configured, use a cached plain undici Agent with disabled
  // timeouts (headersTimeout: 0, bodyTimeout: 0). This prevents undici's 300s
  // default bodyTimeout from aborting long-running requests to local LLM
  // backends (LM Studio, Ollama, llama.cpp, MLX). The Agent is cached for
  // connection pool reuse, matching the proxy path's caching behavior.
  //
  // 日本語
  // プロキシが設定されていない場合は、タイムアウトを無効化した（headersTimeout: 0、bodyTimeout: 0）
  // キャッシュ済みの素の undici Agent を使う。これにより、undici の既定の 300 秒の bodyTimeout が、
  // ローカル LLM バックエンド（LM Studio、Ollama、llama.cpp、MLX）への長時間のリクエストを中断するのを防ぐ。
  // Agent は接続プールを再利用するためにキャッシュし、プロキシ経路のキャッシュ動作と揃えている。
  if (!proxyUrl) {
    const NO_PROXY_KEY = insecure ? '__no_proxy__#insecure' : '__no_proxy__';
    let dispatcher = dispatcherCache.get(NO_PROXY_KEY);
    if (!dispatcher) {
      dispatcher = new Agent({
        headersTimeout: 0,
        bodyTimeout: 0,
        keepAliveTimeout: 60_000,
        // For a direct (non-proxy) Agent, `connect` options flow straight to
        // the TLS connector, so this disables upstream cert verification.
        // 直接接続（非プロキシ）の Agent では `connect` オプションがそのまま TLS コネクタに渡るので、
        // これで上流の証明書検証が無効になる。
        ...(insecure ? { connect: { rejectUnauthorized: false } } : {}),
      });
      dispatcherCache.set(NO_PROXY_KEY, dispatcher);
    }
    return { fetchOptions: { dispatcher }, fetch: undiciFetch };
  }

  try {
    const dispatcher = getOrCreateSharedDispatcher(proxyUrl, insecure);
    // Pin fetch to undici's own implementation so the dispatcher and fetch
    // come from the same undici version. Node's bundled undici may differ in
    // major version from the packaged one (e.g. v8 vs v7), which
    // breaks dispatcher handler-interface checks (`invalid onError method`).
    // The no-proxy branch above also pins undiciFetch for consistency.
    //
    // 日本語
    // fetch を undici 自身の実装に固定し、Dispatcher と fetch が同じバージョンの undici から来るようにする。
    // Node 同梱の undici はパッケージに含めたものとメジャーバージョンが異なることがあり（例: v8 と v7）、
    // Dispatcher のハンドラーインターフェースの検査が壊れる（`invalid onError method`）。
    // 上のプロキシなしの分岐も一貫性のため undiciFetch に固定している。
    return { fetchOptions: { dispatcher }, fetch: undiciFetch };
  } catch (error) {
    // Log dispatcher creation failure - requests will fallback to direct connection
    // bypassing the configured proxy. This is important for environments requiring
    // proxy for security controls (TLS inspection, traffic logging).
    // Log only the hostname (without credentials) to avoid credential leakage,
    // and do not deduplicate so that administrators can see each credential change
    // attempt's failure when debugging proxy issues.
    //
    // 日本語
    // Dispatcher の作成失敗をログに残す — リクエストは設定したプロキシを迂回して直接接続にフォールバックする。
    // これは、セキュリティ管理（TLS インスペクション、通信ログ）のためにプロキシを必須とする環境では重要である。
    // 認証情報の漏洩を避けるためホスト名（認証情報なし）だけを記録し、重複排除はしない。これにより、
    // プロキシの問題をデバッグする際に、管理者が認証情報を変更して試すたびの失敗を確認できる。
    const hostname = extractHostnameFromProxyUrl(proxyUrl);
    const failureCount = recordProxyFailure(hostname);
    const failureLabel =
      failureCount === 1 ? 'first failure' : `failure #${failureCount}`;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const redactedMessage = redactProxyCredentials(errorMessage);
    const logMessage = `Failed to create proxy dispatcher for ${hostname} (${failureLabel}), falling back to direct connection: ${redactedMessage}`;
    debugLogger.warn(logMessage);
    // Dual logging: debugLogger writes to ~/.qwen/debug/ (for local debugging),
    // console.error writes to stderr (captured by container orchestrators and log aggregators).
    // This ensures visibility in production even when debug sessions are inactive.
    //
    // 日本語
    // 二重のログ出力: debugLogger は ~/.qwen/debug/ に書き込み（ローカルでのデバッグ用）、console.error は
    // stderr に書き込む（コンテナのオーケストレーターやログ集約基盤に取り込まれる）。これにより、
    // デバッグセッションが無効でも本番環境で確実に見えるようにする。
    // eslint-disable-next-line no-console
    console.error(`[RUNTIME_FETCH] ${logMessage}`);
    return NO_DISPATCHER_FALLBACK[sdkType];
  }
}
