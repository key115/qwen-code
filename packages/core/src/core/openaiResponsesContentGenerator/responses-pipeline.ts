/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { GenerateContentResponse } from '@google/genai';
import type { GenerateContentParameters } from '@google/genai';
import type { ContentGeneratorConfig } from '../contentGenerator.js';
import type { Config } from '../../config/config.js';
import {
  getEffectiveReasoning,
  resolveReasoningForModel,
} from '../reasoning-overrides.js';
import type {
  ResponsesApiInputItem,
  ResponsesApiRequest,
  ResponsesApiReasoning,
  ResponsesSSEEvent,
  ResponsesSSEEventType,
} from './types.js';
import {
  ResponsesStreamState,
  convertResponsesEventToGemini,
  convertGeminiContentsToResponsesInput,
  convertGeminiToolsToResponsesTools,
  cleanOrphanedFunctionCalls,
} from './responses-converter.js';
import {
  countReasoningItems,
  downgradeEncryptedReasoningItems,
  isEncryptedReasoningRejection,
  downgradeRejectedReasoningItems,
  parseReasoningIdRejection,
} from './responses-reasoning-rejection.js';
import type { ReasoningIdRejection } from './responses-reasoning-rejection.js';
import {
  buildRuntimeFetchOptions,
  redactProxyCredentials,
  redactProxyError,
} from '../../utils/runtimeFetchOptions.js';
import {
  normalizeOpenAiWireBaseUrl,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_MAX_LIFETIME_MS,
  DISABLED_REQUEST_TIMEOUT_MS,
  MAX_STREAM_GUARD_TIMEOUT_MS,
  QWEN_STREAM_IDLE_TIMEOUT_MS_ENV,
  QWEN_STREAM_MAX_LIFETIME_MS_ENV,
  resolveRequestTimeout,
} from '../openaiContentGenerator/constants.js';
import { reconcileMaxTokens } from '../tokenLimits.js';
import { buildSessionAwareFetch } from '../outbound-session-id.js';
import {
  withDashScopeSourceConfig,
  withoutDashScopeSourceConfig,
} from '../dashscope-source-config.js';
import {
  resolveResponsesWireDialect,
  type ResponsesWireDialect,
} from './responses-dialect.js';
import { isQwenFamilyWireModel } from '../modalityDefaults.js';
import { createHash } from 'node:crypto';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { ResponsesHttpError } from '../../utils/responses-http-error.js';
import { retryContext } from '../../utils/retryContext.js';
import { filterIsolatedModelOverrides } from '../openaiContentGenerator/provider/utils.js';
import { markRequestDispatched } from '../loggingContentGenerator/request-dispatch.js';
import { applyResponsesPromptCaching } from './prompt-caching.js';

// 【補足】このファイルの役割: OpenAI Responses API（POST {baseUrl}/v1/responses、SSE ストリーミング）との
// 通信を担うパイプライン。OpenAI SDK は使わず fetch で直接 HTTP を送り、SSE（Server-Sent Events）の
// バイトストリームを自前で解析する。主な流れ:
//   1. buildRequest: Gemini 形式のリクエストを Responses 形式に変換（responses-converter.ts）し、
//      推論設定・トークン上限・プロンプトキャッシュ（prompt-caching.ts）などを付与する。
//   2. connect: fetch で接続し、非 2xx 応答をエラーに変換、接続タイムアウトを適用する。
//      推論アイテムの再送が拒否された場合は一度だけ格下げして再送する（connectWithReasoningReplayRecovery）。
//   3. iterateBody: SSE を読み、無通信タイムアウト・総待ち時間の上限で監視しながら、
//      イベントを GenerateContentResponse に変換して yield する。
// 呼び出し元: openaiResponsesContentGenerator/index.ts の OpenAIResponsesContentGenerator。

// 【補足】DashScope で oss:// のメディア URI をサーバー側で解決させるためのリクエストヘッダー名。
const OSS_RESOURCE_RESOLVE_HEADER = 'x-dashscope-ossresourceresolve';

// 【補足】input 内のメッセージ / ツール出力に oss:// URI のメディアが含まれるか（ヘッダー付与の判定用）。
function hasOssResourceUri(items: ResponsesApiInputItem[]): boolean {
  const partHasOss = (part: unknown): boolean => {
    if (typeof part !== 'object' || part === null) return false;
    const rec = part as Record<string, unknown>;
    for (const key of ['image_url', 'audio_url', 'video_url'] as const) {
      const value = rec[key];
      if (typeof value === 'string' && value.trim().startsWith('oss://')) {
        return true;
      }
    }
    return false;
  };
  for (const item of items) {
    if (item.type === 'message' && Array.isArray(item.content)) {
      if (item.content.some(partHasOss)) return true;
    } else if (
      item.type === 'function_call_output' &&
      Array.isArray(item.output)
    ) {
      if (item.output.some(partHasOss)) return true;
    }
  }
  return false;
}

const debugLogger = createDebugLogger('RESPONSES_PIPELINE');

// Re-exported for existing consumers; the definition lives in the
// dependency-free constants leaf so config/model modules can import it
// without this module's SDK closure.
// 既存の利用側のために再エクスポートしている。定義は依存の無い constants の末端モジュールにあり、
// config / model のモジュールがこのモジュールの SDK 依存一式を読み込まずに import できるようにしている。
export { normalizeOpenAiWireBaseUrl };

/**
 * Thrown when the SSE read loop goes silent past the inactivity timeout.
 * `code: 'ETIMEDOUT'` makes `classifyRetryError` treat it as a retryable
 * transport error, identical to a real socket read timeout -- mirroring the
 * sibling Chat pipeline's StreamInactivityTimeoutError (which cannot be reused
 * directly here because it is typed to an OpenAI chunk async-iterable, whereas
 * this wire reads a raw byte ReadableStream).
 *
 * 日本語
 * SSE 読み取りループが無通信タイムアウトを超えて沈黙したときに投げられる。
 * `code: 'ETIMEDOUT'` により、`classifyRetryError` はこれを実際のソケット読み取りタイムアウトと
 * 同様に再試行可能なトランスポートエラーとして扱う。兄弟の Chat パイプラインの
 * StreamInactivityTimeoutError に倣ったもの（あちらは OpenAI チャンクの非同期イテラブル向けに
 * 型付けされているため、生のバイト ReadableStream を読むこのワイヤーでは直接再利用できない）。
 */
export class StreamInactivityTimeoutError extends Error {
  readonly code = 'ETIMEDOUT' as const;

  constructor(
    readonly idleMs: number,
    readonly chunksReceived: number,
  ) {
    super(
      `No stream activity for ${idleMs}ms after ${chunksReceived} chunks. ` +
        `Set ${QWEN_STREAM_IDLE_TIMEOUT_MS_ENV} to increase this window ` +
        `(or 0 to disable it).`,
    );
    this.name = 'StreamInactivityTimeoutError';
  }
}

/**
 * Thrown when a single streaming response spends more than its total-lifetime
 * cap of ACCUMULATED upstream-wait (the time blocked on `reader.read()`, not
 * the consumer's drain time) without completing. Unlike the idle watchdog,
 * this cap is NOT reset by chunk arrival, so a non-compliant proxy or degraded
 * upstream drip-feeding one small chunk per idle window can no longer keep the
 * turn alive forever (issue #8597). `code: 'ETIMEDOUT'` makes
 * `classifyRetryError` treat it as a retryable transport error -- mirroring
 * the sibling Chat pipeline's StreamLifetimeExceededError.
 *
 * 日本語
 * 1 つのストリーミング応答が、完了しないまま総寿命の上限を超えて上流を待った（`reader.read()` で
 * ブロックされていた時間の累積。利用側が消費に使った時間は含まない）ときに投げられる。
 * 無通信監視（idle watchdog）と違い、この上限はチャンク到着でリセットされないので、非準拠プロキシや
 * 劣化した上流が無通信の期間ごとに小さなチャンクを 1 つずつ垂らしてターンを永遠に生かし続ける
 * ことはできなくなる（issue #8597）。`code: 'ETIMEDOUT'` により `classifyRetryError` は再試行可能な
 * トランスポートエラーとして扱う — 兄弟の Chat パイプラインの StreamLifetimeExceededError に倣ったもの。
 */
export class StreamLifetimeExceededError extends Error {
  readonly code = 'ETIMEDOUT' as const;

  constructor(
    readonly maxLifetimeMs: number,
    readonly chunksReceived: number,
  ) {
    super(
      `Stream exceeded its ${maxLifetimeMs}ms upstream-wait cap after ` +
        `${chunksReceived} chunks. Set ${QWEN_STREAM_MAX_LIFETIME_MS_ENV} ` +
        `to increase this window (or 0 to disable it).`,
    );
    this.name = 'StreamLifetimeExceededError';
  }
}

/**
 * Thrown when the connect phase (fetch until response headers arrive) exceeds
 * the configured request timeout. The pinned undici Agent runs with
 * `headersTimeout: 0, bodyTimeout: 0` and the idle watchdog only wraps
 * `reader.read()` (which starts AFTER connect resolves), so without this an
 * endpoint that completes TCP/TLS but never sends headers (hung LB, tarpitting
 * proxy, frozen local model) would block the turn forever. `code: 'ETIMEDOUT'`
 * makes it a retryable transport error, so retryWithBackoff around
 * connectStream can re-attempt.
 *
 * 日本語
 * 接続フェーズ（レスポンスヘッダーが届くまでの fetch）が、設定されたリクエストタイムアウトを
 * 超えたときに投げられる。固定された undici の Agent は `headersTimeout: 0, bodyTimeout: 0` で動いており、
 * 無通信監視は `reader.read()`（接続が解決した後に始まる）しか包んでいないため、これが無いと
 * TCP/TLS は完了するのにヘッダーを決して送らないエンドポイント（ハングしたロードバランサー、
 * 遅延させる tarpit プロキシ、固まったローカルモデル）がターンを永遠にブロックしてしまう。
 * `code: 'ETIMEDOUT'` で再試行可能なトランスポートエラーとなり、connectStream を包む
 * retryWithBackoff が再試行できる。
 */
