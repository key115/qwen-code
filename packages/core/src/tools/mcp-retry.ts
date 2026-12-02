/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーとの通信で発生する「一時的な」ネットワーク障害を
// 判定し（isTransientNetworkError）、短い指数バックオフ（exponential backoff）で再試行する
// ユーティリティ（retryWithBackoff）を提供する。
// 主な呼び出し元: packages/core/src/tools/mcp-client.ts（OAuth 設定の取得、ツール/プロンプト/
// リソースの一覧取得などを retryWithBackoff で包んでいる）。
// 認証エラーや設定ミスのような「恒久的な」エラーは再試行しても無駄なので、即座に呼び出し元へ投げ直す。

import { getErrorMessage } from '../utils/errors.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('MCP_RETRY');

/** Default max retry attempts for transient network errors. （一時的なネットワークエラーに対する既定の最大リトライ回数。初回を含めると最大 3 回試行する） */
const DEFAULT_MAX_RETRIES = 2;

/** Base delay in ms for exponential backoff (doubles each attempt). （指数バックオフの基準待ち時間（ミリ秒）。試行ごとに倍になる: 200ms → 400ms …） */
const DEFAULT_BASE_DELAY_MS = 200;

/**
 * Node.js network error codes that indicate a transient failure worth
 * retrying. Permanent errors (auth, invalid config) are excluded.
 *
 * 日本語
 * 再試行する価値のある一時的な障害を示す Node.js のネットワークエラーコード。
 * 恒久的なエラー（認証、不正な設定）は含めない。
 * 【補足】ECONNRESET=接続リセット、ETIMEDOUT=タイムアウト、ENOTFOUND/EAI_AGAIN=DNS 解決失敗、
 * ECONNREFUSED=接続拒否、EPIPE=切断済みソケットへの書き込み、EHOSTUNREACH/ENETUNREACH=経路なし。
 */
const TRANSIENT_ERROR_CODES = [
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
];

/**
 * HTTP status patterns that indicate a temporary server-side failure.
 * Requires HTTP context (status text, "status code" prefix, or HTTP
 * response line) to avoid false positives on arbitrary numbers.
 *
 * 日本語
 * サーバー側の一時的な障害を示す HTTP ステータスのパターン。
 * 無関係な数値（例: メッセージ中の "503 items"）への誤検知を避けるため、HTTP の文脈
 * （ステータス文言、"status code" という接頭辞、または HTTP レスポンス行）を伴うものだけに一致させる。
 * 【補足】例: "503 Service Unavailable" / "status code: 502" / "HTTP/1.1 504"。
 */
const TRANSIENT_HTTP_STATUS_PATTERNS: RegExp[] = [
  /\b(502|503|504)\s+(Bad Gateway|Service Unavailable|Gateway Timeout)/i,
  /\bstatus\s*(?:code)?\s*[:=]?\s*(502|503|504)\b/i,
  /\bHTTP\/\S+\s+(502|503|504)\b/i,
];

/**
 * Determine whether an error is a transient network error that is
 * worth retrying. Permanent errors (auth failure, invalid config,
 * method-not-found) are NOT considered transient.
 *
 * Transient error codes / patterns:
 * - Node.js network error codes: ECONNRESET, ETIMEDOUT, ENOTFOUND,
 *   ECONNREFUSED, EAI_AGAIN, EPIPE, EHOSTUNREACH, ENETUNREACH
 * - MCP / JSON-RPC transport-level errors that embed those codes
 * - HTTP status codes that indicate temporary server-side failures:
 *   502 (Bad Gateway), 503 (Service Unavailable), 504 (Gateway Timeout)
 *
 * Non-transient (not retried):
 * - 401 (Unauthorized) / 403 (Forbidden) — auth / permission errors
 * - -32601 (Method not found) — server doesn't implement the method
 * - -32600 (Invalid request) / -32602 (Invalid params) — client bugs
 *
 * 日本語
 * エラーが再試行する価値のある一時的なネットワークエラーかどうかを判定する。
 * 恒久的なエラー（認証失敗、不正な設定、method-not-found）は一時的とみなさない。
 *
 * 一時的とみなすエラーコード / パターン:
 * - Node.js のネットワークエラーコード: ECONNRESET, ETIMEDOUT, ENOTFOUND,
 *   ECONNREFUSED, EAI_AGAIN, EPIPE, EHOSTUNREACH, ENETUNREACH
 * - それらのコードをメッセージに含む MCP / JSON-RPC のトランスポート層エラー
 * - サーバー側の一時的障害を示す HTTP ステータス:
 *   502 (Bad Gateway), 503 (Service Unavailable), 504 (Gateway Timeout)
 *
 * 一時的とみなさない（再試行しない）もの:
 * - 401 (Unauthorized) / 403 (Forbidden) — 認証 / 権限エラー
 * - -32601 (Method not found) — サーバーがそのメソッドを実装していない
 * - -32600 (Invalid request) / -32602 (Invalid params) — クライアント側のバグ
 *
 * 【補足】判定の優先順位: (1) JSON-RPC の恒久エラーコード → false、(2) メッセージに 401/403 → false、
 * (3) ネットワークエラーコード → true、(4) 502/503/504 パターン → true、
 * (5) 接続切断系の文言 → true、(6) それ以外 → false。
 * `error: unknown` は Java の Object に近いが、プロパティアクセス前に型の絞り込み（キャスト等）が必須。
 */
