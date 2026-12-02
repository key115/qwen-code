/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM プロバイダーへの HTTP リクエストを送る fetch 関数をラップし、
// (1) 特定のゲートウェイ（Routify。SESSION_ID_HEADER_HOSTS の alibaba-inc.com 配下ホスト）宛ての HTTPS リクエストに `session_id` ヘッダーを付与して
//     サーバー側でセッション単位の相関（correlation）を取れるようにする、
// (2) customHeaders 内の `${session_id}` プレースホルダーをリクエストごとに展開する
//     （outbound-dynamic-headers.ts に委譲）、
// (3) リトライ文脈が単発試行（singleAttempt）を要求していればリダイレクトを禁止する。
// 主な呼び出し元: openaiContentGenerator/provider/default.ts・dashscope.ts、
// anthropicContentGenerator/anthropicContentGenerator.ts、openaiResponsesContentGenerator/index.ts、
// tools/web-search-*.ts など（buildSessionAwareFetch / wrapFetchWithSessionId を SDK の fetch に渡す）。
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { retryContext } from '../utils/retryContext.js';
import {
  applyDynamicHeaderValues,
  hasDynamicPlaceholder,
  warnIfDynamicHeadersDisabled,
} from './outbound-dynamic-headers.js';

const debugLogger = createDebugLogger('OUTBOUND_CORRELATION');

// 【補足】session_id ヘッダーを自動付与してよい宛先ホストの許可リスト（完全一致）。
// これ以外のホストにはセッション ID を漏らさない。
export const SESSION_ID_HEADER = 'session_id';
export const SESSION_ID_HEADER_HOSTS: readonly string[] = [
  'routify.alibaba-inc.com',
  'routify-online.alibaba-inc.com',
  'routify-pub.alibaba-inc.com',
];

// 【補足】fetch と同じシグネチャを表す関数型。TypeScript では関数の型をこのように型エイリアスで
// 表現できる（Java の関数型インターフェースに相当）。
type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

function requestUrl(input: string | URL | Request): URL | undefined {
  try {
    if (typeof input === 'string') return new URL(input);
    if (input instanceof URL) return input;
    return new URL(input.url);
  } catch {
    return undefined;
  }
}

// 【補足】宛先が https かつ許可リストのホストで、セッション ID がある場合だけ
// `{ session_id: <id> }` を返す。それ以外や例外時は空オブジェクト（ヘッダーを付けない）。
// `{ [SESSION_ID_HEADER]: sessionId }` は計算されたプロパティ名（computed property name）の構文。
export function buildSessionIdHeaders(
  config: Config,
  destination: string | URL | Request,
): Record<string, string> {
  try {
    const url = requestUrl(destination);
    if (
      url?.protocol !== 'https:' ||
      !SESSION_ID_HEADER_HOSTS.includes(url.hostname.toLowerCase())
    ) {
      return {};
    }
    const sessionId = config.getSessionId();
    return sessionId ? { [SESSION_ID_HEADER]: sessionId } : {};
  } catch (error) {
    debugLogger.warn(
      `Unable to add ${SESSION_ID_HEADER} to outbound request: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return {};
  }
}

// 【補足】baseFetch をラップした fetch を返す。ジェネリクス TFetch により、呼び出し側が渡した
// fetch の型（SDK ごとに微妙に異なる）をそのまま戻り値の型として保つ。
// ラッパーの処理（リクエストごと）:
// 1. AsyncLocalStorage の retryContext から singleAttempt を読み、真なら redirect: 'error' を付与
// 2. 付与すべき session_id も展開すべきヘッダーも無ければ、そのまま元の fetch を呼ぶ
// 3. Request 由来のヘッダーと init のヘッダーをマージ → プレースホルダー展開 → session_id を設定
export function wrapFetchWithSessionId<TFetch>(
  baseFetch: TFetch,
  config: Config,
  customHeaders?: Record<string, string>,
): TFetch {
  const fetchLike = baseFetch as FetchLike;
  // Only providers with dynamic placeholders need to expand custom headers.
  // （カスタムヘッダーの展開が必要なのは、動的プレースホルダーを持つプロバイダーだけ）
  const expandsHeaders = Object.values(customHeaders ?? {}).some(
    (value) => typeof value === 'string' && hasDynamicPlaceholder(value),
  );
  if (expandsHeaders) warnIfDynamicHeadersDisabled(customHeaders, config);
  const wrapped: FetchLike = async (input, init) => {
    const singleAttempt = retryContext.getStore()?.singleAttempt;
    const requestInit: RequestInit | undefined = singleAttempt
      ? { ...init, redirect: 'error' }
      : init;
    const sessionHeaders = buildSessionIdHeaders(config, input);
    const sessionId = sessionHeaders[SESSION_ID_HEADER];
    if (!sessionId && !expandsHeaders) return fetchLike(input, requestInit);

    const headers = new Headers(
      input instanceof Request ? input.headers : undefined,
    );
    new Headers(requestInit?.headers).forEach((value, key) =>
      headers.set(key, value),
    );
    // Expand before the built-in header is written, so first-party
    // correlation still wins over anything the user configured — the
    // precedence documented for this wrapper (correlation > customHeaders).
    // （組み込みヘッダーを書き込む前に展開する。これにより、ユーザー設定よりも自前の相関ヘッダーが
    // 優先される。これはこのラッパーについて文書化された優先順位（相関 > customHeaders）である）
    if (expandsHeaders) applyDynamicHeaderValues(headers, config);
    if (sessionId) headers.set(SESSION_ID_HEADER, sessionId);
    return fetchLike(input, { ...requestInit, headers });
  };

  return wrapped as TFetch;
}

// 【補足】runtimeFetch（SDK オプションなどで指定された fetch。未指定なら undefined）があればそれを、
// 無ければグローバルの fetch をベースにラップした fetch を返す便利関数。
export function buildSessionAwareFetch(
  runtimeFetch: unknown,
  config: Config,
  customHeaders?: Record<string, string>,
): typeof globalThis.fetch {
  const baseFetch =
    (runtimeFetch as typeof globalThis.fetch | undefined) ?? globalThis.fetch;
  return wrapFetchWithSessionId(baseFetch, config, customHeaders);
}
