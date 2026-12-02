/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  EmbedContentParameters,
  EmbedContentResponse,
  GenerateContentParameters,
  GenerateContentResponse,
  GenerateContentConfig,
  ThinkingLevel,
  Content,
  FunctionResponsePart,
  Part,
  HttpOptions,
} from '@google/genai';
import { GoogleGenAI } from '@google/genai';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
  InputModalities,
} from '../contentGenerator.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { REATTACH_BOUNDARY_METADATA } from '../../services/image-payload-references.js';
import { normalizeMediaMimeType } from '../../utils/media-mime.js';
import {
  reportLlmChunk,
  reportLlmRequest,
  reportLlmResponse,
  type GenAiAttemptHandle,
} from '../../telemetry/gen-ai-request.js';
import type { Config } from '../../config/config.js';
import {
  getEffectiveReasoning,
  resolveReasoningForModel,
} from '../reasoning-overrides.js';
import { supportsGeminiXhigh } from '../gemini-reasoning.js';
import { buildSessionIdHeaders } from '../outbound-session-id.js';
import {
  expandDynamicHeaders,
  hasDynamicPlaceholder,
  warnIfDynamicHeadersDisabled,
} from '../outbound-dynamic-headers.js';
import { isResponsesReasoningSignature } from '../../utils/thoughtUtils.js';
import { retryContext } from '../../utils/retryContext.js';
import { getRetryDelayMs } from '../../utils/retryPolicy.js';
import {
  buildRuntimeFetchOptions,
  preloadRuntimeFetchModule,
  redactProxyError,
} from '../../utils/runtimeFetchOptions.js';
import {
  DISABLED_REQUEST_TIMEOUT_MS,
  resolveRequestTimeout,
} from '../openaiContentGenerator/constants.js';
import {
  resolveStreamIdleTimeoutMs,
  resolveStreamMaxLifetimeMs,
  withStreamGuards,
} from '../stream-guards.js';
import { markRequestDispatched } from '../loggingContentGenerator/request-dispatch.js';

// 【補足】このファイルの役割: Google GenAI SDK（`@google/genai`）を使い、Gemini Developer API / Vertex AI と
// 通信する ContentGenerator 実装 LlmContentGenerator を定義する（旧名 GeminiContentGenerator）。
// 生成は llm-content-generator/index.ts の createLlmContentGenerator() が行い、さらにその呼び出し元は
// core/contentGenerator.ts の createContentGenerator()。会話制御側（core/llm-chat.ts, core/client.ts）は
// ContentGenerator インターフェース越しに generateContent / generateContentStream / embedContent を呼ぶ。
// 主な責務:
//   1. SDK の内部 HTTP 呼び出し（apiClient.apiCall）を差し替え、独自の fetch（undici）・プロキシ・
//      接続タイムアウト・SDK レベルのリトライ・サードパーティ互換ゲートウェイ向け認証ヘッダーを適用する
//      （installIsolatedTransport）。
//   2. 思考（thinking）設定の変換、モデルが対応しないモダリティ（画像/音声/動画/PDF）の除去、
//      空テキストパーツや不要な thought パーツの整理など、リクエスト内容の正規化。
//   3. テレメトリ（gen-ai-request）への要求/応答/チャンク報告と、ストリームのアイドル/寿命ガード。

const debugLogger = createDebugLogger('GEMINI');

// 【補足】SDK レベルのリトライ設定。408/429/5xx を一時的障害として再試行する。
// 待ち時間は 1 秒基準の指数バックオフ（exponential backoff）で最大 60 秒、±30% のジッター（jitter）を付ける。
// タイムアウト既定値: 生成 10 分、埋め込み（embedding）5 分。
const RETRYABLE_HTTP_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);
const DEFAULT_SDK_RETRY_ATTEMPTS = 5;
const DEFAULT_SDK_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_SDK_RETRY_MAX_DELAY_MS = 60_000;
const DEFAULT_SDK_RETRY_JITTER_RATIO = 0.3;
const DEFAULT_GEMINI_TIMEOUT_MS = 600_000;
const DEFAULT_EMBED_TIMEOUT_MS = 300_000;

/**
 * Strip redundant trailing API version segment(s) (`/v1beta` for Gemini
 * Developer API, `/v1beta1` for Vertex AI, with optional trailing slashes)
 * from a base URL before passing it to `@google/genai`, which appends its
 * own version prefix and would otherwise send `/v1beta/v1beta/` or
 * `/v1beta1/v1beta1/`.
 *
 * 日本語
 * ベース URL の末尾にある冗長な API バージョンのセグメント（Gemini Developer API なら `/v1beta`、
 * Vertex AI なら `/v1beta1`。末尾スラッシュがあってもよい）を、`@google/genai` に渡す前に取り除く。
 * SDK は自分でバージョンのプレフィックスを付け足すので、そのままだと `/v1beta/v1beta/` や
 * `/v1beta1/v1beta1/` に送信してしまう。
 * 【補足】例: `https://example.com/v1beta/` → `https://example.com`。`vertexai = false` は既定値付き引数。
 */
export function normalizeGeminiBaseUrl(
  baseUrl: string,
  vertexai = false,
): string {
  const versionPattern = vertexai ? /(?:\/v1beta1)+$/i : /(?:\/v1beta)+$/i;
  return baseUrl.trim().replace(/\/+$/, '').replace(versionPattern, '');
}

/**
 * Gemini 3+ models accept binary `audio/*` and `video/*` payloads directly
 * inside `functionResponse.parts` (`FunctionResponsePart`), whereas Gemini 2.5
 * and earlier return HTTP 400 `INVALID_ARGUMENT` for nested audio/video tool
 * outputs and require them on a top-level `user` turn.
 *
 * 日本語
 * Gemini 3 以降のモデルは、バイナリの `audio/*` や `video/*` ペイロードを `functionResponse.parts`
 * （`FunctionResponsePart`）の中で直接受け付ける。一方 Gemini 2.5 以前は、入れ子になった音声/動画のツール出力に
 * HTTP 400 `INVALID_ARGUMENT` を返し、それらを最上位の `user` ターンに置くことを要求する。
 * 【補足】`models/gemini-3-pro` のようなパス付き名でも、最後のセグメントだけを見てバージョン番号を判定する。
 */
export function supportsGeminiFunctionResponseAudioVideo(
  model: string | undefined,
): boolean {
  if (!model) return false;
  const leaf = model.trim().split('/').pop()?.toLowerCase() ?? '';
  return /^gemini-([3-9]|\d{2,})(?:[.-]|$)/.test(leaf);
}

// 【補足】MIME タイプを入力モダリティ（image / audio / video / pdf）に分類する。該当しなければ undefined。
// 戻り値型 `keyof InputModalities` は「InputModalities 型のプロパティ名のどれか」を表す文字列ユニオン型。
function getMediaModality(
  mimeType: string | undefined,
): keyof InputModalities | undefined {
  const normalized = normalizeMediaMimeType(mimeType);
  if (!normalized) {
    return undefined;
  }
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  if (normalized.startsWith('video/')) return 'video';
  if (normalized === 'application/pdf') return 'pdf';
  return undefined;
}

// 【補足】値が定義されたキーが `text` だけで、しかも空文字のパーツか（＝思考署名 thoughtSignature なども持たない
// 「中身のない」パーツか）。リクエスト送信前にこうした空パーツを除くために使う。
function isUnsignedEmptyTextPart(part: Part | string): boolean {
  if (typeof part !== 'object' || part === null) {
    return false;
  }
  const definedKeys = Object.keys(part).filter(
    (key) => (part as Record<string, unknown>)[key] !== undefined,
  );
  return (
    definedKeys.length === 1 && definedKeys[0] === 'text' && part.text === ''
  );
}

// 【補足】画像ペイロードの再添付境界を示すメタデータ（services/image-payload-references.ts）を持つパーツか。
function isReattachBoundaryPart(part: Part | string): boolean {
  return (
    typeof part === 'object' &&
    part !== null &&
    part.partMetadata?.[REATTACH_BOUNDARY_METADATA] === true
  );
}

/**
 * Thrown when the Gemini/Vertex connect phase (waiting for initial HTTP
 * response headers) exceeds the configured request timeout. Stamped with
 * `code: 'ETIMEDOUT'` so `classifyRetryError` classifies it as a retryable
 * transport timeout, matching `StreamConnectTimeoutError` on the Responses wire.
 *
 * 日本語
 * Gemini/Vertex の接続フェーズ（最初の HTTP 応答ヘッダーを待つ間）が設定されたリクエストタイムアウトを
 * 超えたときに投げられる。`code: 'ETIMEDOUT'` を付けてあるので、`classifyRetryError` は
 * Responses 方式の `StreamConnectTimeoutError` と同様に、再試行可能な通信タイムアウトとして分類する。
 * 【補足】`constructor(readonly connectTimeoutMs: number)` は引数プロパティ（parameter property）構文で、
 * 宣言と代入を兼ねて読み取り専用フィールドを作る（Java のフィールド宣言 + this.x = x を省略した形）。
 */
export class GeminiConnectTimeoutError extends Error {
  readonly code = 'ETIMEDOUT' as const;

  constructor(readonly connectTimeoutMs: number) {
    super(
      `Gemini API connect phase exceeded ${connectTimeoutMs}ms before any ` +
        `response headers arrived. Increase the model request timeout ` +
        `(or set it to 0 to disable this bound).`,
    );
    this.name = 'GeminiConnectTimeoutError';
  }
}