export function isTransientNetworkError(error: unknown): boolean {
  if (error == null) return false;

  // 【補足】`as { code?: unknown }` は型アサーション（Java のキャストに近いが実行時チェックはない）。
  // `?.` はオプショナルチェーンで、null/undefined なら undefined を返す。
  const code = (error as { code?: unknown } | null)?.code;
  if (code === -32601 || code === -32600 || code === -32602) return false;

  const message = getErrorMessage(error);

  // 【補足】文字列の部分一致による粗い判定。認証系エラーは他の一時的パターンより先に除外する。
  if (message.includes('401') || message.includes('403')) return false;

  for (const transientCode of TRANSIENT_ERROR_CODES) {
    if (message.includes(transientCode)) return true;
  }

  if (TRANSIENT_HTTP_STATUS_PATTERNS.some((re) => re.test(message))) {
    return true;
  }

  // 【補足】MCP SDK のトランスポート（stdio / Streamable HTTP）が接続断時に出す文言を一時的扱いにする。
  if (
    message.includes('Connection closed') ||
    message.includes('transport error') ||
    message.includes('Streamable HTTP connection')
  ) {
    return true;
  }

  return false;
}

/**
 * Retry a fallible async operation with short exponential backoff on
 * transient network errors. Permanent errors (auth, invalid config,
 * method-not-found) propagate immediately without retry.
 *
 * 日本語
 * 失敗しうる非同期処理を、一時的なネットワークエラーのときだけ短い指数バックオフで再試行する。
 * 恒久的なエラー（認証、不正な設定、method-not-found）は再試行せず即座に伝播させる。
 * 【補足】`<T>` はジェネリクス（Java と同様）。fn の戻り値型がそのまま戻り値型になる。
 * 【注意: 実装との差異】@throws には "AbortError" とあるが、実装（delayWithAbort）は
 * name が 'AbortError' の例外ではなく `new Error('Retry aborted')` を投げる。
 *
 * @param fn        The async operation to attempt.
 *                  （試行する非同期処理）
 * @param label     A human-readable label for debug logging.
 *                  （デバッグログ用の人間が読めるラベル）
 * @param opts      Optional overrides for maxRetries, baseDelayMs, and signal.
 *                  （maxRetries / baseDelayMs / signal（中断シグナル AbortSignal）の任意の上書き）
 * @returns         The result of `fn()` on success.
 *                  （成功時の `fn()` の結果）
 * @throws          The last error if all retries are exhausted, the
 *                  original error if it is not transient, or an
 *                  AbortError if the signal fires during backoff.
 *                  （リトライを使い切った場合は最後のエラー、一時的でない場合は元のエラー、
 *                  バックオフ待機中にシグナルが発火した場合は中断エラー）
 */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  label: string,
  opts?: { maxRetries?: number; baseDelayMs?: number; signal?: AbortSignal },
): Promise<T> {
  const maxRetries = opts?.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = opts?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const signal = opts?.signal;

  let lastError: unknown;
  // 【補足】attempt=0 が初回。maxRetries=2 なら最大 3 回試行し、待ち時間は 200ms, 400ms となる。
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      if (!isTransientNetworkError(error) || attempt === maxRetries) {
        throw error;
      }

      const delayMs = baseDelayMs * Math.pow(2, attempt);
      debugLogger.info(
        `Transient error on '${label}' (attempt ${attempt + 1}/${maxRetries + 1}), ` +
          `retrying in ${delayMs}ms: ${getErrorMessage(error)}`,
      );
      await delayWithAbort(delayMs, signal);
    }
  }
  // 【補足】ループ内で必ず return か throw するため通常は到達しない（型チェッカー向けの保険）。
  throw lastError;
}

// 【補足】ms ミリ秒待つ Promise を返す。待機中に signal が abort されたらタイマーを解除して
// reject する（ユーザーのキャンセル操作でリトライ待ちを即座に打ち切るため）。
// 正常にタイマーが満了した場合はリスナーを外してリーク（listener の残留）を防ぐ。
function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Retry aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error('Retry aborted'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
