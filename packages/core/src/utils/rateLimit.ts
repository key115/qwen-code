/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorStatus } from './errors.js';
import { isApiError, isStructuredError } from './quotaErrorDetection.js';
import { getRetryDelayMs } from './retryPolicy.js';

// 【補足】このファイルの役割: LLM プロバイダーから返るエラーが「レート制限（スロットリング）」かを判定し、
// 診断用の詳細（ステータス・プロバイダー固有コード・リクエスト ID など）を抽出し、再試行の待ち時間を計算する。
// HTTP エラーだけでなく、ストリーミング（SSE）途中で届くエラーフレームや、JSON 文字列を埋め込んだメッセージ
// など、プロバイダーごとにばらばらな形状を吸収するのが主な仕事。
// 主な呼び出し元: packages/core/src/core/llm-chat.ts（ストリーム側のレート制限リトライ）、
// utils/retryErrorClassification.ts（リトライ可否の判定）、utils/errorParsing.ts（エラー表示の整形）、
// core/openaiContentGenerator/errorHandler.ts・pipeline.ts（エラー詳細のログ出力）。

// Known rate-limit error codes across providers.
// 429  - Standard HTTP "Too Many Requests" (DashScope TPM, OpenAI, etc.)
// 503  - Provider throttling/overload (treated as rate-limit for retry UI)
// 1302 - Z.AI GLM rate limit (https://docs.z.ai/api-reference/api-code)
// 1305 - DashScope/IdealTalk internal rate limit (issue #1918)
//
// 日本語
// プロバイダー横断で既知のレート制限エラーコード。
// 429  - 標準的な HTTP "Too Many Requests"（DashScope の TPM 制限、OpenAI など）
// 503  - プロバイダーのスロットリング/過負荷（リトライ UI 上はレート制限として扱う）
// 1302 - Z.AI GLM のレート制限（https://docs.z.ai/api-reference/api-code）
// 1305 - DashScope/IdealTalk 内部のレート制限（issue #1918）
const RATE_LIMIT_ERROR_CODES = new Set([429, 503, 1302, 1305]);

// 【補足】リトライ待機中に UI（「n 秒後に再試行…」表示など）へ渡す情報。llm-chat.ts や turn.ts で使われる。
export interface RetryInfo {
  /** Formatted error message for display, produced by parseAndFormatApiError. （表示用に整形したエラーメッセージ。parseAndFormatApiError が生成する。） */
  message?: string;
  /** Current retry attempt (1-based). （現在のリトライ回数。1 始まり。） */
  attempt: number;
  /** Max retries allowed. （許可される最大リトライ回数。） */
  maxRetries: number;
  /** Delay in milliseconds before the retry happens. （リトライ実行までの待ち時間（ミリ秒）。） */
  delayMs: number;
  /** When called, resolves the delay promise early so the retry happens immediately. （呼ぶと待機用 Promise を早期に解決し、即座にリトライさせる。） */
  skipDelay: () => void;
}

// 【補足】レート制限エラーの診断情報（ログ・テレメトリ用）。transport はエラーが HTTP レスポンスで来たか、
// SSE ストリーム中で来たか、判別不能かを表す。ユニオン型 'http' | 'sse' | 'unknown' は Java の enum に近い。
export interface RateLimitErrorDetails {
  statusCode?: number;
  providerCode?: string;
  /**
   * The provider body's `type`, kept separate from `providerCode` rather than
   * folded into it. `providerCode` is compared by exact equality elsewhere
   * (`isAllocatedQuotaExceeded`) and is what the collapsed `code ?? type`
   * spelling has always produced, so it cannot carry both; a body with a
   * specific `code` beside a class-naming `type` needs the second value on its
   * own field to be readable at all.
   *
   * 日本語
   * プロバイダーのレスポンス本文の `type`。`providerCode` に畳み込まず別に保持する。`providerCode` は
   * 他の場所（`isAllocatedQuotaExceeded`）で完全一致比較されており、従来から `code ?? type` という
   * まとめた書き方で生成されてきた値なので、両方を載せることはできない。具体的な `code` の横に
   * 分類名を表す `type` を持つ本文では、2 つ目の値を独立したフィールドに置かないと読み取れない。
   */
  providerType?: string;
  providerMessage?: string;
  requestId?: string;
  transport: 'http' | 'sse' | 'unknown';
}

export interface RateLimitRetryDelayOptions {
  initialDelayMs: number;
  maxDelayMs: number;
  error?: unknown;
}

