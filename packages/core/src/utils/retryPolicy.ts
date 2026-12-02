/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: リトライ待機時間の計算ポリシー（指数バックオフ＋ジッター＋Retry-After）と、
// SDK のエラーオブジェクトから HTTP ヘッダー（Retry-After など）を読み取るヘルパーを提供する。
// 主な利用元: packages/core/src/utils/retry.ts（retryWithBackoff）、packages/core/src/utils/rateLimit.ts、
// packages/core/src/core/llm-content-generator/llm-content-generator.ts、
// packages/core/src/utils/errorParsing.ts（getHeaderValue でリクエスト ID を取得）。
// 【補足】Retry-After ヘッダーの扱い方。'ignore' は無視、'minimum' は待ち時間の下限として使う。
export type RetryAfterMode = 'ignore' | 'minimum';

/**
 * Largest delay Node.js `setTimeout` can represent. Values above the signed
 * 32-bit limit overflow and fire immediately, which would turn a long
 * server-directed wait into a 0ms tight retry loop. Every computed delay is
 * clamped to this ceiling.
 *
 * 日本語
 * Node.js の `setTimeout` が表現できる最大の遅延。符号付き 32 ビット整数の上限を超える値は
 * オーバーフローして即座に発火してしまい、サーバー指定の長い待機が 0ms の高速リトライループに
 * 化けてしまう。計算した遅延はすべてこの上限で頭打ちにする。
 */
const MAX_TIMEOUT_MS = 2_147_483_647;

// 【補足】getRetryDelayMs の引数。
// - attempt: 何回目の試行か（1 始まり）。指数部の計算に使う
// - initialDelayMs / maxDelayMs: 初期待機時間と上限
// - error: Retry-After ヘッダーを読むための元エラー（retryAfterMode が 'minimum' のときだけ使う）
// - retryAfterMaxDelayMs: Retry-After 由来の待機の上限（省略時は maxDelayMs）
// - jitterRatio: ジッター（揺らぎ）の割合。0.3 なら ±30% の範囲で揺らす
// - random: 乱数関数（テストで固定値を差し込むため）
export interface RetryDelayPolicyOptions {
  attempt: number;
  initialDelayMs: number;
  maxDelayMs: number;
  error?: unknown;
  retryAfterMode?: RetryAfterMode;
  retryAfterMaxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

/**
 * Calculates a retry delay using a shared exponential-backoff policy.
 *
 * Retry-After handling depends on `retryAfterMode`:
 *   - `'ignore'` (default): do not parse Retry-After; always return the
 *     exponential delay (with optional jitter). Passing `error` alone does not
 *     enable Retry-After handling.
 *   - `'minimum'`: use Retry-After as a floor on the exponential delay.
 *
 * When Retry-After is honored, `jitterRatio` is intentionally not applied —
 * the server's wait is treated as exact.
 *
 * `retryAfterMaxDelayMs` caps the Retry-After-derived delay; defaults to
 * `maxDelayMs`.
 *
 * 日本語
 * 共通の指数バックオフ方針でリトライの待機時間を計算する。
 *
 * Retry-After の扱いは `retryAfterMode` で決まる:
 *   - `'ignore'`（既定）: Retry-After を解析せず、常に指数的な待機時間（任意でジッター付き）を返す。
 *     `error` を渡しただけでは Retry-After の処理は有効にならない。
 *   - `'minimum'`: Retry-After を指数的な待機時間の下限として使う。
 *
 * Retry-After を尊重する場合は、意図的に `jitterRatio` を適用しない — サーバーの指定待ち時間を
 * 正確な値として扱う。
 *
 * `retryAfterMaxDelayMs` は Retry-After 由来の待機時間の上限で、省略時は `maxDelayMs`。
 *
 * 【補足】例: initialDelayMs=1000, attempt=3 なら 1000 * 2^2 = 4000ms（maxDelayMs で頭打ち）。
 */
export function getRetryDelayMs(options: RetryDelayPolicyOptions): number {
  const normalizedAttempt = Math.max(1, options.attempt);
  // Bound every cap by the setTimeout ceiling, including the caller-supplied
  // maxDelayMs itself — otherwise an oversized maxDelayMs could let the
  // exponential or jittered delay overflow the timer and fire immediately.
  //
  // 日本語
  // 呼び出し元が渡した maxDelayMs 自体も含め、すべての上限を setTimeout の上限で制限する。
  // そうしないと、大きすぎる maxDelayMs によって指数的な待機やジッター付きの待機がタイマーを
  // オーバーフローさせ、即座に発火してしまう可能性がある。
  const delayCeilingMs = Math.min(options.maxDelayMs, MAX_TIMEOUT_MS);
  // Cap the exponent so a large attempt count in persistent mode cannot push
  // `Math.pow(2, n)` to Infinity. `2^31` already exceeds any realistic
  // maxDelayMs, so the subsequent Math.min still clamps correctly.
  //
  // 日本語
  // 指数を頭打ちにして、永続モードで試行回数が大きくなっても `Math.pow(2, n)` が Infinity に
  // ならないようにする。`2^31` は現実的などんな maxDelayMs よりも大きいので、後続の Math.min で
  // 正しく頭打ちされる。
  const exponent = Math.min(normalizedAttempt - 1, 31);
  const cappedExponentialDelayMs = Math.min(
    options.initialDelayMs * Math.pow(2, exponent),
    delayCeilingMs,
  );
  const retryAfterMode = options.retryAfterMode ?? 'ignore';
  const retryAfterMs =
    retryAfterMode === 'ignore' ? null : getRetryAfterDelayMs(options.error);

  if (retryAfterMs !== null && retryAfterMs > 0) {
    const retryAfterCapMs = Math.min(
      options.retryAfterMaxDelayMs ?? options.maxDelayMs,
      MAX_TIMEOUT_MS,
    );
    const cappedRetryAfterMs = Math.min(retryAfterMs, retryAfterCapMs);
    return Math.max(cappedExponentialDelayMs, cappedRetryAfterMs);
  }

  // 【補足】ジッター: 基準値 × jitterRatio × [-1, 1) の乱数を加える。多数のクライアントが同時に
  // 再試行してサーバーに負荷が集中する（thundering herd）のを避けるため。結果は 0 以上・上限以下に収める。
  const jitterRatio = options.jitterRatio ?? 0;
  if (jitterRatio <= 0) return cappedExponentialDelayMs;

  const random = options.random ?? Math.random;
  const jitter = cappedExponentialDelayMs * jitterRatio * (random() * 2 - 1);
  return Math.min(
    Math.max(0, cappedExponentialDelayMs + jitter),
    delayCeilingMs,
  );
}

/**
 * Extracts Retry-After from common SDK error header shapes.
 *
 * This intentionally checks both direct `error.headers` and
 * `error.response.headers`. Some SDKs surface response headers directly on the
 * thrown error, and those 429s should honor the provider-specified wait.
 *
 * 日本語
 * よくある SDK エラーのヘッダー形状から Retry-After を取り出す。
 *
 * 意図的に `error.headers` と `error.response.headers` の両方を確認する。SDK によっては
 * 応答ヘッダーを投げたエラーに直接載せており、そうした 429 でもプロバイダー指定の待ち時間を尊重すべきため。
 *
 * 【補足】優先順位: 1. retry-after-ms（ミリ秒） 2. retry-after の秒数 3. retry-after の HTTP 日付。
 * 解釈できなければ null を返す。日付が過去なら 0。
 */
export function getRetryAfterDelayMs(error: unknown): number | null {
  const millis =
    getHeaderValue(error, 'retry-after-ms') ??
    getResponseHeaderValue(error, 'retry-after-ms');
  if (millis !== null && /^\d+(\.\d+)?$/.test(millis.trim())) {
    const value = Number(millis);
    if (Number.isFinite(value)) return Math.min(value, MAX_TIMEOUT_MS);
  }
  const value =
    getHeaderValue(error, 'retry-after') ??
    getResponseHeaderValue(error, 'retry-after');
  if (value === null) return null;

  const trimmed = value.trim();
  // RFC 7231 delay-seconds is decimal digits only. Restrict parsing to a plain
  // (optionally fractional) decimal so non-RFC shapes Number() would otherwise
  // accept (e.g. "0x10", "1e3") fall through to the HTTP-date branch instead of
  // silently producing a wrong delay.
  //
  // 日本語
  // RFC 7231 の delay-seconds は 10 進数字のみ。解析対象を素の（小数部があってもよい）10 進数に限定し、
  // Number() なら受け付けてしまう RFC 外の形式（例: "0x10"、"1e3"）が誤った待機時間を黙って生まず、
  // HTTP 日付の分岐へ回るようにする。
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_TIMEOUT_MS);
    }
  }

  const retryAtMs = Date.parse(trimmed);
  if (!Number.isFinite(retryAtMs)) return null;

  const delayMs = retryAtMs - Date.now();
  return delayMs > 0 ? Math.min(delayMs, MAX_TIMEOUT_MS) : 0;
}