export class StreamConnectTimeoutError extends Error {
  readonly code = 'ETIMEDOUT' as const;

  constructor(readonly connectTimeoutMs: number) {
    super(
      `Responses API connect phase exceeded ${connectTimeoutMs}ms before any ` +
        `response headers arrived. Increase the model request timeout ` +
        `(or set it to 0 to disable this bound).`,
    );
    this.name = 'StreamConnectTimeoutError';
  }
}

/**
 * Thrown when reading a non-2xx response body exceeds the configured request
 * timeout. The connect timer stops the moment response headers arrive, so a
 * proxy that commits its status line and then stalls the body would otherwise
 * hold the turn open forever -- the SSE guards never run on this path, because
 * an error response never becomes a stream. `code: 'ETIMEDOUT'` makes
 * `classifyRetryError` treat it as a retryable transport error, matching the
 * other transport bounds on this wire.
 *
 * 日本語
 * 非 2xx レスポンスの本文の読み取りが、設定されたリクエストタイムアウトを超えたときに投げられる。
 * 接続タイマーはレスポンスヘッダーが届いた瞬間に止まるため、ステータス行だけ返して本文を止める
 * プロキシは、これが無いとターンを永遠に開いたままにしてしまう — エラーレスポンスはストリームに
 * ならないので、この経路では SSE のガードが一切走らない。`code: 'ETIMEDOUT'` により
 * `classifyRetryError` は再試行可能なトランスポートエラーとして扱い、このワイヤーの他の
 * トランスポート上限と揃う。
 */
export class ErrorBodyTimeoutError extends Error {
  readonly code = 'ETIMEDOUT' as const;

  constructor(
    readonly bodyTimeoutMs: number,
    readonly status: number,
  ) {
    super(
      `Responses API error response body (HTTP ${status}) did not complete ` +
        `within ${bodyTimeoutMs}ms. Increase the model request timeout ` +
        `(or set it to 0 to disable this bound).`,
    );
    this.name = 'ErrorBodyTimeoutError';
  }
}

// 【補足】中断（AbortSignal 発火）時に投げる、name が 'AbortError' のエラーを作る。
// 上位層は name でユーザー中断を判別する。
function newAbortError(): Error {
  const abortErr = new Error('Aborted');
  abortErr.name = 'AbortError';
  return abortErr;
}

// responses-reasoning-rejection.ts refuses to classify any error body longer
// than 64,000 characters, so a COMPLETE body up to that size has to survive
// the read intact or replay recovery stops working.
// responses-reasoning-rejection.ts は 64,000 文字を超えるエラー本文の分類を拒否するので、その
// サイズまでの「完全な」本文は読み取りで欠けずに残らなければならない。そうでないと再送の復旧が働かなくなる。
const CLASSIFIABLE_ERROR_BODY_CHARS = 64_000;
// Read exactly one character past that ceiling. A body that reaches this cap
// is necessarily truncated, and its length alone then makes the classifier
// fail closed -- so a partial body can never be mistaken for the whole
// evidence, without the read having to signal truncation out of band.
// その上限をちょうど 1 文字超えるところまで読む。この上限に達した本文は必ず切り詰められており、
// その長さだけで分類器は安全側（fail closed: 分類しない）に倒れる — したがって、読み取り側が別経路で
// 切り詰めを通知しなくても、部分的な本文が証拠の全体と取り違えられることは決してない。
const MAX_ERROR_BODY_CHARS = CLASSIFIABLE_ERROR_BODY_CHARS + 1;

/**
 * Resolve a stream-guard timeout (ms). Precedence, for both guards: explicit
 * `ContentGeneratorConfig` field (programmatic, wins -- including `0` to
 * disable) > the env deployment knob > the built-in default. A value above the
 * JS timer ceiling or a non-integer is rejected (setTimeout silently
 * compresses oversized delays to ~1ms, which would fire near-immediately) --
 * surfaced with a `console.warn` rather than silently discarded, mirroring the
 * sibling Chat pipeline's resolveStreamGuardMs.
 *
 * 日本語
 * ストリームガードのタイムアウト（ms）を解決する。両ガード共通の優先順位: 明示的な
 * `ContentGeneratorConfig` のフィールド（プログラムから指定、最優先 — 無効化の `0` を含む）>
 * 環境変数によるデプロイ時の設定 > 組み込みのデフォルト。JS タイマーの上限を超える値や非整数は
 * 拒否する（setTimeout は大きすぎる遅延を黙って約 1ms に縮めてしまい、ほぼ即座に発火するため）。
 * 黙って捨てるのではなく `console.warn` で知らせる。兄弟の Chat パイプラインの
 * resolveStreamGuardMs に倣ったもの。
 */
function resolveStreamGuardMs(
  fromConfig: number | undefined,
  configLabel: string,
  envName: string,
  defaultMs: number,
): number {
  if (typeof fromConfig === 'number') {
    if (
      Number.isInteger(fromConfig) &&
      fromConfig <= MAX_STREAM_GUARD_TIMEOUT_MS
    ) {
      return fromConfig;
    }
    // eslint-disable-next-line no-console
    console.warn(
      `[qwen-code] Ignoring out-of-range ${configLabel}=${fromConfig} ` +
        `(expected an integer in (-∞, ${MAX_STREAM_GUARD_TIMEOUT_MS}]); ` +
        `falling back to ${envName}/default.`,
    );
  }
  const raw = process.env[envName];
  const trimmed = raw?.trim();
  if (trimmed) {
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed <= MAX_STREAM_GUARD_TIMEOUT_MS) {
        return parsed;
      }
    }
    // eslint-disable-next-line no-console
    console.warn(
      `[qwen-code] Ignoring invalid ${envName}="${raw}" ` +
        `(expected an integer of milliseconds in [0, ${MAX_STREAM_GUARD_TIMEOUT_MS}]); ` +
        `using default ${defaultMs}ms.`,
    );
  }
  return defaultMs;
}

function resolveStreamIdleTimeoutMs(config: ContentGeneratorConfig): number {
  return resolveStreamGuardMs(
    config.streamIdleTimeoutMs,
    'streamIdleTimeoutMs',
    QWEN_STREAM_IDLE_TIMEOUT_MS_ENV,
    DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  );
}

function resolveStreamMaxLifetimeMs(config: ContentGeneratorConfig): number {
  return resolveStreamGuardMs(
    config.streamMaxLifetimeMs,
    'streamMaxLifetimeMs',
    QWEN_STREAM_MAX_LIFETIME_MS_ENV,
    DEFAULT_STREAM_MAX_LIFETIME_MS,
  );
}

// 【補足】Responses API 通信の中心クラス。設定はコンストラクタで一度だけ解決し、
// 以後はリクエストごとに buildRequest → connect → iterateBody を行う。
export class ResponsesPipeline {
  private readonly config: ContentGeneratorConfig;
  private readonly cliConfig: Config;
  // Resolved once (config field > env > default) so the env read happens per
  // pipeline, not per streaming request.
  // 一度だけ解決する（config フィールド > 環境変数 > デフォルト）ので、環境変数の読み取りは
  // ストリーミングリクエストごとではなくパイプラインごとに 1 回で済む。
  private readonly streamIdleTimeoutMs: number;
  // Total-lifetime cap for a single streaming response (accumulated
  // upstream-wait, never reset by chunk arrival). Companion to the idle
  // watchdog -- see StreamLifetimeExceededError / issue #8597.
  // 1 つのストリーミング応答の総寿命の上限（上流待ち時間の累積。チャンク到着でリセットされない）。
  // 無通信監視と対になるもの — StreamLifetimeExceededError / issue #8597 を参照。
  private readonly streamMaxLifetimeMs: number;
  // Connect-phase timeout (ms). Honors ContentGeneratorConfig.timeout the same
  // way the embed client does, via resolveRequestTimeout: undefined -> default,
  // `0`/negative -> disabled.
  // 接続フェーズのタイムアウト（ms）。埋め込みクライアントと同じく resolveRequestTimeout を通じて
  // ContentGeneratorConfig.timeout に従う: undefined → デフォルト、`0` / 負数 → 無効。
  private readonly connectTimeoutMs: number;
  // Resolved once from immutable config.baseUrl so buildRequest() and
  // connect() reuse the same frozen wire-capability descriptor.
  // 不変の config.baseUrl から一度だけ解決し、buildRequest() と connect() が同じ凍結された
  // 送信能力の記述子を再利用するようにする。
  private readonly dialect: ResponsesWireDialect;

  constructor(config: ContentGeneratorConfig, cliConfig: Config) {
    this.config = config;
    this.cliConfig = cliConfig;
    this.streamIdleTimeoutMs = resolveStreamIdleTimeoutMs(config);
    this.streamMaxLifetimeMs = resolveStreamMaxLifetimeMs(config);
    this.connectTimeoutMs = resolveRequestTimeout(config.timeout);
    this.dialect = resolveResponsesWireDialect(config.baseUrl);
  }

  // 【補足】`async *` は非同期ジェネレーター関数。`yield*` は別のジェネレーターの値をすべて順に流す
  // （委譲）。ここでは connectStream で接続してから、その結果のジェネレーターに委譲する。
  async *executeStream(
    request: GenerateContentParameters,
    userPromptId: string,
    signal?: AbortSignal,
  ): AsyncGenerator<GenerateContentResponse> {
    yield* await this.connectStream(request, userPromptId, signal);
  }