/**
 * Detects rate-limit / throttling errors and returns retry info.
 *
 * @param error - The error to check.
 * @param extraCodes - Additional error codes to treat as rate-limit errors,
 *   merged with the built-in set at call time (not mutating the default set).
 *
 * 日本語
 * レート制限/スロットリングのエラーを検出する（true/false を返す）。
 *
 * @param error - 判定するエラー。
 * @param extraCodes - レート制限として追加で扱うエラーコード。呼び出し時に組み込みの集合と合わせて判定する
 *   （既定の集合は変更しない）。
 *
 * 【補足】数値コードが取れればそれで判定し、取れなければ（ステータスなし）本文の type やメッセージ文言で判定する。
 */
export function isRateLimitError(
  error: unknown,
  extraCodes?: readonly number[],
): boolean {
  const code = getErrorCode(error);
  if (code === null) return isStatuslessThrottle(error);
  if (RATE_LIMIT_ERROR_CODES.has(code)) return true;
  if (extraCodes && extraCodes.includes(code)) return true;
  return false;
}

// 【補足】数値ステータスを持たないエラーについて、本文（直接・SSE の data 行・埋め込み JSON）の
// `type` が 'rate_limit_error' / 'overloaded_error'（Anthropic 互換の形式）か、あるいは
// invalid_request_error の中に「Too many requests … wait / try again」が入っているかで判定する。
function isStatuslessThrottle(error: unknown): boolean {
  for (const payload of [error, ...getJsonPayloads(error)]) {
    const selected = providerErrorSource(payload);
    if (!selected) continue;
    const { source } = selected;
    const { type, message } = source as { type?: unknown; message?: unknown };
    if (type === 'rate_limit_error' || type === 'overloaded_error') return true;
    if (type !== 'invalid_request_error' || typeof message !== 'string')
      continue;

    // Some gateways put a temporary throttle inside invalid_request_error,
    // with another JSON-encoded message instead of a numeric status.
    // 一部のゲートウェイは、一時的なスロットリングを invalid_request_error の中に入れ、数値ステータスの代わりに
    // さらに JSON エンコードしたメッセージを載せてくる。
    const detail = decodeProviderMessage(message)?.['message'] ?? message;
    if (
      typeof detail === 'string' &&
      /^too many requests\b/i.test(detail.trim()) &&
      /\b(?:wait|try(?:ing)? again)\b/i.test(detail)
    ) {
      return true;
    }
  }
  return false;
}

// 【補足】Record<string, unknown> は「キーが文字列・値が不明型」のオブジェクト（Java の Map<String, Object> に近い）。
type ProviderErrorSource = Record<string, unknown>;

// 【補足】`{ error: {...} }` のように入れ子になっていれば内側（source）を、そうでなければ自身を返す。
// direct は外側のオブジェクトで、request_id などが外側にだけある場合の参照に使う。
function providerErrorSource(
  payload: unknown,
): { source: ProviderErrorSource; direct: ProviderErrorSource } | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const direct = payload as ProviderErrorSource;
  const nested = direct['error'];
  const source =
    typeof nested === 'object' && nested !== null
      ? (nested as ProviderErrorSource)
      : direct;
  return { source, direct };
}

// 【補足】message 文字列自体が JSON の場合にそれを解析し、外側と内側のフィールドをマージして返す
// （内側が優先）。message を持たない・JSON でない場合は null。
function decodeProviderMessage(message: string): ProviderErrorSource | null {
  try {
    const selected = providerErrorSource(JSON.parse(message) as unknown);
    if (!selected || typeof selected.source['message'] !== 'string') {
      return null;
    }
    return { ...selected.direct, ...selected.source };
  } catch {
    return null;
  }
}

/**
 * Extracts structured diagnostic fields from known HTTP and SSE rate-limit
 * error shapes without changing retryability decisions.
 *
 * 日本語
 * 既知の HTTP / SSE のレート制限エラー形状から、構造化された診断フィールドを抽出する。
 * リトライ可否の判断は変えない（診断・ログ専用）。
 *
 * 【補足】`...(cond ? { key } : {})` はスプレッド構文で「条件を満たすときだけプロパティを追加する」慣用句。
 * undefined のプロパティ自体を作らないため、ログに `statusCode: undefined` のような項目が出ない。
 */