/**
 * Reads one response header off the common SDK error shapes.
 *
 * Handles both a `Headers` instance (openai-node assigns a real one to
 * `APIError.headers`, where bracket access reads `undefined` because it has no
 * own enumerable properties) and a plain record, matched case-insensitively.
 *
 * 日本語
 * よくある SDK エラーの形状から応答ヘッダーを 1 つ読み取る。
 *
 * `Headers` インスタンス（openai-node は `APIError.headers` に本物の Headers を設定する。これは
 * 列挙可能な自身のプロパティを持たないので、ブラケットアクセスでは `undefined` になる）と、
 * プレーンなレコードの両方に対応し、ヘッダー名は大文字小文字を区別せず照合する。
 */
export function getHeaderValue(
  error: unknown,
  headerName: string,
): string | null {
  if (!hasHeaders(error)) return null;

  const { headers } = error;
  if (typeof headers.get === 'function') {
    const value = headers.get(headerName);
    return typeof value === 'string' ? value : null;
  }

  if (typeof headers !== 'object' || headers === null) return null;

  const lowerHeaderName = headerName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lowerHeaderName) continue;
    return typeof value === 'string' ? value : null;
  }

  return null;
}

// 【補足】error.response.headers の形（axios / gaxios 系の SDK など）からヘッダーを読む。
function getResponseHeaderValue(
  error: unknown,
  headerName: string,
): string | null {
  if (!hasResponseHeaders(error)) return null;
  return getHeaderValue(error.response, headerName);
}

// 【補足】以下の 2 関数は型ガード（戻り値型 `error is {...}`）。true を返した後は、
// unknown 型の error を headers / response.headers を持つ型として安全に扱える。
function hasHeaders(error: unknown): error is {
  headers: { get?: (name: string) => unknown } | Record<string, unknown>;
} {
  return (
    typeof error === 'object' &&
    error !== null &&
    'headers' in error &&
    error.headers != null
  );
}

function hasResponseHeaders(error: unknown): error is {
  response: {
    headers: { get?: (name: string) => unknown } | Record<string, unknown>;
  };
} {
  return (
    typeof error === 'object' &&
    error !== null &&
    'response' in error &&
    typeof error.response === 'object' &&
    error.response !== null &&
    'headers' in error.response &&
    error.response.headers != null
  );
}