  /**
   * Eagerly performs the connect phase (fetch + non-2xx handling + content-type
   * guard) and returns a lazy generator over the response body. Callers that
   * wrap the returned promise in retryWithBackoff (index.ts's
   * generateContentStream) then see connection-time HTTP errors -- a 500/502/504
   * or a 429 storm -- surface from the awaited promise and get retried, instead
   * of the errors escaping later during lazy iteration outside the retry
   * wrapper (a lazy `async *` generator resolves its promise before any network
   * I/O runs).
   *
   * 日本語
   * 接続フェーズ（fetch + 非 2xx の処理 + content-type のガード）を先に実行し、レスポンス本文に
   * 対する遅延ジェネレーターを返す。返された Promise を retryWithBackoff で包む呼び出し側
   * （index.ts の generateContentStream）は、接続時の HTTP エラー — 500/502/504 や大量の 429 — を
   * await した Promise から受け取り再試行できる。そうしないと、エラーは後の遅延イテレーション中に
   * リトライの外側で漏れ出てしまう（遅延 `async *` ジェネレーターは、ネットワーク I/O が走る前に
   * Promise を解決してしまうため）。
   */
  async connectStream(
    request: GenerateContentParameters,
    userPromptId: string,
    signal?: AbortSignal,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const activeRequest = this.buildRequest(request, userPromptId);
    const reader = await this.connectWithReasoningReplayRecovery(
      activeRequest,
      signal,
    );
    // One state per surviving stream: it is created only once a connect has
    // produced the reader that will actually be iterated.
    // 生き残ったストリームごとに 1 つの状態: 実際にイテレーションされる reader を接続が生成した
    // 後でのみ作られる。
    return this.iterateBody(reader, new ResponsesStreamState(), signal);
  }