/**
 * Thrown when a non-streaming Gemini/Vertex request exceeds the configured
 * request timeout while reading the response body after headers have arrived.
 * Stamped with `code: 'ETIMEDOUT'` so `classifyRetryError` classifies it as a
 * retryable transport timeout.
 *
 * 日本語
 * 非ストリーミングの Gemini/Vertex リクエストで、ヘッダー受信後に応答本文を読んでいる間に、設定された
 * リクエストタイムアウトを超えたときに投げられる。`code: 'ETIMEDOUT'` を付けてあるので、
 * `classifyRetryError` は再試行可能な通信タイムアウトとして分類する。
 */
export class GeminiRequestTimeoutError extends Error {
  readonly code = 'ETIMEDOUT' as const;

  constructor(readonly timeoutMs: number) {
    super(
      `Gemini API non-streaming request exceeded ${timeoutMs}ms while reading ` +
        `the response body. Increase the model request timeout ` +
        `(or set it to 0 to disable this bound).`,
    );
    this.name = 'GeminiRequestTimeoutError';
  }
}

// 【補足】非ストリーミング要求でヘッダーが届いた時点で呼ばれるコールバックの型。残り時間（remainingMs）と、
// 本文読み込み中にタイムアウトしたら接続を中断する関数（abortConnect）を受け取る。
// 以下の GeminiStreamPart / GeminiApiClient は、SDK の非公開内部（apiClient）を安全に触るための最小限の型定義。
type NonStreamingHeaderCallback = (
  remainingMs: number,
  abortConnect: (reason: Error) => void,
) => void;

type GeminiStreamPart = { responseInternal: Response };

type GeminiApiClient = {
  clientOptions?: {
    httpOptions?: HttpOptions;
  };
  apiCall?(url: string, init: RequestInit): Promise<Response>;
  processStreamResponse?(response: Response): AsyncGenerator<GeminiStreamPart>;
  includeExtraHttpOptionsToRequestInit(
    init: RequestInit,
    options: HttpOptions,
    url: string,
    signal?: AbortSignal,
  ): Promise<RequestInit>;
};

// 【補足】Google 本家（generativelanguage.googleapis.com）以外の Gemini 互換ゲートウェイ宛てかを判定する。
// 解析できない URL は安全側に倒して「サードパーティ」とみなす。
function isThirdPartyGeminiBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname !== 'generativelanguage.googleapis.com';
  } catch {
    return true;
  }
}