export function getRateLimitErrorDetails(
  error: unknown,
): RateLimitErrorDetails {
  const statusCode = getErrorStatus(error);
  const payload = getProviderErrorPayload(error);
  const message = getRawErrorMessage(error);
  const transport =
    message?.includes('event:error') || message?.includes('HTTP_STATUS/')
      ? 'sse'
      : statusCode !== undefined
        ? 'http'
        : 'unknown';

  return {
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(payload?.code !== undefined || payload?.type !== undefined
      ? { providerCode: String(payload.code ?? payload.type) }
      : {}),
    ...(payload?.type !== undefined ? { providerType: payload.type } : {}),
    ...(payload?.message !== undefined
      ? { providerMessage: payload.message }
      : {}),
    ...(payload?.requestId !== undefined
      ? { requestId: payload.requestId }
      : {}),
    transport,
  };
}

/**
 * Calculates the stream-side rate-limit retry delay.
 *
 * Retry-After is treated as a provider-supplied minimum wait, but the final
 * delay is still capped by maxDelayMs so an interactive session cannot be
 * parked indefinitely by an oversized header.
 *
 * 日本語
 * ストリーム側のレート制限リトライの待ち時間を計算する。
 *
 * Retry-After ヘッダーはプロバイダーが指定する最低待ち時間として扱うが、巨大な値のヘッダーによって
 * 対話セッションが無期限に止められないよう、最終的な待ち時間は maxDelayMs で上限を設ける。
 * 【補足】実計算は utils/retryPolicy.ts の getRetryDelayMs（指数バックオフ）に委譲している。
 */
export function getRateLimitRetryDelayMs(
  attempt: number,
  options: RateLimitRetryDelayOptions,
): number {
  return getRetryDelayMs({
    attempt,
    initialDelayMs: options.initialDelayMs,
    maxDelayMs: options.maxDelayMs,
    retryAfterMode: 'minimum',
    retryAfterMaxDelayMs: options.maxDelayMs,
    error: options.error,
  });
}

/**
 * Extracts the numeric error code from various error shapes.
 * Mirrors the same parsing patterns used by parseAndFormatApiError.
 *
 * 日本語
 * さまざまなエラー形状から数値のエラーコードを取り出す。
 * parseAndFormatApiError が使うのと同じ解析パターンに揃えている。
 * 【補足】優先順位: ApiError の .error.code → メッセージ中の JSON → StructuredError の .status
 * → Error の .status → getErrorStatus（SSE フレーム中の HTTP_STATUS/NNN 解析を含む）。
 */
function getErrorCode(error: unknown): number | null {
  // ApiError (.error.code) — fall through when the code is not a finite number
  // (e.g. DashScope `"code":"Throttling.AllocationQuota"`) so later handlers
  // can still recover a status from `.status` or the message.
  // ApiError（.error.code）— コードが有限の数値でない場合（例: DashScope の
  // `"code":"Throttling.AllocationQuota"`）は次へ進み、後続の処理が `.status` やメッセージから
  // ステータスを回収できるようにする。
  if (isApiError(error)) {
    const n = Number(error.error.code);
    if (Number.isFinite(n) && n > 0) return n;
  }

  // JSON in string / Error.message — check BEFORE isStructuredError because
  // Error instances also satisfy isStructuredError (both have .message).
  // 文字列 / Error.message 中の JSON — Error インスタンスも isStructuredError を満たす
  // （どちらも .message を持つ）ので、isStructuredError より先に確認する。
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : null;
  if (msg) {
    const i = msg.indexOf('{');
    if (i !== -1) {
      try {
        const p = JSON.parse(msg.substring(i)) as unknown;
        if (isApiError(p)) {
          const n = Number(p.error.code);
          if (Number.isFinite(n) && n > 0) return n;
        }
      } catch {
        /* not valid JSON */
        // 有効な JSON ではない（無視して次の判定へ）。
      }
    }
  }

  // StructuredError (.status) — plain objects from Gemini SDK.
  // Fall through when .status is missing so the getErrorStatus fallback
  // below can still recover a status from streamed SSE error frames.
  // StructuredError（.status）— Gemini SDK 由来のプレーンオブジェクト。
  // .status が無い場合は次へ進み、下の getErrorStatus フォールバックがストリーミングの
  // SSE エラーフレームからステータスを回収できるようにする。
  if (isStructuredError(error) && typeof error.status === 'number') {
    return error.status;
  }

  // HttpError (.status on Error)
  // HttpError（Error に .status が付いたもの）
  if (error instanceof Error && 'status' in error) {
    const s = (error as { status?: unknown }).status;
    if (typeof s === 'number') return s;
  }

  // Final fallback: delegate to getErrorStatus which also parses
  // `HTTP_STATUS/NNN` out of streamed SSE error frames (e.g. DashScope
  // `Throttling.AllocationQuota` where the SDK never surfaces a real HTTP
  // status because the stream opened with 200 OK).
  // 最終フォールバック: getErrorStatus に委譲する。これはストリーミングの SSE エラーフレームから
  // `HTTP_STATUS/NNN` も解析する（例: DashScope の `Throttling.AllocationQuota` では、ストリームが
  // 200 OK で開始されているため SDK が実際の HTTP ステータスを一切表面化しない）。
  return getErrorStatus(error) ?? null;
}