  /**
   * Connect, and if the endpoint explicitly refuses a replayed reasoning item
   * id or encrypted content, send the same request once more with those items
   * downgraded (issue #9452).
   *
   * The first request always goes out exactly as built. Recovery matters
   * because the offending ids live in persisted history: without it, every
   * subsequent send in that session rebuilds the same ids and fails the same
   * way, so the session is permanently wedged against that endpoint.
   *
   * 日本語
   * 接続し、エンドポイントが再送された推論アイテムの id や暗号化内容を明示的に拒否した場合は、
   * それらのアイテムを格下げして同じリクエストをもう一度だけ送る（issue #9452）。
   *
   * 最初のリクエストは常に組み立てたとおりに送る。復旧が重要なのは、問題の id が永続化された
   * 履歴の中にあるから: 復旧が無いと、そのセッションのその後の送信はすべて同じ id を組み立て直して
   * 同じように失敗し、セッションがそのエンドポイントに対して恒久的に詰まってしまう。
   * 【補足】単発試行（singleAttempt）のコンテキストでは復旧を行わず、元のエラーをそのまま投げる。
   */
  private async connectWithReasoningReplayRecovery(
    apiRequest: ResponsesApiRequest,
    signal?: AbortSignal,
  ): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    let retryRequest: ResponsesApiRequest | undefined;
    try {
      return await this.connect(apiRequest, signal);
    } catch (error) {
      if (retryContext.getStore()?.singleAttempt) throw error;
      retryRequest = this.buildReasoningReplayRetry(apiRequest, error);
      if (!retryRequest) throw error;
    }
    // Reached only when the rejection was classified. This connect runs
    // OUTSIDE the catch above, so it is attempted exactly once and its own
    // failure propagates unchanged rather than triggering another recovery.
    // 拒否が分類できた場合にのみ到達する。この接続は上の catch の「外側」で実行されるので、
    // 試行はちょうど 1 回で、その失敗は別の復旧を引き起こさずにそのまま伝播する。
    return this.connect(retryRequest, signal);
  }

  /**
   * The retry request, or undefined when the error is not a reasoning replay
   * rejection or nothing in this body would change. Builds a new request
   * object -- the caller's request, the input array, and every item it holds
   * are left untouched.
   *
   * 日本語
   * 再試行用のリクエスト。エラーが推論再送の拒否でない場合や、本文中で何も変わらない場合は undefined。
   * 新しいリクエストオブジェクトを組み立てる — 呼び出し元のリクエスト、input 配列、その中の
   * 各アイテムには手を触れない。
   * 【補足】エラーオブジェクトの reasoningIdRejection（特定 id の拒否）または encryptedReasoningRejected
   * （暗号化内容の拒否）は、connect() がエラー本文を分類して付与したもの。
   */
  private buildReasoningReplayRetry(
    apiRequest: ResponsesApiRequest,
    error: unknown,
  ): ResponsesApiRequest | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const { reasoningIdRejection: rejection } =
      error as Partial<ResponsesApiError>;
    const encryptedRejected = (error as Partial<ResponsesApiError>)
      .encryptedReasoningRejected;
    const input = rejection
      ? downgradeRejectedReasoningItems(apiRequest.input, rejection)
      : encryptedRejected
        ? downgradeEncryptedReasoningItems(apiRequest.input)
        : apiRequest.input;
    if (input === apiRequest.input) return undefined;

    const reasoningItems = countReasoningItems(apiRequest.input);
    // Metadata only: no id, no encrypted content, no endpoint.
    // メタデータのみをログに出す: id・暗号化内容・エンドポイントは出さない。
    debugLogger.debug(
      'Retrying once with downgraded reasoning replay',
      `namedIndex=${rejection?.namedIndex ?? 'all'}`,
      `maxLengthReported=${rejection?.maxLength != null}`,
      `reasoningItems=${reasoningItems}`,
      `downgradedItems=${reasoningItems - countReasoningItems(input)}`,
    );
    return { ...apiRequest, input };
  }

  // 【補足】非ストリーミング API 用。内部的には常にストリーミングで受信し、全チャンクを
  // mergeStreamResponses で 1 つのレスポンスに合成して返す。
  async execute(
    request: GenerateContentParameters,
    userPromptId: string,
    signal?: AbortSignal,
  ): Promise<GenerateContentResponse> {
    const chunks: GenerateContentResponse[] = [];
    for await (const chunk of this.executeStream(
      request,
      userPromptId,
      signal,
    )) {
      chunks.push(chunk);
    }
    return mergeStreamResponses(chunks);
  }

  /**
   * Key the OpenAI prefix cache on the SESSION, not the turn.
   *
   * `userPromptId` is `${sessionId}########${counter}` -- it changes on every
   * send, so using it directly gives each turn its own cache namespace and no
   * request in a session can ever hit the prefix cache written by the one
   * before it. Nothing fails when that happens; the cost is silent, which is
   * why it survived until review.
   *
   * Matches the Chat wire's `applyOfficialOpenAIPromptCaching`
   * (openaiContentGenerator/prefix-caching.ts), which keys on
   * `qwen-code:${sessionId}` -- that landed on main in #8418 after this
   * branch forked, so the two wires would otherwise disagree on merge.
   *
   * `Config.getSessionId()` is typed `string`, so the guard below is for the
   * empty-string case only -- falling back to `userPromptId` there keeps a
   * per-request key rather than collapsing every session onto a bare
   * `qwen-code:` prefix.
   *
   * 日本語
   * OpenAI のプレフィックスキャッシュのキーを、ターンではなくセッションに紐付ける。
   *
   * `userPromptId` は `${sessionId}########${counter}` であり、送信のたびに変わる。これをそのまま使うと
   * ターンごとに別のキャッシュ名前空間になり、セッション内のどのリクエストも直前のリクエストが書き込んだ
   * プレフィックスキャッシュに当たらなくなる。そうなっても何も失敗せず、コストが黙って増えるだけなので、
   * レビューまで見逃されていた。
   *
   * Chat ワイヤーの `applyOfficialOpenAIPromptCaching`（openaiContentGenerator/prefix-caching.ts）と揃えている。
   * あちらは `qwen-code:${sessionId}` をキーにしている — それはこのブランチの分岐後に #8418 で main に
   * 入ったので、揃えないとマージ時に 2 つのワイヤーで食い違ってしまう。
   *
   * `Config.getSessionId()` の型は `string` なので、下のガードは空文字列の場合のためだけにある —
   * その場合は `userPromptId` にフォールバックしてリクエスト単位のキーを保ち、すべてのセッションが
   * 素の `qwen-code:` 接頭辞に潰れてしまうのを避ける。
   */
  private buildPromptCacheKey(userPromptId: string): string {
    const sessionId = this.cliConfig.getSessionId();
    return sanitizePromptCacheKey(
      sessionId ? `qwen-code:${sessionId}` : userPromptId,
    );
  }

  // 【補足】Gemini 形式のリクエストから Responses API のリクエスト本文を組み立てる。手順:
  //   1. 会話履歴・システム指示・ツールを変換（responses-converter.ts）
  //   2. 推論設定（buildReasoning）、tool_choice、温度・top_p、出力トークン上限を設定
  //   3. 設定の extra_body を「未設定のフィールドだけ埋める」形でマージ
  //   4. Qwen 系 + 推論時の tool_choice 'required' の格下げ
  //   5. プロンプトキャッシュの目印付与と、孤立した関数呼び出しの除去
  private buildRequest(
    request: GenerateContentParameters,
    userPromptId: string,
  ): ResponsesApiRequest {
    const freeformExec = this.cliConfig.getFreeform();
    const { instructions, input, cacheBoundary } =
      convertGeminiContentsToResponsesInput(request, freeformExec, {
        modalities: this.config.modalities,
        imageDetail: this.config.imageDetail,
        dialect: this.dialect,
      });
    const tools = convertGeminiToolsToResponsesTools(request, freeformExec);

    // History is always re-derived in full from this app's own Content[]
    // (matching every other content generator in this codebase) rather than
    // continued via previous_response_id, so context editing, compaction, and
    // mid-session model switching all keep working the same way they already
    // do for the other wires.
    // 履歴は previous_response_id で続けるのではなく、常にこのアプリ自身の Content[] から丸ごと
    // 導出し直す（このコードベースの他のすべてのコンテンツジェネレーターと同じ）。これにより、
    // コンテキストの編集、圧縮（compaction）、セッション途中のモデル切り替えが、他のワイヤーと
    // 同じように動作し続ける。
    const { reasoning, thinkingActive, explicitThinkingMandatory } =
      this.buildReasoning(request);

    const apiRequest: ResponsesApiRequest = {
      model: this.config.model,
      input,
      instructions,
      tools,
      stream: true,
      prompt_cache_key: this.buildPromptCacheKey(userPromptId),
      // We never reference previous_response_id, so server-side storage of
      // the response buys nothing. The spec pairs reasoning.encrypted_content
      // with store:false as the intended stateless-replay recipe -- set it
      // unconditionally for consistency, not just when reasoning is on.
      // previous_response_id を一切参照しないので、レスポンスをサーバー側に保存しても何の得もない。
      // 仕様では reasoning.encrypted_content と store:false の組み合わせが、ステートレスな再送の
      // 想定レシピとされている — 推論が有効なときだけでなく、一貫性のため無条件に設定する。
      store: false,
    };

    // tool_choice / parallel_tool_calls are emitted ONLY when tools are
    // present -- matching the sibling Chat wire, which skips tool_choice on a
    // toolless request. Toolless requests are reachable on this wire (chat
    // compaction via baseLlmClient.generateText with no config.tools, text-mode
    // side queries): sending tool_choice/parallel_tool_calls with no `tools`
    // key makes strict OpenAI-compatible endpoints reject the body with 400
    // ("A tool_choice was set on the request but no tools were specified"),
    // which can wedge compaction into a permanent retry loop.
    // tool_choice / parallel_tool_calls はツールがあるときだけ出力する — ツールの無いリクエストでは
    // tool_choice を省く兄弟の Chat ワイヤーと同じ。このワイヤーでもツール無しのリクエストは起こりうる
    // （config.tools 無しの baseLlmClient.generateText による会話の圧縮、テキストモードのサイドクエリ）。
    // `tools` キー無しで tool_choice / parallel_tool_calls を送ると、厳格な OpenAI 互換エンドポイントは
    // 本文を 400（"A tool_choice was set on the request but no tools were specified"）で拒否し、
    // 圧縮処理が恒久的な再試行ループに陥りうる。
    if (tools && tools.length > 0) {
      apiRequest.tool_choice = 'auto';
      apiRequest.parallel_tool_calls = true;
      // Map Gemini-style toolConfig.functionCallingConfig.mode to the
      // Responses API's tool_choice, mirroring the Chat Completions and
      // Anthropic pipelines. Without this, structured side queries that force
      // tool use (e.g. baseLlmClient's respond_in_schema) fall back to
      // tool_choice:auto and reasoning-heavy models may skip the tool call
      // entirely.
      // Gemini 形式の toolConfig.functionCallingConfig.mode を Responses API の tool_choice に写像する
      // （Chat Completions と Anthropic のパイプラインと同様）。これが無いと、ツール使用を強制する構造化
      // サイドクエリ（例: baseLlmClient の respond_in_schema）が tool_choice:auto にフォールバックし、
      // 推論の重いモデルはツール呼び出しを丸ごと飛ばすことがある。
      // 【補足】ANY → 'required'（必ずツールを呼ぶ）、NONE → 'none'（呼ばない）。
      const fcMode = request.config?.toolConfig?.functionCallingConfig?.mode;
      if (fcMode === 'ANY') {
        apiRequest.tool_choice = 'required';
      } else if (fcMode === 'NONE') {
        apiRequest.tool_choice = 'none';
      }
    }

    if (reasoning) {
      apiRequest.reasoning = reasoning;
      // Request the encrypted reasoning blob so prior-turn thinking can be
      // replayed on the next turn via part.thoughtSignature. See
      // responses-converter.ts for the encode/decode side of this round trip.
      // 暗号化された推論データ（blob）を要求し、前のターンの思考を part.thoughtSignature 経由で
      // 次のターンに再送できるようにする。この往復のエンコード / デコード側は responses-converter.ts を参照。
      apiRequest.include = ['reasoning.encrypted_content'];
    }

    // Static config wins, then the per-send request value, then omitted --
    // the same per-key precedence the sibling Chat wire applies through
    // addParameterIfDefined. `??` rather than a truthiness check, so a
    // deliberate `0` on either side survives.
    // 静的な設定が優先、次に送信ごとのリクエスト値、どちらも無ければ省略 — 兄弟の Chat ワイヤーが
    // addParameterIfDefined で適用しているのと同じキー単位の優先順位。真偽値判定ではなく `??` を使うので、
    // どちら側でも意図的な `0` が残る。
    const temperature =
      this.config.samplingParams?.temperature ?? request.config?.temperature;
    if (temperature != null) {
      apiRequest.temperature = temperature;
    }
    const topP = this.config.samplingParams?.top_p ?? request.config?.topP;
    if (topP != null) {
      apiRequest.top_p = topP;
    }

    // Reconcile the user's configured max_tokens ceiling with the per-send
    // window-clamped budget (request.config.maxOutputTokens, issue #5950)
    // through the SAME centralized "smaller wins" invariant both sibling wires
    // call (tokenLimits.reconcileMaxTokens): a user max_tokens is a ceiling,
    // not an escape hatch, so a large window-clamped per-send value can never
    // silently reopen a smaller configured cap. When only one side is present,
    // reconcile returns undefined and we fall back to config-then-request,
    // matching the sibling.
    // ユーザーが設定した max_tokens の上限と、送信ごとにウィンドウでクランプされた予算
    // （request.config.maxOutputTokens、issue #5950）を、両方の兄弟ワイヤーが呼ぶのと同じ集中管理された
    // 「小さい方が勝つ」不変条件（tokenLimits.reconcileMaxTokens）で調整する: ユーザーの max_tokens は
    // 上限であって抜け道ではないので、大きなクランプ済みの送信値が、より小さく設定された上限を黙って
    // 開け直すことは決してない。片側しか無い場合 reconcile は undefined を返すので、設定 → リクエストの
    // 順にフォールバックする（兄弟実装と同じ）。
    const configMaxTokens = this.config.samplingParams?.max_tokens;
    const requestMaxTokens = request.config?.maxOutputTokens;
    const maxOut =
      reconcileMaxTokens(configMaxTokens, requestMaxTokens) ??
      configMaxTokens ??
      requestMaxTokens;
    if (maxOut != null) {
      apiRequest.max_output_tokens = maxOut;
    }

    // 【補足】設定の extra_body（任意の追加フィールド）をリクエストにマージする。単発試行時は
    // filterIsolatedModelOverrides（provider/utils.ts）で中核フィールドの上書きを除外してから使う。
    const extraBody = filterIsolatedModelOverrides(this.config.extra_body);
    if (extraBody) {
      const thinkingOptOut =
        request.config?.thinkingConfig?.includeThoughts === false;
      const requestRecord = apiRequest as unknown as Record<string, unknown>;
      const singleAttempt = retryContext.getStore()?.singleAttempt;
      for (const [key, value] of Object.entries(extraBody)) {
        // `enable_thinking` is a DashScope/Qwen-specific knob with no meaning
        // on the Responses API; buildReasoning() above already translates it
        // into `reasoning.effort` when present, so forwarding it verbatim
        // would only add an undefined field to the wire body.
        // `enable_thinking` は Responses API では意味を持たない DashScope / Qwen 固有の設定。存在すれば
        // 上の buildReasoning() が既に `reasoning.effort` に翻訳しているので、そのまま転送しても送信本文に
        // 未定義のフィールドを増やすだけになる。
        if (key === 'enable_thinking') continue;
        // `thinking_budget` is a Chat Completions top-level parameter rejected
        // by OpenAI Responses and DashScope-compatible Responses endpoints
        // alike (which configure reasoning via `reasoning.effort` instead).
        // `thinking_budget` は Chat Completions のトップレベルパラメーターで、OpenAI Responses と
        // DashScope 互換 Responses エンドポイントのどちらでも拒否される（こちらは `reasoning.effort` で
        // 推論を設定する）。
        if (key === 'thinking_budget') {
          debugLogger.debug(
            'Dropping unsupported extra_body.thinking_budget on Responses API',
          );
          continue;
        }
        // 【補足】単発試行では、呼び出し側が決めた出力上限を extra_body のトークン上限系キーで上書きさせない。
        if (
          singleAttempt &&
          (key === 'max_tokens' ||
            key === 'max_completion_tokens' ||
            key === 'max_new_tokens')
        ) {
          continue;
        }
        // An explicit per-send `thinkingConfig.includeThoughts:false` is
        // authoritative for the whole build, not just buildReasoning(): the
        // opt-out is precisely what leaves `reasoning`/`include` off the
        // request literal, so without this the fill-only merge below would
        // hand a configured extra_body the empty slot and put thinking back
        // on the wire the caller just turned off. `include` goes with it: the
        // encrypted-reasoning include exists only to round-trip reasoning.
        // 送信ごとの明示的な `thinkingConfig.includeThoughts:false` は、buildReasoning() だけでなく
        // 組み立て全体に対して決定権を持つ: このオプトアウトこそが `reasoning` / `include` をリクエストの
        // リテラルから外しているので、これが無いと下の「空きを埋めるだけ」のマージが、設定された
        // extra_body に空きスロットを渡してしまい、呼び出し側が今オフにした思考を送信に戻してしまう。
        // `include` も一緒に外す: 暗号化推論の include は推論の往復のためだけに存在するため。
        if (thinkingOptOut && (key === 'reasoning' || key === 'include')) {
          continue;
        }
        // apiRequest is built from an object literal, so optional fields
        // like `tools`/`instructions` are already present as keys even when
        // their value is undefined -- check the value, not just key presence,
        // so extra_body can still fill in a field nothing else set.
        // apiRequest はオブジェクトリテラルから組み立てられているので、`tools` / `instructions` のような
        // 任意フィールドは値が undefined でもキーとしては既に存在する — キーの有無だけでなく値を確認し、
        // 他の何も設定していないフィールドは extra_body で埋められるようにする。
        if (!(key in requestRecord) || requestRecord[key] === undefined) {
          requestRecord[key] = value;
        }
      }
    }

    // DashScope/Qwen models reject `tool_choice: 'required'` while thinking
    // is enabled (including toggle-only models with reasoning active and
    // mandatory-thinking models where `apiRequest.reasoning` may be omitted);
    // keep `tool_choice: 'auto'` for mandatory-thinking models or Qwen-family
    // models with active thinking on DashScope-compatible endpoints, while
    // non-Qwen models on multi-model gateways retain `tool_choice: 'required'`.
    // DashScope / Qwen のモデルは、思考が有効な間 `tool_choice: 'required'` を拒否する（推論が有効な
    // トグル専用モデルや、`apiRequest.reasoning` が省略されうる思考必須モデルを含む）。DashScope 互換
    // エンドポイント上の思考必須モデル、または思考が有効な Qwen 系モデルでは `tool_choice: 'auto'` に
    // 保ち、マルチモデルのゲートウェイ上の Qwen 以外のモデルは `tool_choice: 'required'` のままにする。
    const requestReasoningActive =
      thinkingActive ||
      (apiRequest.reasoning?.effort !== undefined &&
        apiRequest.reasoning.effort !== 'none');
    if (
      apiRequest.tool_choice === 'required' &&
      this.dialect.downgradeRequiredToolChoiceOnReasoning &&
      (explicitThinkingMandatory ||
        (isQwenFamilyWireModel(apiRequest.model) && requestReasoningActive))
    ) {
      apiRequest.tool_choice = 'auto';
    }

    const cachedRequest = applyResponsesPromptCaching(
      apiRequest,
      this.config,
      cacheBoundary,
    );
    return {
      ...cachedRequest,
      input: cleanOrphanedFunctionCalls(cachedRequest.input),
    };
  }

  // 【補足】推論（reasoning）設定を決める。戻り値:
  //   reasoning: リクエストに付ける { effort, summary }（付けない場合は undefined）
  //   thinkingActive: このリクエストで思考が実際に有効か（tool_choice 格下げの判定に使う）
  //   explicitThinkingMandatory: モデルが思考を無効化できない（思考必須）か
  // 判定の優先順位: 送信ごとの includeThoughts:false → 設定の reasoning（false なら無効）→
  // 旧来の extra_body.enable_thinking → いずれも無ければ推論を付けない。
  private buildReasoning(request: GenerateContentParameters): {
    reasoning?: ResponsesApiReasoning;
    thinkingActive: boolean;
    explicitThinkingMandatory: boolean;
  } {
    const resolvedReasoning = resolveReasoningForModel(
      this.cliConfig,
      this.config,
      request.model,
    );
    const explicitThinkingMandatory =
      this.config.thinkingMandatory === true ||
      resolvedReasoning?.canDisable === false;

    // A per-send opt-out, mirroring the sibling Chat wire's
    // buildReasoningConfig: `includeThoughts:false` is the caller saying this
    // particular request wants no thinking, and it outranks any static
    // configuration. Only the explicit `false` opts out -- no other value of
    // thinkingConfig is given a meaning on this wire.
    // 送信ごとのオプトアウト。兄弟の Chat ワイヤーの buildReasoningConfig に倣う: `includeThoughts:false` は
    // 呼び出し側が「このリクエストでは思考は不要」と言っているもので、どんな静的設定よりも優先される。
    // オプトアウトになるのは明示的な `false` だけ — このワイヤーでは thinkingConfig の他の値に意味を持たせない。
    if (request.config?.thinkingConfig?.includeThoughts === false) {
      return {
        reasoning: undefined,
        thinkingActive: explicitThinkingMandatory,
        explicitThinkingMandatory,
      };
    }
    // 【補足】設定の reasoning が未指定で extra_body.reasoning があれば、そちら（extra_body のマージ）に
    // 任せるため r = undefined とする。それ以外は有効な推論設定（false / オブジェクト / undefined）を解決する。
    const r =
      this.config.reasoning === undefined &&
      this.config.extra_body?.['reasoning'] !== undefined
        ? undefined
        : getEffectiveReasoning(this.config, resolvedReasoning);
    if (r === false) {
      return {
        reasoning: undefined,
        thinkingActive: explicitThinkingMandatory,
        explicitThinkingMandatory,
      };
    }
    // `extra_body.enable_thinking` is the DashScope/Qwen-specific on/off
    // toggle (predates the unified reasoning-effort ladder). It has no
    // meaning as a literal field on the Responses API and is stripped before
    // the wire request is sent (see the extra_body merge below), so a config
    // that only set it -- e.g. a settings.json carried over from another
    // wire -- would otherwise silently lose reasoning entirely on this wire.
    // `extra_body.enable_thinking` は DashScope / Qwen 固有のオン / オフの切り替え（統一された推論強度の
    // 段階より前からあるもの）。Responses API ではリテラルのフィールドとして意味を持たず、送信前に
    // 取り除かれる（下の extra_body マージを参照）ので、それだけを設定した構成 — 例: 別のワイヤーから
    // 持ち込んだ settings.json — は、これが無いとこのワイヤーで推論を黙って完全に失ってしまう。
    // 【補足】そのため enable_thinking: true の場合は effort: 'medium' として推論を有効にする。
    const legacyEnableThinking = this.config.extra_body?.['enable_thinking'];
    if (r === undefined && legacyEnableThinking !== true) {
      return {
        reasoning: undefined,
        thinkingActive: explicitThinkingMandatory,
        explicitThinkingMandatory,
      };
    }

    const reasoning: ResponsesApiReasoning = {};
    if (r?.effort) {
      reasoning.effort = r.effort;
    } else if (legacyEnableThinking === true) {
      reasoning.effort = 'medium';
    }
    if (reasoning.effort) {
      // 'auto' is required to receive reasoning_summary_text.delta events at
      // all; the unified reasoning config has no separate summary knob.
      // reasoning_summary_text.delta イベントを受け取るには 'auto' が必須。統一された推論設定には
      // 要約用の独立した設定項目は無い。
      reasoning.summary = 'auto';
    }

    const builtReasoning =
      Object.keys(reasoning).length > 0 ? reasoning : undefined;
    const toggleThinkingActive = Boolean(
      resolvedReasoning?.toggleOnly && r !== undefined,
    );
    const thinkingActive =
      explicitThinkingMandatory ||
      toggleThinkingActive ||
      (builtReasoning?.effort !== undefined &&
        builtReasoning.effort !== 'none');

    return {
      reasoning: builtReasoning,
      thinkingActive,
      explicitThinkingMandatory,
    };
  }

  /**
   * Connect phase: build and send the request, validate the HTTP response, and
   * return a reader over the SSE body. Eagerly awaited so connection-time
   * failures (non-2xx, missing body, non-SSE content-type, transport errors)
   * reject the promise the caller can wrap in retryWithBackoff.
   *
   * 日本語
   * 接続フェーズ: リクエストを組み立てて送信し、HTTP レスポンスを検証して、SSE 本文に対する reader を
   * 返す。即座に await されるので、接続時の失敗（非 2xx、本文の欠落、SSE でない content-type、
   * トランスポートエラー）は、呼び出し側が retryWithBackoff で包める Promise を reject する。
   * 【補足】処理の流れ: ヘッダー組み立て（User-Agent・認証・customHeaders・OSS ヘッダー）→
   * 中断シグナルの合成 → プロキシ対応 fetch の準備 → 接続タイムアウトとの競争（Promise.race）→
   * レスポンスの検証。
   */
  private async connect(
    apiRequest: ResponsesApiRequest,
    signal?: AbortSignal,
  ): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const baseUrl = normalizeOpenAiWireBaseUrl(this.config.baseUrl);
    const url = `${baseUrl}/v1/responses`;

    const version = this.cliConfig.getCliVersion() || 'unknown';
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      // The same stamp the Chat wire sends (openaiContentGenerator/provider/
      // default.ts buildHeaders). This wire assembles its request by hand, so
      // without it the gateway sees the transport's default agent string and
      // cannot attribute the traffic to Qwen Code (issue #11936). Placed
      // before the customHeaders merge below so a user-configured
      // `User-Agent` still overrides it, as it does on every other wire.
      // Chat ワイヤーが送るのと同じ識別子（openaiContentGenerator/provider/default.ts の buildHeaders）。
      // このワイヤーはリクエストを手組みしているので、これが無いとゲートウェイからはトランスポートの
      // デフォルトのエージェント文字列しか見えず、通信を Qwen Code によるものと判別できない（issue #11936）。
      // 下の customHeaders のマージより前に置くので、他のすべてのワイヤーと同様に、ユーザーが設定した
      // `User-Agent` が引き続きこれを上書きできる。
      'user-agent': `QwenCode/${version} (${process.platform}; ${process.arch})`,
    };

    const apiKey =
      this.config.apiKey ??
      (this.config.apiKeyEnvKey
        ? process.env[this.config.apiKeyEnvKey]
        : undefined);
    if (apiKey) {
      headers['authorization'] = `Bearer ${apiKey}`;
    }

    if (this.config.customHeaders) {
      for (const [name, value] of Object.entries(this.config.customHeaders)) {
        headers[name.toLowerCase()] = value;
      }
    }

    // DashScope-compatible endpoints require `x-dashscope-ossresourceresolve:
    // enable` to resolve `oss://` media URIs (mirroring DashScopeProvider).
    // DashScope 互換エンドポイントで `oss://` のメディア URI を解決するには
    // `x-dashscope-ossresourceresolve: enable` が必要（DashScopeProvider と同じ）。
    const shouldSendOssResolve =
      this.dialect.supportsOssResourceResolveHeader &&
      (hasOssResourceUri(apiRequest.input) ||
        Boolean(this.cliConfig.isOmniEnabled?.()));
    if (shouldSendOssResolve && !(OSS_RESOURCE_RESOLVE_HEADER in headers)) {
      headers[OSS_RESOURCE_RESOLVE_HEADER] = 'enable';
    }

    const body = JSON.stringify(apiRequest);
    debugLogger.debug(
      `POST ${redactProxyCredentials(url)}`,
      `bodyBytes=${body.length}`,
      `inputItems=${summarizeInputItemTypes(apiRequest.input)}`,
    );

    // Compose the caller's AbortSignal with a connect-timeout controller so a
    // connect-phase timeout also aborts the in-flight fetch (freeing the
    // socket), while a user cancellation still propagates to the transport for
    // the whole request lifetime. The listener is registered `once` so it
    // self-cleans after firing.
    // 呼び出し元の AbortSignal を接続タイムアウト用のコントローラーと合成する。これにより接続フェーズの
    // タイムアウトでも進行中の fetch が中断され（ソケットが解放される）、一方でユーザーによるキャンセルは
    // リクエストの全期間にわたってトランスポートまで伝わる。リスナーは `once` で登録するので、発火後に
    // 自動的に外れる。
    const connectController = new AbortController();
    if (signal) {
      if (signal.aborted) {
        connectController.abort();
      } else {
        signal.addEventListener('abort', () => connectController.abort(), {
          once: true,
        });
      }
    }

    const fetchOpts: RequestInit & { dispatcher?: unknown } = {
      method: 'POST',
      headers: withDashScopeSourceConfig(
        headers,
        this.config.baseUrl,
        this.cliConfig.getChannel?.(),
      ),
      body,
      signal: connectController.signal,
    };

    const runtimeOptions = buildRuntimeFetchOptions(
      'openai',
      this.cliConfig.getProxy(),
    );
    if (runtimeOptions?.fetchOptions?.dispatcher) {
      fetchOpts.dispatcher = runtimeOptions.fetchOptions.dispatcher;
    }
    // Use the fetch buildRuntimeFetchOptions pins alongside the dispatcher
    // (same undici version as the dispatcher) rather than Node's global
    // fetch -- Node's built-in undici can be a different major version than
    // the bundled one, and handing it a foreign dispatcher throws `invalid
    // onError method`.
    // Node のグローバル fetch ではなく、buildRuntimeFetchOptions が dispatcher と一緒に固定する fetch
    // （dispatcher と同じ undici のバージョン）を使う — Node 組み込みの undici は同梱のものと
    // メジャーバージョンが異なることがあり、別物の dispatcher を渡すと `invalid onError method` を投げる。
    const pinnedFetch =
      (runtimeOptions as { fetch?: typeof fetch } | undefined)?.fetch ?? fetch;
    // Wrapped per request rather than once per pipeline, so `${session_id}` in
    // customHeaders is resolved from live Config state on every send: /new and
    // /resume rotate it, and with outboundCorrelation.allowDynamicHeaderValues
    // off the header is dropped instead of reaching the gateway as a literal.
    // The wrapper also adds the first-party session_id header for the
    // allowlisted gateways -- the treatment the Chat, Anthropic and Gemini
    // wires already get and this hand-built one was missing (issue #11936).
    // パイプラインごとに 1 回ではなくリクエストごとに包むので、customHeaders 内の `${session_id}` は
    // 送信のたびに最新の Config 状態から解決される: /new と /resume はそれを切り替え、
    // outboundCorrelation.allowDynamicHeaderValues がオフならそのヘッダーはリテラルのままゲートウェイに
    // 届くのではなく削除される。このラッパーは、許可リストにあるゲートウェイ向けに自社の session_id
    // ヘッダーも追加する — Chat・Anthropic・Gemini の各ワイヤーが既に受けている扱いで、この手組みの
    // ワイヤーには欠けていたもの（issue #11936）。
    const fetchFn = buildSessionAwareFetch(
      pinnedFetch,
      this.cliConfig,
      withoutDashScopeSourceConfig(this.config.customHeaders),
    );

    // Connect-phase timeout: fetch() resolves once response headers arrive, so
    // an endpoint that completes TCP/TLS but never sends headers would block
    // the turn forever (the idle watchdog only wraps reader.read(), which runs
    // after connect resolves, and the pinned undici Agent sets
    // headersTimeout:0/bodyTimeout:0). resolveRequestTimeout maps `0`/negative
    // to DISABLED_REQUEST_TIMEOUT_MS, so a disabled timeout skips the race.
    // 接続フェーズのタイムアウト: fetch() はレスポンスヘッダーが届いた時点で解決するので、TCP/TLS は
    // 完了するのにヘッダーを決して送らないエンドポイントはターンを永遠にブロックしてしまう（無通信監視は
    // 接続解決後に走る reader.read() しか包まず、固定された undici の Agent は headersTimeout:0 /
    // bodyTimeout:0 に設定されている）。resolveRequestTimeout は `0` / 負数を DISABLED_REQUEST_TIMEOUT_MS に
    // 写像するので、無効化されたタイムアウトでは競争（race）を行わない。
    const connectTimeoutMs = this.connectTimeoutMs;
    const timeoutActive =
      connectTimeoutMs > 0 && connectTimeoutMs < DISABLED_REQUEST_TIMEOUT_MS;

    let response: Response;
    markRequestDispatched();
    if (timeoutActive) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          // A user cancellation wins over the connect timeout's ETIMEDOUT.
          // ユーザーによるキャンセルは、接続タイムアウトの ETIMEDOUT より優先される。
          if (signal?.aborted) {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          } else {
            connectController.abort();
            reject(new StreamConnectTimeoutError(connectTimeoutMs));
          }
        }, connectTimeoutMs);
        timer.unref?.();
      });
      try {
        response = await Promise.race([
          fetchFn(url, fetchOpts as RequestInit),
          timeout,
        ]);
      } catch (error) {
        throw redactProxyError(error);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } else {
      try {
        response = await fetchFn(url, fetchOpts as RequestInit);
      } catch (error) {
        throw redactProxyError(error);
      }
    }

    if (!response.ok) {
      // Bounded: the connect timer has already been cleared, and an error
      // response never reaches the SSE guards, so this read is the last place
      // a stalled endpoint can hold the turn open. A caller cancellation and
      // the ETIMEDOUT bound both propagate rather than being swallowed into
      // an ordinary status error.
      // 上限付きで読む: 接続タイマーは既に解除済みで、エラーレスポンスは SSE のガードにも到達しないので、
      // この読み取りが、止まったエンドポイントがターンを開いたままにできる最後の場所になる。呼び出し側の
      // キャンセルも ETIMEDOUT の上限も、通常のステータスエラーに飲み込まれずにそのまま伝播する。
      const errBody = await this.readErrorResponseBody(
        response,
        signal,
        connectController,
      );
      // Classify the original evidence: redaction can shrink an oversized body
      // below the classifier's limit. Keep only numeric metadata on the error.
      // 元の証拠（伏せ字前の本文）で分類する: 伏せ字処理は大きすぎる本文を分類器の上限未満に縮めてしまう
      // ことがある。エラーには数値のメタデータだけを残す。
      const rejection = parseReasoningIdRejection(response.status, errBody);
      // Gateway JSON (including quoted upstream errors) can escape slashes.
      // ゲートウェイの JSON（引用された上流エラーを含む）はスラッシュをエスケープしていることがある。
      // 【補足】`\/` を `/` に戻してから redactProxyCredentials で URL 中の認証情報を伏せ字にする。
      let diagnosticBody = errBody.replace(/\\+\/?/g, (match) =>
        match.endsWith('/') ? '/' : match,
      );
      if (errBody.length > CLASSIFIABLE_ERROR_BODY_CHARS) {
        // A truncated URL authority can end before the credential's '@'.
        // 切り詰められた URL のオーソリティ部分は、認証情報の '@' より前で終わっていることがある。
        // 【補足】その場合 '@' を手掛かりにした伏せ字が効かないので、末尾の `//...` を丸ごと伏せる。
        diagnosticBody = diagnosticBody.replace(/\/\/[^/\s]*$/, '//<redacted>');
      }
      diagnosticBody = redactProxyCredentials(diagnosticBody);
      // 【補足】ResponsesHttpError（utils/responses-http-error.ts）に status・本文・ヘッダーと、
      // メッセージから伏せ字にすべき秘密値（API キーなど）の一覧を渡す。さらに再送復旧
      // （buildReasoningReplayRetry）が使う分類結果をエラーに付けて投げる。
      const err = new ResponsesHttpError(
        response.status,
        diagnosticBody,
        response.headers,
        [
          apiKey,
          headers['authorization'],
          headers['authorization']?.replace(/^Bearer\s+/i, ''),
          headers['api-key'],
        ],
      ) as ResponsesApiError;
      err.reasoningIdRejection = rejection;
      err.encryptedReasoningRejected = isEncryptedReasoningRejection(
        response.status,
        errBody,
      );
      throw redactProxyError(err);
    }

    if (!response.body) {
      throw new Error('Responses API returned no body');
    }

    const contentType = response.headers.get('content-type') ?? '';
    // Only real SSE: this reader parses `event:`/`data:` frames and nothing
    // else, so accepting a line-delimited-JSON media type it cannot frame
    // yielded an empty, silently successful turn. Matched case-insensitively
    // and with the usual parameters (`; charset=utf-8`) allowed. An absent
    // header is not an SSE declaration either -- an unlabelled NDJSON body
    // reaches the same reader and produces the same silent empty turn.
    // 本物の SSE のみ受け付ける: この reader は `event:` / `data:` フレームしか解析しないので、区切れない
    // 行区切り JSON のメディアタイプを受け付けると、空のまま黙って成功するターンになっていた。大文字小文字を
    // 区別せずに照合し、通常のパラメーター（`; charset=utf-8`）は許す。ヘッダーが無いことも SSE の宣言とは
    // みなさない — ラベルの無い NDJSON 本文も同じ reader に届き、同じく黙った空のターンになるため。
    if (!/^\s*text\/event-stream\s*(?:;|$)/i.test(contentType)) {
      throw new Error(
        `Responses API returned non-SSE content-type: ${
          contentType || '<missing>'
        }`,
      );
    }

    return response.body.getReader();
  }

  /**
   * Read a non-2xx response body under three bounds: the configured request
   * timeout, the caller's AbortSignal, and a character cap.
   *
   * The whole body is kept when it fits inside the cap, because
   * responses-reasoning-rejection.ts classifies from the complete envelope; a
   * body that hits the cap is returned one character over the classifier's
   * own ceiling, so recovery fails closed on it rather than acting on a
   * prefix. The excerpt the surfaced message quotes is capped separately by
   * the caller, and nothing here logs the body.
   *
   * On either bound the body is cancelled and the request aborted, so the
   * socket is freed instead of draining a body nobody will read.
   *
   * 日本語
   * 非 2xx レスポンスの本文を、3 つの上限の下で読む: 設定されたリクエストタイムアウト、呼び出し元の
   * AbortSignal、文字数の上限。
   *
   * 上限に収まる場合は本文全体を保持する。responses-reasoning-rejection.ts は完全なエンベロープから
   * 分類するため。上限に達した本文は分類器自身の上限を 1 文字超えた状態で返すので、復旧処理は接頭辞
   * だけを根拠に動くのではなく、安全側に倒れる（fail closed）。表に出すメッセージが引用する抜粋は
   * 呼び出し側が別途上限を設けており、ここでは本文をログに出さない。
   *
   * いずれかの上限に達したら本文をキャンセルしてリクエストを中断するので、誰も読まない本文を
   * 読み切るのではなくソケットが解放される。
   * 【補足】termination は「タイムアウトまたは中断で reject される Promise」で、各 read() と
   * Promise.race で競わせることで、読み取りを途中で打ち切れるようにしている。
   */
  private async readErrorResponseBody(
    response: Response,
    signal: AbortSignal | undefined,
    requestController: AbortController,
  ): Promise<string> {
    const timeoutMs = this.connectTimeoutMs;
    const bounded = timeoutMs > 0 && timeoutMs < DISABLED_REQUEST_TIMEOUT_MS;

    let rejectTermination!: (error: Error) => void;
    const termination = new Promise<never>((_resolve, reject) => {
      rejectTermination = reject;
    });
    // Raced below, but rejected from timers/listeners that can fire before or
    // after any race: keep a permanent handler so it is never an unhandled
    // rejection.
    // 下で race に使うが、どの race の前後にも発火しうるタイマー / リスナーから reject されるので、
    // 未処理の reject（unhandled rejection）にならないよう恒久的なハンドラーを付けておく。
    // 【補足】Node.js では catch されない Promise の reject はプロセス警告・異常終了の原因になる。
    termination.catch(() => {});

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    if (signal?.aborted) {
      rejectTermination(newAbortError());
    } else if (signal) {
      onAbort = () => rejectTermination(newAbortError());
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (bounded) {
      timer = setTimeout(() => {
        // A user cancellation wins over the bound's ETIMEDOUT.
        // ユーザーによるキャンセルは、上限の ETIMEDOUT より優先される。
        rejectTermination(
          signal?.aborted
            ? newAbortError()
            : new ErrorBodyTimeoutError(timeoutMs, response.status),
        );
      }, timeoutMs);
      timer.unref?.();
    }

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    };

    const body = response.body;
    if (!body) {
      // No stream to drain (a 204/304, or a transport that only exposes
      // text()). Still raced, so a mock or shim that never settles cannot
      // outlive the bound.
      // 読み切るストリームが無い（204/304、または text() しか公開しないトランスポート）。それでも race に
      // かけるので、決して解決しないモックやシムが上限を超えて生き残ることはない。
      try {
        const text = await Promise.race([
          Promise.resolve(response.text()).catch(() => ''),
          termination,
        ]);
        return text.slice(0, MAX_ERROR_BODY_CHARS);
      } finally {
        cleanup();
      }
    }

    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let completed = false;
    try {
      while (text.length < MAX_ERROR_BODY_CHARS) {
        const readPromise = reader.read();
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await Promise.race([readPromise, termination]);
        } catch (error) {
          // The orphaned read settles once the body is cancelled below;
          // swallow it so it is not an unhandled rejection.
          // 置き去りになった read は、下で本文がキャンセルされると決着する。未処理の reject に
          // ならないよう握りつぶしておく。
          void Promise.resolve(readPromise).catch(() => {});
          throw error;
        }
        if (result.done) {
          completed = true;
          break;
        }
        text += decoder.decode(result.value, { stream: true });
      }
      if (completed) text += decoder.decode();
      return text.slice(0, MAX_ERROR_BODY_CHARS);
    } finally {
      cleanup();
      void reader.cancel().catch(() => {});
      // Truncated at the cap or terminated by a bound: the request is still
      // in flight and nothing else will end it.
      // 上限で切り詰めた、または上限で打ち切った場合: リクエストはまだ進行中で、他に終わらせるものが無い。
      if (!completed) requestController.abort();
    }
  }

  /**
   * Body-iteration phase: lazily drain the SSE reader, parse frames, and yield
   * Gemini responses. Two guards wrap each `reader.read()`, mirroring the Chat
   * pipeline: an idle watchdog fails a silent mid-stream stall with a retryable
   * ETIMEDOUT (the timer resets on every chunk, so an actively streaming model
   * is never interrupted; `streamIdleTimeoutMs <= 0` disables it), and a
   * total-lifetime cap on accumulated upstream-wait (NOT reset by chunk
   * arrival) fails a drip-fed stream that keeps resetting the idle timer but
   * never completes (issue #8597; `streamMaxLifetimeMs <= 0` disables it).
   *
   * 日本語
   * 本文のイテレーションフェーズ: SSE の reader を遅延的に読み切り、フレームを解析して Gemini の
   * レスポンスを yield する。Chat パイプラインと同様に、各 `reader.read()` を 2 つのガードで包む:
   * 無通信監視（idle watchdog）はストリーム途中の沈黙した停止を再試行可能な ETIMEDOUT で失敗させる
   * （タイマーはチャンクごとにリセットされるので、活発にストリームしているモデルは決して中断されない。
   * `streamIdleTimeoutMs <= 0` で無効化）。もう 1 つは上流待ち時間の累積に対する総寿命の上限
   * （チャンク到着でリセットされない）で、無通信タイマーをリセットし続けながら決して完了しない
   * 垂れ流しのストリームを失敗させる（issue #8597。`streamMaxLifetimeMs <= 0` で無効化）。
   */
  private async *iterateBody(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    streamState: ResponsesStreamState,
    signal?: AbortSignal,
  ): AsyncGenerator<GenerateContentResponse> {
    const idleMs = this.streamIdleTimeoutMs;
    const maxLifetimeMs = this.streamMaxLifetimeMs;
    let chunksReceived = 0;
    // Accumulated upstream-wait (monotonic performance.now(), never Date.now()
    // so an NTP step can't kill a healthy stream): the time this loop spends
    // blocked in reader.read(), NOT the consumer's drain time after a yield.
    // The lifetime cap is charged against this, so a stream that finished and
    // buffered its bytes owes nothing however slowly the consumer drains.
    // 上流待ち時間の累積（単調増加の performance.now() を使い、決して Date.now() は使わない。NTP による
    // 時刻の飛びで健全なストリームが殺されないようにするため）: このループが reader.read() でブロック
    // されていた時間であり、yield 後に利用側が消費に使った時間ではない。総寿命の上限はこれに対して課金
    // されるので、完了してバイトをバッファしたストリームは、利用側がどれだけゆっくり消費しても何も負わない。
    let upstreamMs = 0;

    // 【補足】1 チャンクを読む関数。read() とタイムアウト用の Promise を競わせ、先に決着した方を採用する。
    const readChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      // Both guards off: pass the read through untouched.
      // 両方のガードがオフ: 読み取りをそのまま通す。
      if (idleMs <= 0 && maxLifetimeMs <= 0) return reader.read();

      // Remaining lifetime budget. Unlike the idle window, it is NOT reset by
      // chunk arrival, so a drip-fed stream that keeps resetting the idle
      // timer still terminates once this is exhausted (issue #8597).
      // 残りの寿命予算。無通信の窓と違い、チャンク到着でリセットされないので、無通信タイマーを
      // リセットし続ける垂れ流しのストリームも、これを使い切れば終了する（issue #8597）。
      const remainingLifetimeMs =
        maxLifetimeMs > 0
          ? maxLifetimeMs - upstreamMs
          : Number.POSITIVE_INFINITY;
      // Budget already spent: fail here rather than issuing another read.
      // 予算は使い切った: もう一度 read を発行せず、ここで失敗させる。
      if (remainingLifetimeMs <= 0) {
        if (signal?.aborted) {
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          return Promise.reject(abortErr);
        }
        return Promise.reject(
          new StreamLifetimeExceededError(maxLifetimeMs, chunksReceived),
        );
      }

      const readPromise = reader.read();
      const awaitedAt = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        // At least one guard is positive here, so at least one is finite.
        // ここでは少なくとも 1 つのガードが正の値なので、少なくとも一方は有限。
        const idleIn = idleMs > 0 ? idleMs : Number.POSITIVE_INFINITY;
        const wait = Math.min(idleIn, remainingLifetimeMs);
        timer = setTimeout(
          () => {
            // A user cancellation wins over the watchdog's retryable ETIMEDOUT.
            // Reject only -- do NOT cancel the reader here: cancel() resolves
            // the pending read() as { done: true } synchronously, which would
            // win the race over this rejection. The generator's finally cancels
            // the reader (freeing the socket) once this error propagates out.
            // ユーザーによるキャンセルは、監視による再試行可能な ETIMEDOUT より優先される。
            // reject するだけ — ここで reader をキャンセルしてはならない: cancel() は保留中の read() を
            // 同期的に { done: true } で解決してしまい、この reject との競争に勝ってしまう（正常終了と
            // 誤認される）。このエラーが外へ伝播した後、ジェネレーターの finally が reader をキャンセルする
            // （ソケットを解放する）。
            if (signal?.aborted) {
              const abortErr = new Error('Aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            } else if (remainingLifetimeMs <= idleIn) {
              // The lifetime cap is the tighter bound for this wait.
              // この待ちでは総寿命の上限の方が厳しい制約になっている。
              reject(
                new StreamLifetimeExceededError(maxLifetimeMs, chunksReceived),
              );
            } else {
              reject(new StreamInactivityTimeoutError(idleMs, chunksReceived));
            }
          },
          Math.max(wait, 0),
        );
        timer.unref?.();
      });
      return Promise.race([readPromise, timeout])
        .then((result) => {
          // Charge only the upstream-wait this chunk actually took toward the
          // lifetime cap.
          // このチャンクで実際にかかった上流待ち時間だけを総寿命の上限に課金する。
          upstreamMs += performance.now() - awaitedAt;
          return result;
        })
        .catch((err) => {
          // The orphaned read() rejects once the body is cancelled; swallow it
          // so it is not an unhandled rejection.
          // 置き去りになった read() は本文がキャンセルされると reject する。未処理の reject に
          // ならないよう握りつぶしておく。
          void Promise.resolve(readPromise).catch(() => {});
          throw err;
        })
        .finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
    };

    const convertParsedFrame = (
      eventType: ResponsesSSEEventType,
      data: Record<string, unknown>,
    ): GenerateContentResponse | null => {
      const sseEvent: ResponsesSSEEvent = { event: eventType, data };
      return convertResponsesEventToGemini(
        sseEvent,
        this.config.model,
        streamState,
      );
    };

    // Shared by both SSE framing styles this method has to accept: an
    // `event: ` line followed by a blank-line-terminated `data: ` block
    // (the standard-compliant shape), and a data-only `data: {"type":...}`
    // line with no `event: ` line (the shape the OpenAI Responses API
    // actually emits on the wire).
    // このメソッドが受け付けなければならない 2 つの SSE フレーム形式で共有する: `event: ` 行の後に
    // 空行で終わる `data: ` ブロックが続く形（標準準拠の形）と、`event: ` 行の無いデータだけの
    // `data: {"type":...}` 行（OpenAI Responses API が実際に送ってくる形）。
    // 【補足】JSON の構文エラーはそのフレームを捨ててデバッグログに残すだけ。変換中に投げられた
    // それ以外のエラー（response.failed 等）は伏せ字にして再送出する。
    const parseSSEFrame = (
      eventType: ResponsesSSEEventType,
      dataStr: string,
    ): GenerateContentResponse | null => {
      try {
        const data = JSON.parse(dataStr) as Record<string, unknown>;
        return convertParsedFrame(eventType, data);
      } catch (err) {
        if (err instanceof SyntaxError) {
          debugLogger.debug(
            `Failed to parse SSE data: ${dataStr.substring(0, 200)}`,
          );
          return null;
        }
        throw redactProxyError(err);
      }
    };

    // 【補足】SSE 解析の状態。buffer: まだ改行で終わっていない行の断片。currentEventType: 直前の
    // `event:` 行で宣言されたイベント種別。dataAccumulator: そのイベントの `data:` 行を連結したもの。
    // バイト列 → TextDecoder（stream: true でマルチバイト文字の分断に対応）→ 行分割 → フレーム解析の順。
    const decoder = new TextDecoder();
    let buffer = '';
    let currentEventType: ResponsesSSEEventType | null = null;
    let dataAccumulator = '';

    try {
      while (true) {
        const { done, value } = await readChunk();
        if (done) break;
        chunksReceived += 1;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          // SSE comments (e.g. `:HTTP_STATUS/200` on DashScope-compatible
          // gateways) are non-semantic keep-alives/markers per the W3C SSE
          // spec; skip without perturbing buffered event/data fields.
          // SSE のコメント行（例: DashScope 互換ゲートウェイの `:HTTP_STATUS/200`）は、W3C SSE 仕様上
          // 意味を持たないキープアライブ / 目印である。バッファ中の event / data フィールドを乱さずに読み飛ばす。
          if (line.startsWith(':')) {
            continue;
          }

          if (line.startsWith('event:')) {
            currentEventType = line.slice(6).trim() as ResponsesSSEEventType;
            dataAccumulator = '';
            continue;
          }

          if (line.startsWith('data:')) {
            const dataContent = line.slice(5).replace(/^ /, '');
            if (dataContent === '[DONE]') continue;

            // 【補足】event 行で始まった標準形式なら data を蓄積し、空行で 1 フレームとして処理する。
            // event 行の無いデータだけの形式なら、その行の JSON の type をイベント種別として即座に処理する。
            if (currentEventType) {
              dataAccumulator += (dataAccumulator ? '\n' : '') + dataContent;
            } else {
              try {
                const data = JSON.parse(dataContent) as Record<string, unknown>;
                const eventType = data['type'] as
                  | ResponsesSSEEventType
                  | undefined;
                if (eventType) {
                  const geminiResp = convertParsedFrame(eventType, data);
                  if (geminiResp) {
                    yield geminiResp;
                  }
                }
              } catch (err) {
                if (err instanceof SyntaxError) {
                  debugLogger.debug(
                    `Failed to parse SSE data: ${dataContent.substring(0, 200)}`,
                  );
                } else {
                  throw redactProxyError(err);
                }
              }
            }
            continue;
          }

          if (line.trim() === '' && currentEventType && dataAccumulator) {
            const geminiResp = parseSSEFrame(currentEventType, dataAccumulator);
            if (geminiResp) {
              yield geminiResp;
            }
            currentEventType = null;
            dataAccumulator = '';
          } else if (line.trim() === '') {
            currentEventType = null;
            dataAccumulator = '';
          }
        }
      }

      // A stream can also close with a final `data: ` line that has no
      // trailing newline at all -- distinct from the missing-blank-line
      // case below, since `buffer.split('\n')` never routes an
      // unterminated line through the main per-line loop above. Process
      // it here the same way that loop would, so a connection dropped
      // mid-frame doesn't silently lose the last frame.
      // ストリームは、末尾の改行が全く無い最後の `data: ` 行で閉じることもある — これは下の
      // 「空行が欠けている」ケースとは別物で、`buffer.split('\n')` は終端していない行を上の行単位の
      // メインループに決して渡さないため。ここでそのループと同じように処理し、フレームの途中で
      // 接続が切れても最後のフレームが黙って失われないようにする。
      if (buffer.startsWith('data:')) {
        const dataContent = buffer.slice(5).replace(/^ /, '');
        if (dataContent !== '[DONE]') {
          if (currentEventType) {
            dataAccumulator += (dataAccumulator ? '\n' : '') + dataContent;
          } else {
            try {
              const data = JSON.parse(dataContent) as Record<string, unknown>;
              const eventType = data['type'] as
                | ResponsesSSEEventType
                | undefined;
              if (eventType) {
                const geminiResp = convertParsedFrame(eventType, data);
                if (geminiResp) {
                  yield geminiResp;
                }
              }
            } catch (err) {
              if (err instanceof SyntaxError) {
                debugLogger.debug(
                  `Failed to parse SSE data: ${dataContent.substring(0, 200)}`,
                );
              } else {
                throw redactProxyError(err);
              }
            }
          }
        }
      }

      // The stream can close without a trailing blank line (a proxy that
      // strips trailing whitespace, or an interrupted connection) -- flush
      // any event still buffered so the final `response.completed` event
      // (carrying usageMetadata/finishReason) isn't silently dropped.
      // ストリームが末尾の空行無しで閉じることがある（末尾の空白を取り除くプロキシや、中断された接続）—
      // まだバッファに残っているイベントを吐き出し、最後の `response.completed` イベント
      // （usageMetadata / finishReason を運ぶ）が黙って落とされないようにする。
      if (currentEventType && dataAccumulator) {
        const geminiResp = parseSSEFrame(currentEventType, dataAccumulator);
        if (geminiResp) {
          yield geminiResp;
        }
      }
    } finally {
      // 【補足】正常終了・例外・利用側の早期終了（for await の break）のいずれでも reader をキャンセルして
      // ソケットを解放し、ロックを外す。
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

// 【補足】prompt_cache_key の最大長。超える場合は SHA-256 のハッシュ（16 進）を先頭 64 文字に切って使う
// （同じセッションなら常に同じキーになり、長さ制限も満たす）。
const PROMPT_CACHE_KEY_MAX_LENGTH = 64;

function sanitizePromptCacheKey(key: string): string {
  if (key.length <= PROMPT_CACHE_KEY_MAX_LENGTH) return key;
  return createHash('sha256')
    .update(key)
    .digest('hex')
    .slice(0, PROMPT_CACHE_KEY_MAX_LENGTH);
}

/**
 * Counts `input` items by type for the connect-phase debug log. Metadata only:
 * the log must never carry message text, tool names/arguments, reasoning ids,
 * or encrypted reasoning content (see the sibling convention at
 * `buildReasoningReplayRetry` and issue #11667).
 *
 * 日本語
 * 接続フェーズのデバッグログ用に、`input` アイテムを種類ごとに数える。メタデータのみ: ログには
 * メッセージ本文、ツール名や引数、推論 ID、暗号化された推論内容を決して含めてはならない
 * （`buildReasoningReplayRetry` の兄弟の慣例と issue #11667 を参照）。
 * 【補足】出力例: "message=3,function_call=1,function_call_output=1"。
 */
function summarizeInputItemTypes(items: ResponsesApiInputItem[]): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.type, (counts.get(item.type) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([type, count]) => `${type}=${count}`)
    .join(',');
}