// 【補足】SSE ストリームの非同期ジェネレーター（AsyncGenerator）をラップし、OpenAI 互換ゲートウェイなどが
// 末尾に送る `[DONE]` センチネルを検出したら、それを JSON として SDK に解析させずにストリームを正常終了させる。
// `next/return/throw` と `Symbol.asyncIterator` を自前実装した非同期イテレーターで、`for await` に渡せる。
function withoutDoneSentinel(
  stream: AsyncGenerator<GeminiStreamPart, void, unknown>,
  response: Response,
): AsyncGenerator<GeminiStreamPart, void, unknown> {
  const iterator = stream[Symbol.asyncIterator]();
  return {
    async next() {
      const result = await iterator.next();
      if (result.done) return result;
      const payload = await result.value.responseInternal.clone().text();
      if (payload.trim() !== '[DONE]') return result;
      await iterator.return?.();
      try {
        await response.body?.cancel();
      } catch {
        // A reset after a complete sentinel does not invalidate the response.
        // 完全なセンチネルを受け取った後の接続リセットは、応答を無効にしない（エラーは無視してよい）。
      }
      return { done: true, value: undefined };
    },
    async return() {
      if (iterator.return) return iterator.return();
      return { done: true, value: undefined };
    },
    async throw(error?: unknown) {
      if (iterator.throw) return iterator.throw(error);
      await iterator.return?.();
      throw error;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

// 【補足】中断シグナル（AbortSignal）付きのスリープ。ms 経過で resolve、途中で中断されたら AbortError で reject する。
// `timer.unref()` はこのタイマーだけが残っていてもプロセス終了を妨げないようにする Node.js の機能。
// `{ once: true }` で、リスナーは 1 回呼ばれたら自動的に外れる。
function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    return Promise.reject(abortErr);
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// 【補足】GoogleGenAI クライアントの内部 HTTP 層を差し替える（モンキーパッチ）。差し替えに成功したら true。
// SDK に公開の fetch フックが無いため、非公開の `apiClient.apiCall` と
// `includeExtraHttpOptionsToRequestInit` を上書きする。行うこと:
//   1. Vertex AI ではなくサードパーティゲートウェイ宛てなら `Authorization: Bearer <apiKey>` を補う
//      （Authorization が既にある場合や、ユーザーが x-goog-api-key を明示していた場合は除く）。
//   2. 同梱の undici fetch + dispatcher を使い、プロキシ設定と Node.js 既定の 300 秒タイムアウト回避を適用。
//   3. 接続フェーズ（応答ヘッダー到着まで）にタイムアウトを設ける。要求ごとの上書き値は WeakMap で対応付ける。
//   4. httpOptions.retryOptions が指定されたときだけ SDK レベルで再試行する。
//   5. 非ストリーミング要求では、ヘッダー到着後の本文読み込みに残り時間で期限を設けるコールバックを呼ぶ。
// WeakMap/WeakSet はキーのオブジェクトがガベージコレクションされるとエントリーも消えるので、
// 要求ごとの付随情報をメモリリークなく保持できる。
function installIsolatedTransport(
  client: GoogleGenAI,
  options: {
    apiKey?: string;
    getProxy?: () => string | undefined;
    connectTimeoutMs?: number;
    nonStreamingHeaderCallbacks?: WeakMap<
      AbortSignal,
      NonStreamingHeaderCallback
    >;
    perRequestTimeouts?: WeakMap<AbortSignal, number>;
  },
): boolean {
  // @google/genai 2.6 has no public fetch hook. Both model request paths use
  // this instance's final HTTP call after the SDK has built the URL and auth.
  // @google/genai 2.6 には公開の fetch フックが無い。モデルへの両方の要求経路（ストリーミング/非ストリーミング）は、
  // SDK が URL と認証を組み立てた後、このインスタンスの最終的な HTTP 呼び出しを使う。
  // 【補足】`as unknown as {...}` は型を強制的に読み替える二段キャスト（非公開プロパティへのアクセスのため）。
  const { apiClient } = client as unknown as {
    apiClient?: GeminiApiClient;
  };
  if (typeof apiClient?.apiCall !== 'function') return false;
  const destinations = new WeakMap<Response, string>();
  // apiCall shallow-copies RequestInit but preserves the Headers instance.
  // apiCall は RequestInit を浅くコピーするが、Headers インスタンスは同一のまま保たれる
  // （そのため Headers をキーにして要求ごとの情報を引き継げる）。
  const explicitNativeHeaderRequests = new WeakSet<Headers>();
  // Maps the SDK's per-request AbortSignal back to our non-streaming body
  // deadline callback registered under `abortScope.signal`, and maps the SDK's
  // per-request Headers instance to any per-request connect timeout override
  // (keyed on Headers so `httpOptions.timeout === 0` without an abortSignal
  // still suppresses constructor-level `connectTimeoutMs`).
  // SDK の要求ごとの AbortSignal を、`abortScope.signal` の下で登録した非ストリーミング本文の期限コールバックに
  // 対応付け直す。また SDK の要求ごとの Headers インスタンスを、要求ごとの接続タイムアウト上書き値に対応付ける
  // （Headers をキーにするので、abortSignal 無しの `httpOptions.timeout === 0` でもコンストラクター単位の
  // `connectTimeoutMs` を抑止できる）。
  const sdkSignalToHeaderCallback = new WeakMap<
    AbortSignal,
    NonStreamingHeaderCallback
  >();
  const sdkHeadersToConnectTimeout = new WeakMap<Headers, number>();
  if (typeof apiClient.includeExtraHttpOptionsToRequestInit === 'function') {
    const includeExtraHttpOptionsToRequestInit =
      apiClient.includeExtraHttpOptionsToRequestInit.bind(apiClient);
    apiClient.includeExtraHttpOptionsToRequestInit = async (
      init,
      httpOptions,
      url,
      signal,
    ) => {
      // The SDK only observes abort events after it starts building the request.
      // SDK が中断イベントを監視するのは要求の組み立て開始後だけなので、既に中断済みならここで即座に例外にする。
      signal?.throwIfAborted();
      const hasExplicitNativeHeader = Object.keys(
        httpOptions.headers ?? {},
      ).some((name) => name.toLowerCase() === 'x-goog-api-key');
      const request = await includeExtraHttpOptionsToRequestInit(
        init,
        httpOptions,
        url,
        signal,
      );
      if (request.headers instanceof Headers) {
        if (hasExplicitNativeHeader) {
          explicitNativeHeaderRequests.add(request.headers);
        }
        if (httpOptions.timeout !== undefined) {
          // Defer to the SDK's per-request `httpOptions.timeout` (including
          // `0` to disable) so constructor-level `connectTimeoutMs` does not
          // cut the connect phase shorter than an explicit request timeout.
          // SDK の要求ごとの `httpOptions.timeout`（無効化を意味する `0` を含む）に委ね、コンストラクター単位の
          // `connectTimeoutMs` が、明示的な要求タイムアウトより接続フェーズを短く打ち切らないようにする。
          sdkHeadersToConnectTimeout.set(
            request.headers,
            DISABLED_REQUEST_TIMEOUT_MS,
          );
        } else if (signal) {
          const timeoutOverride = options.perRequestTimeouts?.get(signal);
          if (timeoutOverride !== undefined) {
            sdkHeadersToConnectTimeout.set(request.headers, timeoutOverride);
          }
        }
      }
      if (signal && request.signal) {
        const cb = options.nonStreamingHeaderCallbacks?.get(signal);
        if (cb) {
          sdkSignalToHeaderCallback.set(request.signal, cb);
        }
      }
      return request;
    };
  }
  apiClient.apiCall = async (url, init) => {
    const originalHeaders =
      init.headers instanceof Headers ? init.headers : undefined;
    const headers = new Headers(init.headers);
    let headersModified = false;
    if (options.apiKey && !client.vertexai && isThirdPartyGeminiBaseUrl(url)) {
      if (
        !headers.has('authorization') &&
        (!originalHeaders || !explicitNativeHeaderRequests.has(originalHeaders))
      ) {
        headers.set('Authorization', `Bearer ${options.apiKey}`);
        headersModified = true;
      }
    }
    const preparedInit: RequestInit = headersModified
      ? { ...init, headers }
      : init;
    const parentSignal = preparedInit.signal ?? undefined;
    const connectTimeoutMs =
      (originalHeaders
        ? sdkHeadersToConnectTimeout.get(originalHeaders)
        : undefined) ??
      (parentSignal
        ? options.perRequestTimeouts?.get(parentSignal)
        : undefined) ??
      options.connectTimeoutMs;
    const connectTimeoutActive =
      connectTimeoutMs !== undefined &&
      connectTimeoutMs > 0 &&
      connectTimeoutMs < DISABLED_REQUEST_TIMEOUT_MS;
    // Do not synthesize `X-Server-Timeout` from `connectTimeoutMs`: Gemini and
    // Vertex treat `X-Server-Timeout` as the total server-side RPC budget
    // (matching `@google/genai`'s `getHeadersInternal`, which only appends it
    // when an explicit overall `httpOptions.timeout` is configured). Sending
    // the connect-phase timeout here would prematurely truncate healthy
    // long-running SSE streams governed by `stream-guards`.
    // `connectTimeoutMs` から `X-Server-Timeout` を合成しないこと: Gemini と Vertex は `X-Server-Timeout` を
    // サーバー側 RPC の総予算として扱う（`@google/genai` の `getHeadersInternal` も、全体の
    // `httpOptions.timeout` が明示設定されたときだけ付与する）。ここで接続フェーズのタイムアウトを送ると、
    // `stream-guards` が管理する正常な長時間 SSE ストリームを途中で打ち切ってしまう。

    // Route every Gemini/Vertex HTTP request through the bundled undici fetch +
    // dispatcher (headersTimeout: 0, bodyTimeout: 0) so Node.js 22+'s built-in
    // 300s undici timeouts cannot prematurely abort requests. (@google/genai's
    // internal Symbol.for('undici.globalDispatcher.1') scan is a no-op on
    // Node.js 22+.) Bound connect + initial response headers here and clear the
    // timer as soon as headers arrive so healthy long-running streams are
    // governed by stream-guards instead of being aborted mid-stream.
    // Gemini/Vertex へのすべての HTTP 要求を、同梱の undici の fetch + dispatcher（headersTimeout: 0,
    // bodyTimeout: 0）経由にして、Node.js 22 以降の組み込み undici の 300 秒タイムアウトが要求を途中で
    // 中断できないようにする。（@google/genai 内部の Symbol.for('undici.globalDispatcher.1') の走査は
    // Node.js 22 以降では何もしない。）ここでは接続 + 最初の応答ヘッダーまでに上限を設け、ヘッダーが届いたら
    // すぐにタイマーを解除する。これにより正常な長時間ストリームは途中で中断されず、stream-guards の管理下に入る。
    // 【補足】retryContext.getStore() は AsyncLocalStorage による「非同期処理の文脈ごとの値」で、
    // 呼び出し元が singleAttempt（1 回きり・リダイレクト禁止）を指定したかを読む。
    await preloadRuntimeFetchModule();
    const runtimeOptions = buildRuntimeFetchOptions(
      'gemini',
      options.getProxy?.(),
    );
    const singleAttempt = Boolean(retryContext.getStore()?.singleAttempt);
    const fetchFn: typeof fetch = runtimeOptions.fetch ?? fetch;
    let lastAttemptStartMs = Date.now();
    let lastConnectController: AbortController | undefined;

    // 【補足】1 回分の fetch を実行する。接続タイムアウトが無効なら素直に fetch し、有効なら
    // fetch とタイマーの Promise.race で「先に終わった方」を採用する。タイムアウト時は接続を中断し、
    // 遅れて届いた応答の本文はキャンセルして資源を解放する。プロキシ URL を含み得るエラーは
    // redactProxyError() で認証情報を伏せてから投げ直す。
    const executeSingleAttempt = async (): Promise<Response> => {
      const requestInit: RequestInit & { dispatcher?: unknown } = {
        ...preparedInit,
        ...(singleAttempt ? { redirect: 'error' as const } : {}),
        ...(runtimeOptions.fetchOptions?.dispatcher
          ? { dispatcher: runtimeOptions.fetchOptions.dispatcher }
          : {}),
      };

      if (!connectTimeoutActive) {
        try {
          return await fetchFn(url, requestInit);
        } catch (error) {
          throw redactProxyError(error);
        }
      }

      lastAttemptStartMs = Date.now();
      const connectController = new AbortController();
      lastConnectController = connectController;
      // Combine via AbortSignal.any (Node >= 20.3; repo requires Node >= 22)
      // instead of registering a listener on `parentSignal`, avoiding listener
      // accumulation / MaxListenersExceededWarning across repeated retries and
      // turns while still propagating mid-stream user aborts.
      // `parentSignal` にリスナーを登録するのではなく AbortSignal.any（Node 20.3 以上。本リポジトリは Node 22 以上必須）
      // で結合する。これにより再試行やターンを重ねてもリスナーが蓄積せず（MaxListenersExceededWarning を回避）、
      // それでいてストリーム途中のユーザーによる中断は伝播する。
      requestInit.signal = parentSignal
        ? AbortSignal.any([parentSignal, connectController.signal])
        : connectController.signal;

      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      let fetchPromise: Promise<Response> | undefined;
      let timeoutPromise: Promise<never> | undefined;
      try {
        fetchPromise = fetchFn(url, requestInit);
        timeoutPromise = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            if (parentSignal?.aborted) {
              const abortErr = new Error('Aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            } else {
              timedOut = true;
              const err = new GeminiConnectTimeoutError(connectTimeoutMs);
              reject(err);
              connectController.abort(err);
            }
          }, connectTimeoutMs);
          timer.unref?.();
        });
        return await Promise.race([fetchPromise, timeoutPromise]);
      } catch (error) {
        void fetchPromise?.then(
          (lateResponse) => {
            void lateResponse.body?.cancel().catch(() => {});
          },
          () => {},
        );
        void timeoutPromise?.catch(() => {});
        if (timedOut && !parentSignal?.aborted) {
          throw new GeminiConnectTimeoutError(connectTimeoutMs);
        }
        throw redactProxyError(error);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    };

    const retryOptions = apiClient.clientOptions?.httpOptions?.retryOptions;
    let response: Response;
    // Matches `@google/genai`'s `ApiClient.apiCall`: SDK-level retries are
    // strictly opt-in via `httpOptions.retryOptions` (omitting it performs a
    // single fetch so outer `retryWithBackoff` owns retries without multiplying
    // attempts); passing `{}` defaults `attempts` to `DEFAULT_SDK_RETRY_ATTEMPTS`.
    // `@google/genai` の `ApiClient.apiCall` に合わせる: SDK レベルの再試行は `httpOptions.retryOptions` による
    // 完全なオプトイン（省略時は 1 回だけ fetch するので、外側の `retryWithBackoff` が再試行を担い、試行回数が
    // 掛け算的に増えない）。`{}` を渡すと `attempts` は `DEFAULT_SDK_RETRY_ATTEMPTS` になる。
    // 【補足】429/503 では Retry-After ヘッダーを「最低待ち時間」として尊重し、それ以外は無視する。
    if (!singleAttempt && retryOptions) {
      const maxAttempts = Math.max(
        1,
        retryOptions.attempts ?? DEFAULT_SDK_RETRY_ATTEMPTS,
      );
      let attempt = 1;
      while (true) {
        response = await executeSingleAttempt();
        if (
          response.ok ||
          !RETRYABLE_HTTP_STATUS_CODES.has(response.status) ||
          attempt >= maxAttempts
        ) {
          break;
        }
        const delayMs = getRetryDelayMs({
          attempt,
          initialDelayMs: DEFAULT_SDK_RETRY_BASE_DELAY_MS,
          maxDelayMs: DEFAULT_SDK_RETRY_MAX_DELAY_MS,
          error: response,
          retryAfterMode:
            response.status === 429 || response.status === 503
              ? 'minimum'
              : 'ignore',
          retryAfterMaxDelayMs: DEFAULT_SDK_RETRY_MAX_DELAY_MS,
          jitterRatio: DEFAULT_SDK_RETRY_JITTER_RATIO,
        });
        try {
          await response.body?.cancel();
        } catch {
          // Ignore body cancel errors before retry.
          // 再試行前の本文キャンセルで起きたエラーは無視する。
        }
        await sleepWithSignal(delayMs, parentSignal);
        attempt += 1;
      }
    } else {
      response = await executeSingleAttempt();
    }
    destinations.set(response, url);
    // 【補足】非ストリーミング要求ならヘッダー到着を通知し、接続タイムアウトの「残り時間」を本文読み込みの
    // 期限として引き継がせる（期限切れ時は abortConnect で接続を中断できる）。
    if (connectTimeoutActive && parentSignal) {
      const onHeaders =
        sdkSignalToHeaderCallback.get(parentSignal) ??
        options.nonStreamingHeaderCallbacks?.get(parentSignal);
      if (onHeaders) {
        const remainingMs = Math.max(
          0,
          connectTimeoutMs - (Date.now() - lastAttemptStartMs),
        );
        const controller = lastConnectController;
        onHeaders(remainingMs, (reason) => {
          if (controller && !controller.signal.aborted) {
            controller.abort(reason);
          }
        });
      }
    }
    return response;
  };
  // 【補足】Vertex AI ではなくサードパーティゲートウェイ宛てのストリームでは、末尾の `[DONE]` を取り除くラッパーを挟む。
  if (typeof apiClient.processStreamResponse === 'function') {
    const processStreamResponse =
      apiClient.processStreamResponse.bind(apiClient);
    apiClient.processStreamResponse = (response) => {
      const stream = processStreamResponse(response);
      const destination = destinations.get(response) ?? response.url;
      return !client.vertexai && isThirdPartyGeminiBaseUrl(destination)
        ? withoutDoneSentinel(stream, response)
        : stream;
    };
  }
  return true;
}

interface ObserveStreamOptions {
  idleMs: number;
  maxLifetimeMs: number;
  abortRequest: () => void;
  callerSignal?: AbortSignal;
}

// 【補足】SDK から得たストリーム応答をラップし、(1) アイドル/最大寿命のストリームガード（stream-guards.ts）を適用、
// (2) 各チャンクをテレメトリへ報告、(3) 完了・例外・途中終了（return/throw）のいずれでも abortRequest() を呼んで
// HTTP 接続を確実に後始末する。`started` は、まだ一度も next() されていない段階での return/throw を
// ガード層ではなく元のイテレーターへ直接伝えるためのフラグ。
function observeLlmStream(
  stream: AsyncIterable<GenerateContentResponse>,
  telemetryAttempt: GenAiAttemptHandle | undefined,
  options: ObserveStreamOptions,
): AsyncGenerator<GenerateContentResponse> {
  const sourceIterator = stream[Symbol.asyncIterator]();
  const singleUseSource: AsyncIterable<GenerateContentResponse> = {
    [Symbol.asyncIterator]: () => sourceIterator,
  };
  const guardedStream =
    options.idleMs > 0 || options.maxLifetimeMs > 0
      ? withStreamGuards(
          singleUseSource,
          options.idleMs,
          options.maxLifetimeMs,
          options.abortRequest,
          options.callerSignal,
        )
      : singleUseSource;
  const iterator = guardedStream[Symbol.asyncIterator]();
  let started = false;
  return {
    async next() {
      started = true;
      let result: IteratorResult<GenerateContentResponse>;
      try {
        result = await iterator.next();
      } catch (error) {
        options.abortRequest();
        throw error;
      }
      if (!result.done) {
        reportLlmChunk(telemetryAttempt, result.value);
      } else {
        options.abortRequest();
      }
      return result;
    },
    async return(value?: GenerateContentResponse) {
      options.abortRequest();
      if (!started) {
        if (sourceIterator.return) return sourceIterator.return(value);
        return { done: true, value };
      }
      if (iterator.return) return iterator.return(value);
      return { done: true, value };
    },
    async throw(error?: unknown) {
      options.abortRequest();
      if (!started) {
        if (sourceIterator.throw) return sourceIterator.throw(error);
        await sourceIterator.return?.();
        throw error;
      }
      if (iterator.throw) return iterator.throw(error);
      await iterator.return?.();
      throw error;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

// 【補足】要求 1 件分の中断スコープを作る。呼び出し元の AbortSignal を内部の AbortController に連動させつつ、
// 内部からも abort() で要求だけを中断できるようにする（呼び出し元のシグナル自体は中断しない）。
// dispose() は呼び出し元シグナルへのリスナーを外す後始末で、リスナーの蓄積を防ぐ。
function createRequestAbortScope(callerSignal?: AbortSignal): {
  signal: AbortSignal;
  abort: () => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  let onCallerAbort: (() => void) | undefined;
  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
  } else if (callerSignal) {
    onCallerAbort = () => controller.abort(callerSignal.reason);
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const dispose = () => {
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
      onCallerAbort = undefined;
    }
  };
  const abort = () => {
    dispose();
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  return { signal: controller.signal, abort, dispose };
}

/**
 * A wrapper for GoogleGenAI that implements the ContentGenerator interface.
 *
 * 日本語
 * ContentGenerator インターフェースを実装する、GoogleGenAI のラッパー。
 * 【補足】`implements ContentGenerator` は Java と同様のインターフェース実装宣言。ただし TypeScript は
 * 構造的型付け（structural typing）なので、宣言が無くても形が合えば代入できる点が Java と異なる。
 */
export class LlmContentGenerator implements ContentGenerator {
  private readonly googleGenAI: GoogleGenAI;
  private readonly hasIsolatedTransport: boolean;
  private readonly requestTimeoutMs?: number;
  private readonly embedTimeoutMs?: number;
  private readonly nonStreamingHeaderCallbacks = new WeakMap<
    AbortSignal,
    NonStreamingHeaderCallback
  >();
  private readonly perRequestTimeouts = new WeakMap<AbortSignal, number>();
  private readonly clientBaseUrl?: string;
  private readonly contentGeneratorConfig?: ContentGeneratorConfig;
  private readonly cliConfig?: Config;
  // Latch so the effort-clamp warning fires once per generator lifetime
  // instead of on every request that needs the downgrade.
  // 思考強度（effort）を引き下げた旨の警告を、引き下げが必要な要求ごとではなく、このジェネレーターの
  // 生存期間中に 1 回だけ出すためのラッチ（一度立てたら戻さないフラグ）。
  private effortClampWarned = false;

  constructor(
    options: {
      apiKey?: string;
      vertexai?: boolean;
      httpOptions?: HttpOptions;
    },
    contentGeneratorConfig?: ContentGeneratorConfig,
    cliConfig?: Config,
  ) {
    // Only placeholder-free entries may be baked into the client: a
    // placeholder value put here would be frozen at whatever the session
    // was when the client was built, and overriding it later would rely
    // on the SDK letting request-level headers win over client-level
    // ones. `buildHttpOptions` supplies the placeholder-bearing entries
    // per request instead, so the literal never reaches the client.
    // クライアントに焼き込んでよいのはプレースホルダーを含まないエントリーだけ: ここにプレースホルダー入りの値を
    // 置くと、クライアント生成時点のセッションの値で固定されてしまい、後から上書きするには SDK が要求単位の
    // ヘッダーをクライアント単位より優先してくれることに頼ることになる。プレースホルダー入りのエントリーは
    // 代わりに `buildHttpOptions` が要求ごとに供給するので、リテラルがクライアントに届くことはない。
    // 【補足】プレースホルダーの例: `${session_id}`（outbound-dynamic-headers.ts で展開される）。
    const allCustomHeaders = contentGeneratorConfig?.customHeaders;
    if (cliConfig) warnIfDynamicHeadersDisabled(allCustomHeaders, cliConfig);
    const staticEntries = Object.entries(allCustomHeaders ?? {}).filter(
      ([, value]) => typeof value !== 'string' || !hasDynamicPlaceholder(value),
    );
    const customHeaders =
      staticEntries.length > 0 ? Object.fromEntries(staticEntries) : undefined;
    const finalOptions = customHeaders
      ? (() => {
          const baseHttpOptions = options.httpOptions;
          const baseHeaders = baseHttpOptions?.headers ?? {};

          return {
            ...options,
            httpOptions: {
              ...(baseHttpOptions ?? {}),
              headers: {
                ...baseHeaders,
                ...customHeaders,
              },
            },
          };
        })()
      : options;

    const configuredBaseUrl = finalOptions.httpOptions?.baseUrl;
    this.googleGenAI = new GoogleGenAI(finalOptions);
    const rawResolvedBaseUrl = finalOptions.httpOptions?.baseUrl;
    // The SDK writes any ambient base URL override back into its options.
    // SDK は環境由来の base URL 上書き（環境変数など）を自分のオプションへ書き戻す。
    // 【補足】そのため、分離ルートで baseUrl を明示していないのに値が入っていれば、環境変数から暗黙に
    // 拾われたと判断してエラーにする（意図しないエンドポイントへ送信するのを防ぐ）。
    if (
      contentGeneratorConfig?.isolatedRoute &&
      !configuredBaseUrl &&
      rawResolvedBaseUrl
    ) {
      throw new Error('Configure baseUrl explicitly for this Google model.');
    }
    // Normalize any resolved baseUrl — including env-populated
    // GOOGLE_GEMINI_BASE_URL / GOOGLE_VERTEX_BASE_URL and direct constructor
    // callers — using the SDK's resolved vertexai mode so `@google/genai`
    // never doubles `/v1beta` (Developer API) or `/v1beta1` (Vertex AI).
    // 解決済みの baseUrl — 環境変数 GOOGLE_GEMINI_BASE_URL / GOOGLE_VERTEX_BASE_URL 由来のものや、
    // コンストラクターを直接呼ぶ呼び出し元のものも含む — を、SDK が解決した vertexai モードで正規化する。
    // これで `@google/genai` が `/v1beta`（Developer API）や `/v1beta1`（Vertex AI）を二重にすることはない。
    const isVertex = Boolean(this.googleGenAI.vertexai);
    const normalizedClientBaseUrl = rawResolvedBaseUrl
      ? normalizeGeminiBaseUrl(rawResolvedBaseUrl, isVertex)
      : undefined;
    this.clientBaseUrl = normalizedClientBaseUrl;
    if (finalOptions.httpOptions && normalizedClientBaseUrl !== undefined) {
      finalOptions.httpOptions.baseUrl = normalizedClientBaseUrl;
    }
    const { apiClient } = this.googleGenAI as unknown as {
      apiClient?: GeminiApiClient;
    };
    const sdkHttpOptions = apiClient?.clientOptions?.httpOptions;
    if (sdkHttpOptions?.baseUrl) {
      sdkHttpOptions.baseUrl = normalizeGeminiBaseUrl(
        sdkHttpOptions.baseUrl,
        isVertex,
      );
    }
    const rawTimeout = contentGeneratorConfig?.timeout;
    let normalizedTimeout: number | undefined;
    if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)) {
      normalizedTimeout = Math.min(rawTimeout, DISABLED_REQUEST_TIMEOUT_MS);
    }
    // Do not synthesize OpenAI's 120s DEFAULT_TIMEOUT when neither
    // `httpOptions.timeout` nor `contentGeneratorConfig.timeout` was set:
    // long Gemini/Vertex reasoning and multimodal turns can exceed 300s before
    // initial headers arrive (the Node 22 undici default this dispatcher lifts).
    // Use a large finite default (600s) so healthy long turns are not aborted
    // prematurely while hung pre-header streams and stalled unary bodies still
    // fail closed. Explicit `timeout` values (including `0` to disable) flow
    // through `resolveRequestTimeout`. `embedContent` retains a 300s default
    // bound when no timeout is configured (disabled if `timeout: 0` is set).
    // `httpOptions.timeout` も `contentGeneratorConfig.timeout` も設定されていないときに、OpenAI の 120 秒の
    // DEFAULT_TIMEOUT を合成しないこと: Gemini/Vertex の長い推論やマルチモーダルのターンは、最初のヘッダーが
    // 届くまでに 300 秒（この dispatcher が解除している Node 22 の undici 既定値）を超え得る。大きめの有限の
    // 既定値（600 秒）を使い、正常な長いターンを早期に中断せず、それでいてヘッダー前に固まったストリームや
    // 止まった単発（unary）応答の本文は確実に失敗させる（fail closed）。明示的な `timeout` 値（無効化の `0` を含む）は
    // `resolveRequestTimeout` を通る。`embedContent` はタイムアウト未設定時に 300 秒の上限を維持する
    // （`timeout: 0` が設定されていれば無効）。
    let connectTimeoutMs: number | undefined;
    if (finalOptions.httpOptions?.timeout === undefined) {
      if (normalizedTimeout !== undefined) {
        connectTimeoutMs = resolveRequestTimeout(normalizedTimeout);
      } else {
        connectTimeoutMs = DEFAULT_GEMINI_TIMEOUT_MS;
      }
    }
    this.requestTimeoutMs = connectTimeoutMs;
    this.embedTimeoutMs =
      finalOptions.httpOptions?.timeout === undefined &&
      normalizedTimeout === undefined
        ? DEFAULT_EMBED_TIMEOUT_MS
        : connectTimeoutMs;
    this.hasIsolatedTransport = installIsolatedTransport(this.googleGenAI, {
      apiKey: finalOptions.apiKey,
      getProxy: () => cliConfig?.getProxy?.() ?? contentGeneratorConfig?.proxy,
      connectTimeoutMs,
      nonStreamingHeaderCallbacks: this.nonStreamingHeaderCallbacks,
      perRequestTimeouts: this.perRequestTimeouts,
    });
    this.contentGeneratorConfig = contentGeneratorConfig;
    this.cliConfig = cliConfig;
  }

  // 【補足】SDK の models API へのアクセサー（getter）。singleAttempt（分離された 1 回きりの要求）が求められているのに
  // トランスポートの差し替えに失敗している場合は、安全を保証できないので例外にする。
  // `GoogleGenAI['models']` はインデックスアクセス型で「GoogleGenAI の models プロパティの型」を表す。
  private get models(): GoogleGenAI['models'] {
    if (retryContext.getStore()?.singleAttempt && !this.hasIsolatedTransport) {
      throw new Error(
        'Google GenAI transport does not support isolated requests.',
      );
    }
    return this.googleGenAI.models;
  }

  private buildHttpOptions(httpOptions?: HttpOptions): HttpOptions | undefined {
    if (!this.cliConfig) return httpOptions;

    // The placeholder-bearing entries were deliberately kept out of the
    // client options (see the constructor), so this is the only place
    // they are supplied — resolved fresh for each request.
    // プレースホルダー入りのエントリーは意図的にクライアントのオプションから外してある（コンストラクター参照）ので、
    // それらを供給するのはここだけ — 要求ごとに新しく解決する。
    // 【補足】加えてセッション ID ヘッダー（outbound-session-id.ts）も宛先に応じて付ける。優先順位は
    // 要求の httpOptions.headers < 動的ヘッダー < セッションヘッダー（後のスプレッドが勝つ）。
    const dynamicHeaders = expandDynamicHeaders(
      this.contentGeneratorConfig?.customHeaders,
      this.cliConfig,
    );
    const destination = httpOptions?.baseUrl ?? this.clientBaseUrl;
    const sessionHeaders = destination
      ? buildSessionIdHeaders(this.cliConfig, destination)
      : {};
    if (
      Object.keys(sessionHeaders).length === 0 &&
      Object.keys(dynamicHeaders).length === 0
    ) {
      return httpOptions;
    }
    return {
      ...httpOptions,
      headers: {
        ...httpOptions?.headers,
        ...dynamicHeaders,
        ...sessionHeaders,
      },
    };
  }

  private buildGenerateContentConfig(
    request: GenerateContentParameters,
  ): GenerateContentConfig {
    const configSamplingParams = this.contentGeneratorConfig?.samplingParams;
    const requestConfig = request.config || {};
    const httpOptions = this.buildHttpOptions(requestConfig.httpOptions);

    // Helper function to get parameter value with priority: config > request > default
    // パラメーター値を「設定 > 要求 > 既定値」の優先順位で取得するヘルパー関数。
    // 【補足】`<T>(...) =>` はジェネリックなアロー関数。サンプリング設定（temperature 等）はユーザー設定が
    // 要求側の値より優先される。maxOutputTokens だけは両方あれば小さい方を採る。
    const getParameterValue = <T>(
      configValue: T | undefined,
      requestKey: keyof GenerateContentConfig,
      defaultValue?: T,
    ): T | undefined => {
      const requestValue = requestConfig[requestKey] as T | undefined;

      if (configValue !== undefined) return configValue;
      if (requestValue !== undefined) return requestValue;
      return defaultValue;
    };

    return {
      ...requestConfig,
      ...(httpOptions ? { httpOptions } : {}),
      temperature: getParameterValue<number>(
        configSamplingParams?.temperature,
        'temperature',
        1,
      ),
      topP: getParameterValue<number>(
        configSamplingParams?.top_p,
        'topP',
        0.95,
      ),
      topK: getParameterValue<number>(configSamplingParams?.top_k, 'topK', 64),
      maxOutputTokens:
        configSamplingParams?.max_tokens !== undefined &&
        requestConfig.maxOutputTokens !== undefined
          ? Math.min(
              configSamplingParams.max_tokens,
              requestConfig.maxOutputTokens,
            )
          : (configSamplingParams?.max_tokens ?? requestConfig.maxOutputTokens),
      presencePenalty: getParameterValue<number>(
        configSamplingParams?.presence_penalty,
        'presencePenalty',
      ),
      frequencyPenalty: getParameterValue<number>(
        configSamplingParams?.frequency_penalty,
        'frequencyPenalty',
      ),
      seed: getParameterValue<number>(
        typeof configSamplingParams?.['seed'] === 'number'
          ? configSamplingParams['seed']
          : undefined,
        'seed',
      ),
      thinkingConfig: getParameterValue(
        this.buildThinkingConfig(request.model, requestConfig.thinkingConfig),
        'thinkingConfig',
        {
          includeThoughts: true,
          thinkingLevel: 'THINKING_LEVEL_UNSPECIFIED' as ThinkingLevel,
        },
      ),
    };
  }

  // 【補足】汎用の推論設定（reasoning: false / { effort }）を Gemini の thinkingConfig に変換する。
  //   - 要求側が明示的に思考を無効化（includeThoughts: false）しており、モデルの推論能力が解決済み
  //     （または singleAttempt）なら、その要求値をそのまま尊重する。
  //   - reasoning === false → 思考を出力しない。
  //   - effort あり → thinkingLevel（LOW/MEDIUM/HIGH/XHIGH）に写像。Gemini に無い段階は上限へ丸める。
  //   - 推論設定が無ければ undefined（呼び出し元の既定値が使われる）。
  // resolveReasoningForModel / getEffectiveReasoning は reasoning-overrides.ts で定義。
  private buildThinkingConfig(
    model?: string,
    requestThinking?: GenerateContentConfig['thinkingConfig'],
  ): GenerateContentConfig['thinkingConfig'] {
    const generation = this.contentGeneratorConfig;
    const resolved =
      generation && this.cliConfig
        ? resolveReasoningForModel(this.cliConfig, generation, model)
        : undefined;
    if (
      requestThinking?.includeThoughts === false &&
      (resolved || retryContext.getStore()?.singleAttempt)
    ) {
      return requestThinking;
    }
    const reasoning = generation
      ? getEffectiveReasoning(generation, resolved)
      : undefined;

    if (reasoning === false) {
      return { includeThoughts: false };
    }

    if (reasoning) {
      // Gemini's thinkingLevel ladder is MINIMAL / LOW / MEDIUM / HIGH, plus
      // XHIGH for models that support it (Gemini 4 Neon / Hydrogen, or routes
      // explicitly declaring xhigh). Unsupported stronger tiers clamp to the
      // model's ceiling; an unset effort stays UNSPECIFIED so the model picks
      // its own default.
      // Gemini の thinkingLevel の段階は MINIMAL / LOW / MEDIUM / HIGH で、対応モデル（Gemini 4 Neon / Hydrogen、
      // または xhigh を明示宣言したルート）ではさらに XHIGH がある。対応していない強い段階はモデルの上限に
      // 丸め、effort 未設定なら UNSPECIFIED のままにしてモデル自身に既定値を選ばせる。
      const allowsXhigh = resolved
        ? !resolved.toggleOnly && resolved.efforts.includes('xhigh')
        : supportsGeminiXhigh(model || generation?.model);
      let thinkingLevel: ThinkingLevel;
      switch (reasoning.effort) {
        case 'low':
          thinkingLevel = 'LOW' as ThinkingLevel;
          break;
        case 'medium':
          thinkingLevel = 'MEDIUM' as ThinkingLevel;
          break;
        case 'high':
          thinkingLevel = 'HIGH' as ThinkingLevel;
          break;
        case 'xhigh':
          if (allowsXhigh) {
            thinkingLevel = 'XHIGH' as ThinkingLevel;
          } else {
            if (!this.effortClampWarned) {
              debugLogger.warn(
                `reasoning.effort='xhigh' is not supported by Gemini; clamping to 'HIGH'.`,
              );
              this.effortClampWarned = true;
            }
            thinkingLevel = 'HIGH' as ThinkingLevel;
          }
          break;
        case 'max': {
          const fallback = allowsXhigh ? 'XHIGH' : 'HIGH';
          if (!this.effortClampWarned) {
            debugLogger.warn(
              `reasoning.effort='max' is not supported by Gemini; clamping to '${fallback}'.`,
            );
            this.effortClampWarned = true;
          }
          thinkingLevel = fallback as ThinkingLevel;
          break;
        }
        case undefined:
          // No effort set — let the model pick its own default.
          // effort 未設定 — モデル自身に既定値を選ばせる。
          thinkingLevel = 'THINKING_LEVEL_UNSPECIFIED' as ThinkingLevel;
          break;
        default: {
          // Exhaustiveness guard: every ReasoningEffort tier (and undefined) is
          // handled above, so this is unreachable. Adding a new tier without a
          // matching case makes this a TypeScript compile error rather than a
          // silent fall-through to UNSPECIFIED. (A `default` is required here by
          // the eslint default-case rule.)
          // 網羅性チェック: ReasoningEffort のすべての段階（と undefined）は上で処理済みなので、ここには到達しない。
          // 対応する case を追加せずに新しい段階を足すと、黙って UNSPECIFIED に落ちるのではなく TypeScript の
          // コンパイルエラーになる。（eslint の default-case ルールによりここに `default` が必要。）
          // 【補足】`never` 型はどんな値も代入できない型。全ケースを処理済みなら reasoning.effort の型は never に
          // 絞り込まれて代入が通るが、漏れがあるとコンパイルエラーになる、という TypeScript の定番テクニック。
          const _exhaustive: never = reasoning.effort;
          void _exhaustive;
          thinkingLevel = 'THINKING_LEVEL_UNSPECIFIED' as ThinkingLevel;
          break;
        }
      }

      return {
        includeThoughts: true,
        thinkingLevel,
      };
    }

    return undefined;
  }

  // 【補足】非ストリーミング（unary）要求を、全体の期限付きで実行する共通処理。
  // 手順:
  //   1. 呼び出し元シグナルか期限があれば、要求用の中断スコープを作る。
  //   2. overrideConnectTimeout なら、このスコープの接続タイムアウトを totalTimeoutMs で上書き登録する。
  //   3. 期限が有効なら、ヘッダー到着時に呼ばれるコールバックを登録する。そこで「残り時間」のタイマーを張り、
  //      本文読み込みが間に合わなければ GeminiRequestTimeoutError で接続・スコープを中断する。
  //   4. execute() の結果と期限切れ Promise を Promise.race で競わせる。
  //   5. finally でタイマー解除とリスナー解除（dispose）を必ず行う。
  // `ReturnType<typeof f>` は「関数 f の戻り値の型」を取り出すユーティリティ型。
  // `let x!: T` の `!` は「使用前に必ず代入される」とコンパイラに伝える明確な代入アサーション。
  private async runWithUnaryDeadline<T>(
    totalTimeoutMs: number | undefined,
    callerSignal: AbortSignal | undefined,
    overrideConnectTimeout: boolean,
    execute: (abortSignal: AbortSignal | undefined) => Promise<T>,
  ): Promise<T> {
    const totalTimeoutActive =
      this.hasIsolatedTransport &&
      totalTimeoutMs !== undefined &&
      totalTimeoutMs > 0 &&
      totalTimeoutMs < DISABLED_REQUEST_TIMEOUT_MS;

    let abortScope: ReturnType<typeof createRequestAbortScope> | undefined;
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      abortScope =
        callerSignal || totalTimeoutActive
          ? createRequestAbortScope(callerSignal)
          : undefined;
      if (
        abortScope &&
        overrideConnectTimeout &&
        totalTimeoutMs !== undefined
      ) {
        this.perRequestTimeouts.set(abortScope.signal, totalTimeoutMs);
      }

      if (totalTimeoutActive && abortScope) {
        let rejectBodyTimeout!: (error: Error) => void;
        const bodyTimeoutPromise = new Promise<never>((_resolve, reject) => {
          rejectBodyTimeout = reject;
        });
        void bodyTimeoutPromise.catch(() => {});

        const activeScope = abortScope;
        this.nonStreamingHeaderCallbacks.set(
          activeScope.signal,
          (remainingMs, abortConnect) => {
            if (bodyTimer !== undefined) {
              clearTimeout(bodyTimer);
            }
            bodyTimer = setTimeout(() => {
              if (callerSignal?.aborted) {
                const abortErr = new Error('Aborted');
                abortErr.name = 'AbortError';
                rejectBodyTimeout(abortErr);
              } else {
                const timeoutErr = new GeminiRequestTimeoutError(
                  totalTimeoutMs,
                );
                abortConnect(timeoutErr);
                activeScope.abort();
                rejectBodyTimeout(timeoutErr);
              }
            }, remainingMs);
            bodyTimer.unref?.();
          },
        );

        const requestPromise = execute(activeScope.signal);
        void requestPromise.catch(() => {});
        return await Promise.race([requestPromise, bodyTimeoutPromise]);
      }

      return await execute(abortScope?.signal);
    } finally {
      if (bodyTimer !== undefined) {
        clearTimeout(bodyTimer);
      }
      abortScope?.dispose();
    }
  }

  // 【補足】非ストリーミングでコンテンツを生成する（ContentGenerator インターフェースの実装）。
  // 要求に httpOptions.timeout が明示されていればそちら（SDK 側）に任せ、無ければ requestTimeoutMs を全体期限とする。
  // 設定の組み立て → 非対応フィールドの除去 → テレメトリ報告 → SDK 呼び出し、の順。
  // `_userPromptId` の先頭アンダースコアは「インターフェース上必要だがここでは使わない引数」の慣習。
  async generateContent(
    request: GenerateContentParameters,
    _userPromptId: string,
  ): Promise<GenerateContentResponse> {
    const effectiveModel = request.model || this.contentGeneratorConfig?.model;
    const callerSignal = request.config?.abortSignal;
    const totalTimeoutMs =
      request.config?.httpOptions?.timeout === undefined
        ? this.requestTimeoutMs
        : undefined;

    return this.runWithUnaryDeadline(
      totalTimeoutMs,
      callerSignal,
      false,
      async (abortSignal) => {
        const builtConfig = this.buildGenerateContentConfig(request);
        const finalRequest = {
          ...request,
          contents: this.stripUnsupportedFields(
            request.contents,
            effectiveModel,
          ),
          config: abortSignal ? { ...builtConfig, abortSignal } : builtConfig,
        };
        const telemetryAttempt = reportLlmRequest(finalRequest);
        const response = await this.models.generateContent(finalRequest);
        reportLlmResponse(telemetryAttempt, response);
        return response;
      },
    );
  }

  // 【補足】ストリーミングでコンテンツを生成する。core/llm-chat.ts の送信処理から主に呼ばれる。
  // 戻り値は「非同期ジェネレーターを返す Promise」: 接続確立までを await し、その後のチャンクは
  // 呼び出し側が `for await` で 1 つずつ受け取る。ストリーム確立前に失敗したら中断スコープを abort して後始末し、
  // 確立後の後始末は observeLlmStream() に委ねる。markRequestDispatched() は「要求を送出した」ことを
  // ロギング層（loggingContentGenerator/request-dispatch.ts）に記録する。
  async generateContentStream(
    request: GenerateContentParameters,
    _userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const effectiveModel = request.model || this.contentGeneratorConfig?.model;
    const streamConfig = this.contentGeneratorConfig ?? {
      model: request.model,
    };
    const idleMs = resolveStreamIdleTimeoutMs(streamConfig);
    const maxLifetimeMs = resolveStreamMaxLifetimeMs(streamConfig);
    const callerSignal = request.config?.abortSignal;
    let abortScope: ReturnType<typeof createRequestAbortScope> | undefined;
    let telemetryAttempt: GenAiAttemptHandle | undefined;
    let stream: AsyncIterable<GenerateContentResponse>;
    try {
      abortScope = createRequestAbortScope(callerSignal);
      const config = {
        ...this.buildGenerateContentConfig(request),
        abortSignal: abortScope.signal,
      };
      const finalRequest = {
        ...request,
        contents: this.stripUnsupportedFields(request.contents, effectiveModel),
        config,
      };
      telemetryAttempt = reportLlmRequest(finalRequest);
      markRequestDispatched();
      stream = await this.models.generateContentStream(finalRequest);
    } catch (error) {
      abortScope?.abort();
      throw error;
    }
    return observeLlmStream(stream, telemetryAttempt, {
      idleMs,
      maxLifetimeMs,
      abortRequest: abortScope.abort,
      callerSignal,
    });
  }

  /**
   * Strip fields not supported by Gemini API (e.g., displayName in inlineData/fileData),
   * normalize media MIME types, enforce configured InputModalities (presence-as-true),
   * drop strictly unsigned empty-text parts, split trailing historical image
   * reattachment bundles off functionResponse turns, and promote tool-returned
   * audio/video to a follow-up user turn for Gemini 2.5 and earlier models.
   *
   * 日本語
   * Gemini API が対応していないフィールド（例: inlineData/fileData の displayName）を取り除き、メディアの
   * MIME タイプを正規化し、設定された InputModalities を適用し（キーが存在すれば true とみなす）、署名の無い
   * 空テキストパーツを厳密に除去し、functionResponse ターンの末尾に付いた過去画像の再添付まとまりを分離し、
   * Gemini 2.5 以前のモデルではツールが返した音声/動画を後続の user ターンへ昇格させる。
   * 【補足】contents は「文字列 / 単一 Content / 配列」のいずれもあり得るので、形に応じて分岐する。
   * flatMap は 1 要素が 0〜複数要素に展開され得る（ターン分割のため）ので使っている。
   */
  private stripUnsupportedFields(
    contents: GenerateContentParameters['contents'],
    model?: string,
  ): GenerateContentParameters['contents'] {
    if (!contents) return contents;

    if (typeof contents === 'string') return contents;

    const allowNestedAudioVideo =
      supportsGeminiFunctionResponseAudioVideo(model);

    if (Array.isArray(contents)) {
      return contents.flatMap((content) =>
        this.stripContentFieldsList(content, allowNestedAudioVideo),
      ) as GenerateContentParameters['contents'];
    }

    const normalized = this.stripContentFieldsList(
      contents,
      allowNestedAudioVideo,
    );
    return (
      normalized.length === 1 ? normalized[0] : normalized
    ) as GenerateContentParameters['contents'];
  }

  // 【補足】1 つの Content（または Part / 文字列）を正規化し、必要なら 2 つのターンに分割して配列で返す。
  // 分割条件: 再添付境界パーツより前に functionResponse があり、境界以降には functionResponse が無い場合。
  // そのとき「ツール結果のターン」と「再添付画像（＋昇格したメディア）の user ターン」に分ける
  // （Gemini は functionResponse と通常パーツの混在に厳しいため、と【推測】）。
  private stripContentFieldsList(
    content: Content | Part | string,
    allowNestedAudioVideo: boolean,
  ): Array<Content | Part | string> {
    if (typeof content === 'string') {
      return [content];
    }

    // Handle Part directly (for arrays of parts)
    // Part が直接渡された場合の処理（パーツの配列の場合）
    if (!('role' in content) && !('parts' in content)) {
      return [this.stripPartFields(content as Part, allowNestedAudioVideo)];
    }

    // Handle Content object
    // Content オブジェクトの処理
    const contentObj = content as Content;
    if (!contentObj.parts) return [contentObj];

    const rawParts = contentObj.parts;
    const reattachIndex = rawParts.findIndex(
      (part, idx) => idx > 0 && isReattachBoundaryPart(part),
    );
    const shouldSplitReattach =
      reattachIndex > 0 &&
      rawParts
        .slice(0, reattachIndex)
        .some(
          (part) =>
            typeof part === 'object' &&
            part !== null &&
            Boolean(part.functionResponse),
        ) &&
      !rawParts
        .slice(reattachIndex)
        .some(
          (part) =>
            typeof part === 'object' &&
            part !== null &&
            Boolean(part.functionResponse),
        );

    const promotedMediaParts: Part[] = [];

    if (shouldSplitReattach) {
      const headParts = this.sanitizeTurnParts(
        rawParts.slice(0, reattachIndex),
        allowNestedAudioVideo,
        promotedMediaParts,
      );
      const tailParts = this.sanitizeTurnParts(
        rawParts.slice(reattachIndex),
        allowNestedAudioVideo,
      );
      return [
        {
          ...contentObj,
          parts: headParts,
        },
        {
          role: 'user',
          parts:
            promotedMediaParts.length > 0
              ? [...promotedMediaParts, ...tailParts]
              : tailParts,
        },
      ];
    }

    const sanitizedParts = this.sanitizeTurnParts(
      rawParts,
      allowNestedAudioVideo,
      promotedMediaParts,
    );
    // 【補足】音声/動画がツール結果から昇格された場合は、直後に「ツール出力からの添付メディア」という
    // user ターンを追加してそこへ移す（Gemini 2.5 以前向け）。
    if (promotedMediaParts.length > 0) {
      return [
        {
          ...contentObj,
          parts: sanitizedParts,
        },
        {
          role: 'user',
          parts: [
            { text: 'Attached media from tool output:' },
            ...promotedMediaParts,
          ],
        },
      ];
    }

    return [
      {
        ...contentObj,
        parts: sanitizedParts,
      },
    ];
  }

  // 【補足】ターン内の各パーツを正規化し、署名の無い空テキストパーツを除く。ただし全部が除かれて空になるなら
  // 除去前の配列を返す（parts が空のターンは API エラーになるため、と【推測】）。
  private sanitizeTurnParts(
    parts: Part[],
    allowNestedAudioVideo: boolean,
    promotedMediaParts?: Part[],
  ): Part[] {
    const stripped = parts.map((part) =>
      this.stripPartFields(part, allowNestedAudioVideo, promotedMediaParts),
    );
    const filtered = stripped.filter((part) => !isUnsignedEmptyTextPart(part));
    return filtered.length > 0 ? filtered : stripped;
  }

  // 【補足】モデル設定の modalities で、その MIME タイプのモダリティが無効化されているか。
  // modalities 自体が未設定なら制限なし（false）。分類できない MIME タイプも制限しない。
  private isMediaModalityDisabled(mimeType: string | undefined): boolean {
    const modalities = this.contentGeneratorConfig?.modalities;
    if (!modalities) {
      return false;
    }
    const modality = getMediaModality(mimeType);
    if (!modality) {
      return false;
    }
    return !modalities[modality];
  }

  // 【補足】メディアを除去・移動した代わりにモデルへ残す説明文（モデル向けなので英語）を作る 2 つのヘルパー。
  private formatDisabledMediaNote(
    mimeType: string | undefined,
    displayName?: string,
  ): string {
    const normalized = normalizeMediaMimeType(mimeType) ?? '';
    const displayNameText = displayName ? ` (${displayName})` : '';
    return `Unsupported media type for Gemini: ${normalized}${displayNameText}.`;
  }

  private formatPromotedMediaNote(
    mimeType: string | undefined,
    displayName?: string,
  ): string {
    const normalized = normalizeMediaMimeType(mimeType) ?? '';
    const displayNameText = displayName ? ` (${displayName})` : '';
    return `Attached ${normalized}${displayNameText} in following user message.`;
  }

  // 【補足】パーツ直下の inlineData / fileData から displayName を取り除き、MIME タイプを正規化する。
  // モダリティが無効なら説明文を disabledNotes に積んで undefined（＝メディアを削除）を返す。
  // `Omit<T, 'displayName'>` は「T から displayName プロパティを除いた型」を作るユーティリティ型。
  private sanitizeTopLevelMedia<
    T extends { displayName?: string; mimeType?: string },
  >(media: T, disabledNotes: string[]): Omit<T, 'displayName'> | undefined {
    const { displayName, ...rest } = media;
    if (this.isMediaModalityDisabled(rest.mimeType)) {
      disabledNotes.push(
        this.formatDisabledMediaNote(rest.mimeType, displayName),
      );
      return undefined;
    }
    const normalizedMime = normalizeMediaMimeType(rest.mimeType);
    return {
      ...rest,
      ...(normalizedMime !== undefined ? { mimeType: normalizedMime } : {}),
    };
  }

  // 【補足】functionResponse.parts 内の入れ子メディア 1 件の行き先を決める:
  //   - モダリティ無効 → 説明文だけ残してメディアは捨てる。
  //   - 音声/動画で、モデルが入れ子を受け付けない → 昇格先があれば promotedMediaParts へ移して説明文を残す。
  //     昇格先が無ければ説明文だけ残す。
  //   - それ以外 → retainedParts に残す（buildCleanPart で余計なフィールドを除いたパーツを作る）。
  // 結果は引数の配列に push する「出力引数」スタイル（戻り値は void）。
  private processNestedFunctionResponseMedia(
    rawMimeType: string | undefined,
    displayName: string | undefined,
    buildCleanPart: (mimeType: string | undefined) => FunctionResponsePart,
    allowNestedAudioVideo: boolean,
    retainedParts: FunctionResponsePart[],
    extractedTexts: string[],
    promotedMediaParts?: Part[],
  ): void {
    if (this.isMediaModalityDisabled(rawMimeType)) {
      extractedTexts.push(
        this.formatDisabledMediaNote(rawMimeType, displayName),
      );
      return;
    }
    const modality = getMediaModality(rawMimeType);
    const isAudioOrVideo = modality === 'audio' || modality === 'video';
    const cleanPart = buildCleanPart(normalizeMediaMimeType(rawMimeType));
    if (isAudioOrVideo && !allowNestedAudioVideo) {
      if (promotedMediaParts) {
        promotedMediaParts.push(cleanPart);
        extractedTexts.push(
          this.formatPromotedMediaNote(rawMimeType, displayName),
        );
      } else {
        extractedTexts.push(
          this.formatDisabledMediaNote(rawMimeType, displayName),
        );
      }
      return;
    }
    retainedParts.push(cleanPart);
  }

  // 【補足】パーツ 1 つを Gemini に送れる形へ整える中心処理。入力パーツはコピーしてから変更する
  // （呼び出し元の履歴オブジェクトを書き換えないため）。処理順:
  //   1. partMetadata を削除  2. inlineData/fileData を整理（無効モダリティは説明文に置換）
  //   3. Responses API 由来の思考署名を削除  4. functionResponse.parts の入れ子メディアとテキストを振り分け。
  private stripPartFields(
    part: Part,
    allowNestedAudioVideo: boolean,
    promotedMediaParts?: Part[],
  ): Part {
    if (typeof part === 'string') {
      return part;
    }

    const result = { ...part };

    // `partMetadata` is client-side bookkeeping only (the reattach boundary
    // from issue #11627), never part of the wire payload. The Gemini Developer
    // API route (`partToMldev`) copies it through, but the Vertex AI route
    // (`partToVertex`) rejects it unconditionally when building the request,
    // so drop it before the SDK sees it.
    // `partMetadata` はクライアント側の管理情報（issue #11627 の再添付境界）にすぎず、送信ペイロードの一部ではない。
    // Gemini Developer API の経路（`partToMldev`）はそれをそのまま通すが、Vertex AI の経路（`partToVertex`）は
    // 要求の組み立て時に無条件で拒否するので、SDK に渡る前に削除する。
    delete result.partMetadata;

    const disabledNotes: string[] = [];

    if (result.inlineData) {
      const sanitized = this.sanitizeTopLevelMedia(
        result.inlineData as {
          displayName?: string;
          mimeType?: string;
          [key: string]: unknown;
        },
        disabledNotes,
      );
      if (sanitized) {
        result.inlineData = sanitized as Part['inlineData'];
      } else {
        delete result.inlineData;
      }
    }

    if (result.fileData) {
      const sanitized = this.sanitizeTopLevelMedia(
        result.fileData as {
          displayName?: string;
          mimeType?: string;
          [key: string]: unknown;
        },
        disabledNotes,
      );
      if (sanitized) {
        result.fileData = sanitized as Part['fileData'];
      } else {
        delete result.fileData;
      }
    }

    if (disabledNotes.length > 0) {
      const joinedNotes = disabledNotes.join('\n');
      result.text = result.text
        ? `${result.text}\n${joinedNotes}`
        : joinedNotes;
    }

    // `thoughtSignature` carries no origin marker, so a Responses-API
    // reasoning replay payload (`{"id":…,"encrypted_content":…}`) reaches the
    // Gemini wire unchanged after a provider switch. It is not a Gemini-native
    // signature, so drop it — wire-only, since `result` is a copy and the
    // caller's history keeps the payload for a later switch back. `thought`
    // and `text` are untouched, so the visible reasoning summary survives.
    // https://github.com/QwenLM/qwen-code/issues/9453
    // `thoughtSignature` は由来を示す印を持たないので、プロバイダーを切り替えた後、Responses API の推論再生用
    // ペイロード（`{"id":…,"encrypted_content":…}`）がそのまま Gemini への送信に届いてしまう。これは Gemini 固有の
    // 署名ではないので削除する — 送信時のみの削除で、`result` はコピーなので、呼び出し元の履歴は後で元の
    // プロバイダーに戻すときのためにペイロードを保持する。`thought` と `text` には触れないので、見える推論の要約は残る。
    if (isResponsesReasoningSignature(result.thoughtSignature)) {
      delete result.thoughtSignature;
    }

    // Gemini's FunctionResponsePart schema permits `inlineData` and `fileData`
    // (oneof data, without displayName or unknown fields) — never `text`.
    // Retain native image/pdf payloads in `functionResponse.parts` on all
    // models; retain audio/video natively on Gemini 3+ models, and promote
    // audio/video to a follow-up `user` turn on Gemini 2.5 and earlier models
    // (which reject nested audio/video inside FunctionResponsePart with 400).
    // Disabled modalities and text entries move into `functionResponse.response`.
    // Gemini の FunctionResponsePart スキーマは `inlineData` と `fileData`（displayName や未知フィールドを持たない
    // oneof のデータ）を許可するが、`text` は決して許可しない。画像/PDF のネイティブペイロードは全モデルで
    // `functionResponse.parts` に残す。音声/動画は Gemini 3 以降ではネイティブに残し、Gemini 2.5 以前
    // （FunctionResponsePart 内の入れ子の音声/動画を 400 で拒否する）では後続の `user` ターンへ昇格させる。
    // 無効化されたモダリティとテキスト項目は `functionResponse.response` へ移す。
    if (result.functionResponse?.parts) {
      const retainedParts: FunctionResponsePart[] = [];
      const extractedTexts: string[] = [];

      for (const nestedPart of result.functionResponse.parts as ReadonlyArray<
        Part | string
      >) {
        if (typeof nestedPart === 'string') {
          if (nestedPart.length > 0) extractedTexts.push(nestedPart);
          continue;
        }
        if (typeof nestedPart.text === 'string' && nestedPart.text.length > 0) {
          extractedTexts.push(nestedPart.text);
        }
        if (nestedPart.inlineData) {
          const { mimeType: rawMimeType, data } = nestedPart.inlineData;
          const displayName = (
            nestedPart.inlineData as { displayName?: string }
          ).displayName;
          this.processNestedFunctionResponseMedia(
            rawMimeType,
            displayName,
            (mimeType) => ({
              inlineData: {
                ...(mimeType !== undefined ? { mimeType } : {}),
                ...(data !== undefined ? { data } : {}),
              },
            }),
            allowNestedAudioVideo,
            retainedParts,
            extractedTexts,
            promotedMediaParts,
          );
        }
        if (nestedPart.fileData) {
          const { fileUri, mimeType: rawMimeType } = nestedPart.fileData;
          const displayName = (nestedPart.fileData as { displayName?: string })
            .displayName;
          this.processNestedFunctionResponseMedia(
            rawMimeType,
            displayName,
            (mimeType) => ({
              fileData: {
                ...(fileUri !== undefined ? { fileUri } : {}),
                ...(mimeType !== undefined ? { mimeType } : {}),
              },
            }),
            allowNestedAudioVideo,
            retainedParts,
            extractedTexts,
            promotedMediaParts,
          );
        }
      }

      const { parts: _unusedParts, ...restFunctionResponse } =
        result.functionResponse;
      const nextFunctionResponse = {
        ...restFunctionResponse,
        ...(retainedParts.length > 0 ? { parts: retainedParts } : {}),
      };

      // 【補足】取り出したテキストを functionResponse.response に合流させる:
      //   - output が文字列 → 改行で追記 / output が未定義 → output として設定
      //   - output が文字列以外（オブジェクト等）→ 壊さないよう notes キーに入れる。notes が文字列以外で
      //     使用済みなら `_notes`, `__notes` … と衝突しない名前を探す。
      if (extractedTexts.length > 0) {
        const joinedText = extractedTexts.join('\n');
        const existingResponse = nextFunctionResponse.response ?? {};
        if (typeof existingResponse['output'] === 'string') {
          nextFunctionResponse.response = {
            ...existingResponse,
            output: existingResponse['output']
              ? `${existingResponse['output']}\n${joinedText}`
              : joinedText,
          };
        } else if (existingResponse['output'] === undefined) {
          nextFunctionResponse.response = {
            ...existingResponse,
            output: joinedText,
          };
        } else {
          let noteKey = 'notes';
          while (
            existingResponse[noteKey] !== undefined &&
            typeof existingResponse[noteKey] !== 'string'
          ) {
            noteKey = `_${noteKey}`;
          }
          const existingNote = existingResponse[noteKey];
          nextFunctionResponse.response = {
            ...existingResponse,
            [noteKey]:
              typeof existingNote === 'string' && existingNote
                ? `${existingNote}\n${joinedText}`
                : joinedText,
          };
        }
      }

      result.functionResponse = nextFunctionResponse;
    }

    return result;
  }

  // 【補足】埋め込み（embedding）ベクトルを取得する。生成と同じく runWithUnaryDeadline で期限を管理するが、
  // 既定の期限は embedTimeoutMs（未設定時 300 秒）。それが生成用の requestTimeoutMs と異なる場合は、
  // 接続タイムアウトも要求単位で上書きする（overrideConnectTimeout）。
  async embedContent(
    request: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    const httpOptions = this.buildHttpOptions(request.config?.httpOptions);
    const callerSignal = request.config?.abortSignal;
    const totalTimeoutMs =
      request.config?.httpOptions?.timeout === undefined
        ? this.embedTimeoutMs
        : undefined;
    const overrideConnectTimeout =
      totalTimeoutMs !== undefined && totalTimeoutMs !== this.requestTimeoutMs;

    return this.runWithUnaryDeadline(
      totalTimeoutMs,
      callerSignal,
      overrideConnectTimeout,
      (abortSignal) => {
        const nextConfig =
          httpOptions || abortSignal
            ? {
                ...request.config,
                ...(httpOptions ? { httpOptions } : {}),
                ...(abortSignal ? { abortSignal } : {}),
              }
            : request.config;
        return this.models.embedContent({
          ...request,
          ...(nextConfig ? { config: nextConfig } : {}),
        });
      },
    );
  }
}