interface ProviderErrorPayload {
  code?: string | number;
  type?: string;
  message?: string;
  requestId?: string;
}

// 【補足】エラーから、プロバイダー本文の code / type / message / requestId を取り出す。
// 手順:
// 1. getJsonPayloads で候補の JSON（SSE の data 行、またはメッセージ中の {...}）を列挙する。
// 2. 各候補について、内側（source）→ message に埋め込まれた JSON（decoded）→ 外側（direct）の順で
//    各フィールドを探す（ネストした三項演算子は「最初に文字列/数値で見つかったもの」を選ぶ優先順位リスト）。
// 3. どれか 1 つでも見つかった最初の候補を採用。見つからなければ ApiError 形式から組み立てる。
function getProviderErrorPayload(error: unknown): ProviderErrorPayload | null {
  for (const payload of getJsonPayloads(error)) {
    const selected = providerErrorSource(payload);
    if (!selected) continue;
    const { source, direct } = selected;
    const decoded =
      typeof source['message'] === 'string'
        ? decodeProviderMessage(source['message'])
        : null;
    const code =
      typeof source['code'] === 'string' || typeof source['code'] === 'number'
        ? source['code']
        : typeof decoded?.['code'] === 'string' ||
            typeof decoded?.['code'] === 'number'
          ? decoded['code']
          : undefined;
    const type =
      typeof source['type'] === 'string'
        ? source['type']
        : typeof decoded?.['type'] === 'string'
          ? decoded['type']
          : undefined;
    const message =
      typeof decoded?.['message'] === 'string'
        ? decoded['message']
        : typeof source['message'] === 'string'
          ? source['message']
          : undefined;
    const requestId =
      typeof source['request_id'] === 'string'
        ? source['request_id']
        : typeof source['requestId'] === 'string'
          ? source['requestId']
          : typeof direct['request_id'] === 'string'
            ? direct['request_id']
            : typeof direct['requestId'] === 'string'
              ? direct['requestId']
              : typeof decoded?.['request_id'] === 'string'
                ? decoded['request_id']
                : typeof decoded?.['requestId'] === 'string'
                  ? decoded['requestId']
                  : undefined;

    if (
      code !== undefined ||
      type !== undefined ||
      message !== undefined ||
      requestId !== undefined
    ) {
      return { code, type, message, requestId };
    }
  }

  if (isApiError(error)) {
    const decoded = decodeProviderMessage(error.error.message);
    return {
      code: error.error.code,
      ...(typeof decoded?.['type'] === 'string'
        ? { type: decoded['type'] }
        : {}),
      message:
        typeof decoded?.['message'] === 'string'
          ? decoded['message']
          : error.error.message,
    };
  }

  return null;
}

// 【補足】エラーメッセージから JSON ペイロードを抽出する。SSE 形式（`data: {...}` 行）があればその全行を、
// 無ければメッセージ中の最初の '{' から最後の '}' までを 1 つの JSON として解析する。
function getJsonPayloads(error: unknown): unknown[] {
  const message = getRawErrorMessage(error);
  if (!message) return [];

  const payloads: unknown[] = [];
  for (const line of message.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice('data:'.length).trim();
    if (!data || data === '[DONE]') continue;
    try {
      payloads.push(JSON.parse(data) as unknown);
    } catch {
      /* ignore invalid SSE data */
      // 不正な SSE データは無視する。
    }
  }

  if (payloads.length > 0) return payloads;

  const jsonStart = message.indexOf('{');
  const jsonEnd = message.lastIndexOf('}');
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    try {
      payloads.push(
        JSON.parse(message.slice(jsonStart, jsonEnd + 1)) as unknown,
      );
    } catch {
      /* ignore non-JSON message fragments */
      // JSON でないメッセージ断片は無視する。
    }
  }

  return payloads;
}

function getRawErrorMessage(error: unknown): string | null {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return null;
}