// 【補足】connect() が投げる HTTP エラーに、推論再送の拒否の分類結果を追加した型。
// buildReasoningReplayRetry() がこれを読んで再送用リクエストを組み立てる。
interface ResponsesApiError extends ResponsesHttpError {
  reasoningIdRejection?: ReasoningIdRejection;
  encryptedReasoningRejected?: boolean;
}

// 【補足】ストリームの全チャンクを 1 つのレスポンスに合成する（execute() から呼ばれる）。
// パートは全チャンク分を順に連結し、usageMetadata と finishReason は最後に現れたものを採用する。
// responseId は最初に現れたもの、modelVersion / createTime は先頭チャンクのものを使う。
export function mergeStreamResponses(
  chunks: GenerateContentResponse[],
): GenerateContentResponse {
  if (chunks.length === 0) {
    const empty = new GenerateContentResponse();
    empty.candidates = [];
    return empty;
  }
  if (chunks.length === 1) return chunks[0]!;

  const allParts = chunks.flatMap(
    (c) => c.candidates?.[0]?.content?.parts ?? [],
  );

  const usageChunk = [...chunks].reverse().find((c) => c.usageMetadata);
  const finishChunk = [...chunks]
    .reverse()
    .find((c) => c.candidates?.[0]?.finishReason);
  const finishReason = finishChunk?.candidates?.[0]?.finishReason;

  const merged = new GenerateContentResponse();
  merged.responseId = chunks.find((c) => c.responseId)?.responseId;
  merged.modelVersion = chunks[0]?.modelVersion;
  merged.createTime = chunks[0]?.createTime;
  if (usageChunk?.usageMetadata) {
    merged.usageMetadata = usageChunk.usageMetadata;
  }

  merged.candidates = [
    {
      content: { parts: allParts, role: 'model' as const },
      index: 0,
      safetyRatings: [],
      ...(finishReason ? { finishReason } : {}),
    },
  ];
  return merged;
}
