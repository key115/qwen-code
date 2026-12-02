/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実際に LLM API を呼ぶ ContentGenerator（OpenAI 互換 / Anthropic /
// Gemini / Qwen 等）を包むデコレーター LoggingContentGenerator。リクエスト本体は wrapped に
// 委譲し、その前後で次を行う:
//   - テレメトリ: api_request / api_response / api_error イベント、OpenTelemetry の LLM スパン、
//     リクエストライフサイクル、GenAI 交換記録、コンテキスト使用量スナップショット
//   - 計時: TTFT（最初の可視トークンまでの時間）、生成時間、送出時刻（request-dispatch.ts）
//   - OpenAI 形式のリクエスト / レスポンスのファイル記録（enableOpenAILogging 時、OpenAILogger）
//   - ストリーミング応答の連結（consolidateLlmResponsesForLogging）
// 生成元: packages/core/src/core/contentGenerator.ts（index.js を動的 import して包む）。
// 呼び出し側（llm-chat.ts / client.ts 等）は通常の ContentGenerator として使う。
// 【補足】Java でいう Decorator パターン。implements ContentGenerator で同じインターフェースを持つ。
import { randomUUID } from 'node:crypto';
import { startRequestLifecycle } from '../../telemetry/request-lifecycle.js';
import { startModelInvocationObservation } from '../../telemetry/model-observation.js';
import {
  GenerateContentResponse,
  type Content,
  type EmbedContentParameters,
  type EmbedContentResponse,
  type GenerateContentParameters,
  type GenerateContentResponseUsageMetadata,
  type ContentListUnion,
  type ContentUnion,
  type Part,
  type PartUnion,
  type FinishReason,
} from '@google/genai';
import type OpenAI from 'openai';
import { context, type Context, type Span } from '@opentelemetry/api';
import {
  ApiRequestEvent,
  ApiResponseEvent,
  ApiErrorEvent,
} from '../../telemetry/types.js';
import type { Config } from '../../config/config.js';
import {
  logApiError,
  logApiRequest,
  logApiResponse,
} from '../../telemetry/loggers.js';
import { isInternalPromptId } from '../../utils/internalPromptIds.js';
import {
  subagentIdentityContext,
  subagentNameContext,
} from '../../utils/subagentNameContext.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
  InputModalities,
} from '../contentGenerator.js';
import { OpenAIContentConverter } from '../openaiContentGenerator/converter.js';
import { isDashScopeProvider } from '../openaiContentGenerator/provider/dashscope-detection.js';
import { openaiRequestCaptureContext } from '../openaiContentGenerator/requestCaptureContext.js';
import type { RequestContext } from '../openaiContentGenerator/types.js';
import { OpenAILogger } from '../../utils/openaiLogger.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { runtimeDiagnostics } from '../../utils/runtimeDiagnostics.js';
import {
  getErrorMessage,
  getErrorStatus,
  getErrorType,
  isAbortError,
} from '../../utils/errors.js';
import {
  endLLMRequestSpan,
  areSensitiveSpanAttributesEnabled,
  isTelemetrySdkInitialized,
} from '../../telemetry/index.js';
import { startLLMRequestSpanWithContext } from '../../telemetry/session-tracing.js';
import type { ContextUsageV1 } from '../../telemetry/context-usage.js';
import { createContextUsageSnapshot } from './context-usage-snapshot.js';
import { getSessionIdFromContext } from '../../telemetry/session-context.js';
import {
  API_CALL_ABORTED_SPAN_STATUS_MESSAGE,
  API_CALL_FAILED_SPAN_STATUS_MESSAGE,
} from '../../telemetry/tracer.js';
import { hasUserVisibleContent } from './streamContentDetection.js';
import { observeRequestDispatch } from './request-dispatch.js';
import {
  retryContext,
  type RetryAttemptContext,
} from '../../utils/retryContext.js';
import {
  resolveGenAiOperationName,
  resolveGenAiOutputType,
  resolveGenAiProviderName,
} from '../../telemetry/gen-ai-provider.js';
import { getGenAiUsageProvenance } from '../../telemetry/gen-ai-usage.js';
import {
  createGenAiExchange,
  type GenAiExchangeController,
} from '../../telemetry/gen-ai-request.js';
import { DEFAULT_TOKEN_LIMIT } from '../tokenLimits.js';

/**
 * Phase 4b — read the active retry context once, default attempt to 1 when
 * absent (warmup/side-queries/direct calls). Returns the fields in the exact
 * shape consumed by `endLLMRequestSpan` so callers can spread the result.
 *
 * Called in the SYNCHRONOUS PRELUDE of `generateContent` / `generateContentStream`
 * — before the first await — because the streaming path returns an
 * AsyncGenerator that's iterated AFTER `retryWithBackoff` has resolved and
 * the ALS frame has exited. The closure carries this snapshot to all later
 * endLLMRequestSpan callsites (success / error / idle-timeout / abort).
 *
 * 日本語
 * Phase 4b — 有効なリトライコンテキストを一度だけ読む。無い場合（ウォームアップ / 副次クエリ /
 * 直接呼び出し）は attempt を 1 とする。`endLLMRequestSpan` が受け取る形そのままでフィールドを
 * 返すので、呼び出し側は結果をスプレッドで渡せる。
 *
 * `generateContent` / `generateContentStream` の *同期的な前段*（最初の await より前）で
 * 呼ばれる。ストリーミング経路は AsyncGenerator を返し、それは `retryWithBackoff` が解決して
 * ALS（AsyncLocalStorage）のフレームを抜けた *後に* 反復されるためである。クロージャがこの
 * スナップショットを、後のすべての endLLMRequestSpan 呼び出し箇所（成功 / エラー /
 * アイドルタイムアウト / 中断）へ運ぶ。
 */
function snapshotRetryMetadata(): {
  attempt: number;
  requestSetupMs?: number;
  retryTotalDelayMs?: number;
} {
  const ctx: RetryAttemptContext | undefined = retryContext.getStore();
  return {
    attempt: ctx?.attempt ?? 1,
    requestSetupMs: ctx?.requestSetupMs,
    retryTotalDelayMs: ctx?.retryTotalDelayMs,
  };
}

function withStreamContext<T>(scopedContext: Context, run: () => T): T {
  // Dispatch timing is settled before iteration. Clear the consumer's
  // observer so later retries stay scoped to this stream.
  // 送出時刻は反復開始前に確定している。利用側のオブザーバーをクリアし、
  // 後のリトライがこのストリームの範囲に留まるようにする。
  // 【補足】context.with は OpenTelemetry の「現在のコンテキスト（スパン等）」を
  // 指定したものに切り替えて run を実行する。
  return context.with(scopedContext, () =>
    observeRequestDispatch(undefined, run),
  );
}

function bindAsyncGeneratorToContext<TYield, TReturn, TNext>(
  stream: AsyncGenerator<TYield, TReturn, TNext>,
  scopedContext: Context,
): AsyncGenerator<TYield, TReturn, TNext> {
  // An async generator starts executing on next(), after context.with() around
  // its construction has already returned. Bind every protocol operation so
  // provider iteration and wrapper-side telemetry retain the request context.
  // async generator は next() で初めて実行を始めるが、その時点では生成時に囲んだ
  // context.with() は既に戻っている。プロトコルの各操作（next / return / throw）を
  // すべて束縛し、プロバイダー側の反復とラッパー側のテレメトリがリクエストの
  // コンテキストを保持するようにする。
  // 【補足】AsyncGenerator インターフェースを手書きで実装したオブジェクトを返している。
  // `[Symbol.asyncIterator]` を持つので `for await ... of` でそのまま回せる。
  return {
    next: (...args: [] | [TNext]) =>
      withStreamContext(scopedContext, () => stream.next(...args)),
    return: (value: TReturn | PromiseLike<TReturn>) =>
      withStreamContext(scopedContext, () => stream.return(value)),
    throw: (error: unknown) =>
      withStreamContext(scopedContext, () => stream.throw(error)),
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

// 【補足】usageMetadata（トークン使用量）をスパン属性用の形に変換する。
// キャッシュ入力トークンが「プロバイダーが報告したか」の出所情報（provenance）も含める。
function usageSpanMetadata(
  usage: GenerateContentResponseUsageMetadata | undefined,
) {
  const provenance = getGenAiUsageProvenance(usage);
  return {
    inputTokens: usage?.promptTokenCount,
    outputTokens: usage?.candidatesTokenCount,
    cachedInputTokens: usage?.cachedContentTokenCount,
    cachedInputTokensReported:
      provenance?.cachedInputTokensReported ??
      usage?.cachedContentTokenCount !== undefined,
    cacheCreationInputTokens: provenance?.cacheCreationInputTokens,
  };
}

// 【補足】全候補（candidates）の終了理由（finishReason）を候補 index 順に並べて返す。
// `(entry): entry is {...}` はユーザー定義型ガードで、filter 後の配列の型を絞り込む。
function orderedFinishReasons(
  response: GenerateContentResponse,
): string[] | undefined {
  const reasons = (response.candidates ?? [])
    .map((candidate, position) => ({
      index: candidate.index ?? position,
      reason: candidate.finishReason
        ? String(candidate.finishReason)
        : undefined,
    }))
    .filter(
      (entry): entry is { index: number; reason: string } =>
        entry.reason !== undefined,
    )
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.reason);
  return reasons.length > 0 ? reasons : undefined;
}

const debugLogger = createDebugLogger('LOGGING_CONTENT_GENERATOR');

// 【補足】スパンに載せる応答テキストの最大長と、切り詰め時の接尾辞。
const MAX_RESPONSE_TEXT_LENGTH = 4096;
const RESPONSE_TEXT_TRUNCATION_SUFFIX = '...[truncated]';

/**
 * A decorator that wraps a ContentGenerator to add logging to API calls.
 * （ContentGenerator を包み、API 呼び出しにログ記録を追加するデコレーター。）
 */
export class LoggingContentGenerator implements ContentGenerator {
  private openaiLogger?: OpenAILogger;
  private schemaCompliance?: 'auto' | 'openapi_30';
  private modalities?: InputModalities;
  private splitToolMedia?: boolean;
  private toolResultContentFormat?: ContentGeneratorConfig['toolResultContentFormat'];
  private readonly generatorAuthType: ContentGeneratorConfig['authType'];
  private readonly genAiProviderName: string;
  private readonly genAiOperationName: 'chat' | 'generate_content';

  constructor(
    private readonly wrapped: ContentGenerator,
    private readonly config: Config,
    private readonly generatorConfig: ContentGeneratorConfig,
  ) {
    this.modalities = generatorConfig.modalities;
    this.splitToolMedia = generatorConfig.splitToolMedia;
    this.toolResultContentFormat = generatorConfig.toolResultContentFormat;
    this.generatorAuthType = generatorConfig.authType;
    this.genAiProviderName = resolveGenAiProviderName(
      generatorConfig,
      process.env['DASHSCOPE_PROXY_BASE_URL'],
    );
    this.genAiOperationName = resolveGenAiOperationName(
      generatorConfig.authType,
    );

    // Extract fields needed for initialization from passed config
    // (config.getContentGeneratorConfig() may not be available yet during refreshAuth)
    // 初期化に必要な項目は、渡された設定から取り出す
    // （refreshAuth の最中は config.getContentGeneratorConfig() がまだ使えないことがある）
    if (generatorConfig.enableOpenAILogging) {
      this.openaiLogger = new OpenAILogger(
        generatorConfig.openAILoggingDir,
        config.getWorkingDir(),
      );
      this.schemaCompliance = generatorConfig.schemaCompliance;
    }
  }

  getWrapped(): ContentGenerator {
    return this.wrapped;
  }

  // 【補足】コンテキスト使用量スナップショット（context-usage-snapshot.ts）を作る。
  // 内部用プロンプト（圧縮・要約などの副次リクエスト）やテレメトリ SDK 未初期化時は省略。
  // 推定に失敗してもリクエスト本体を妨げないよう、例外は警告ログにして undefined を返す。
  private snapshotContextUsage(
    request: GenerateContentParameters,
    isInternal: boolean,
  ): ContextUsageV1 | undefined {
    if (isInternal || !isTelemetrySdkInitialized()) return undefined;
    try {
      return createContextUsageSnapshot(
        request,
        this.config,
        this.generatorConfig.contextWindowSize ?? DEFAULT_TOKEN_LIMIT,
      );
    } catch (error) {
      debugLogger.warn(
        `Failed to snapshot context usage: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  // 【補足】api_request テレメトリイベントを記録する。プロンプト本文はユーザーが
  // プロンプトのログ記録を許可している（getTelemetryLogPromptsEnabled）場合のみ含める。
  private logApiRequest(
    executionId: string,
    contents: Content[],
    model: string,
    promptId: string,
    sessionId: string,
  ): void {
    const requestText = this.config.getTelemetryLogPromptsEnabled()
      ? JSON.stringify(contents)
      : undefined;
    logApiRequest(
      this.config,
      new ApiRequestEvent(
        model,
        promptId,
        requestText,
        subagentNameContext.getStore(),
        executionId,
      ),
      sessionId,
    );
  }

  private _logApiResponse(
    executionId: string,
    responseId: string,
    durationMs: number,
    model: string,
    prompt_id: string,
    sessionId: string,
    usageMetadata?: GenerateContentResponseUsageMetadata,
    responseText?: string,
    ttftMs?: number,
    generationMs?: number,
    firstVisibleOffsetMs?: number,
  ): void {
    const identity = subagentIdentityContext.getStore();
    logApiResponse(
      this.config,
      new ApiResponseEvent(
        responseId,
        model,
        durationMs,
        prompt_id,
        this.generatorAuthType,
        usageMetadata,
        this.config.getTelemetryLogPromptsEnabled() ? responseText : undefined,
        subagentNameContext.getStore(),
        ttftMs,
        executionId,
        generationMs,
        firstVisibleOffsetMs,
      ),
      sessionId,
      identity
        ? {
            id: identity.id,
            type: identity.type,
            taskName: identity.taskName,
          }
        : undefined,
    );
  }

  // 【補足】api_error イベントを記録する。応答 ID は SDK のエラーオブジェクトの
  // requestID（OpenAI SDK）/ request_id を優先し、無ければ引数の responseId を使う。
  private _logApiError(
    executionId: string,
    responseId: string | undefined,
    durationMs: number,
    error: unknown,
    model: string,
    prompt_id: string,
    sessionId: string,
  ): void {
    const errorMessage = getErrorMessage(error);
    const errorType = getErrorType(error);
    const errorResponseId =
      (error as { requestID?: string; request_id?: string })?.requestID ||
      (error as { requestID?: string; request_id?: string })?.request_id ||
      responseId;
    const errorStatus = getErrorStatus(error);

    const identity = subagentIdentityContext.getStore();
    logApiError(
      this.config,
      new ApiErrorEvent({
        executionId,
        responseId: errorResponseId,
        model,
        durationMs,
        promptId: prompt_id,
        authType: this.generatorAuthType,
        errorMessage,
        errorType,
        statusCode: errorStatus,
        subagentName: subagentNameContext.getStore(),
      }),
      sessionId,
      identity
        ? {
            id: identity.id,
            type: identity.type,
            taskName: identity.taskName,
          }
        : undefined,
    );
  }

  private safelyLogApiError(
    executionId: string,
    responseId: string | undefined,
    durationMs: number,
    error: unknown,
    model: string,
    prompt_id: string,
    sessionId: string,
    abortSignal?: AbortSignal,
  ): void {
    // A user cancel is not an API error, so skip the api_error event entirely —
    // the span already records the cancellation through its aborted status, so
    // the signal isn't lost. Without this gate a user cancel is emitted as a
    // `qwen-code.api_error` event with error_type `APIUserAbortError`, which is
    // exactly what #8356 reported; `isAbortError` gating the debug log alone
    // does not cover this separate telemetry path.
    // ユーザーによるキャンセルは API エラーではないので、api_error イベントは丸ごとスキップする —
    // スパンが中断ステータスでキャンセルを記録済みなので、情報は失われない。このゲートが
    // ないと、ユーザーキャンセルが error_type `APIUserAbortError` の `qwen-code.api_error`
    // イベントとして出てしまう。これがまさに #8356 で報告された問題で、デバッグログ側を
    // `isAbortError` でゲートするだけでは、この別系統のテレメトリ経路はカバーできない。
    // 【補足】safely* 系メソッドは、ログ記録自体の失敗が本来の API 呼び出し結果を
    // 壊さないよう、例外を握りつぶして警告に変えるラッパー。
    if (abortSignal?.aborted && isAbortError(error)) {
      return;
    }
    try {
      this._logApiError(
        executionId,
        responseId,
        durationMs,
        error,
        model,
        prompt_id,
        sessionId,
      );
    } catch (loggingError) {
      debugLogger.warn('Failed to log API error:', loggingError);
    }
  }

  private safelyLogApiResponse(
    executionId: string,
    responseId: string,
    durationMs: number,
    model: string,
    prompt_id: string,
    sessionId: string,
    usageMetadata?: GenerateContentResponseUsageMetadata,
    responseText?: string,
    ttftMs?: number,
    generationMs?: number,
    firstVisibleOffsetMs?: number,
  ): void {
    try {
      this._logApiResponse(
        executionId,
        responseId,
        durationMs,
        model,
        prompt_id,
        sessionId,
        usageMetadata,
        responseText,
        ttftMs,
        generationMs,
        firstVisibleOffsetMs,
      );
    } catch (loggingError) {
      debugLogger.warn('Failed to log API response:', loggingError);
    }
  }

  // 【補足】非ストリーミングの生成。処理の流れ:
  //   1. 同期前段でリトライ情報・コンテキスト使用量をスナップショットし、LLM スパンを開始
  //   2. 観測（observation）・ライフサイクル・OpenAI リクエスト捕捉セッションを開始
  //   3. 中断シグナルを監視し、「応答完了前に中断されたか」を記録
  //   4. スパンのコンテキスト内で api_request を記録 → wrapped.generateContent を実行
  //   5. 成功時: 応答ログ・OpenAI 形式ログを記録し、スパンを成功（または cancelled）で終了
  //   6. 失敗時: スパンを先に終了してからエラーログを記録し、例外を再スロー
  //   7. finally で abort リスナーを外す
  async generateContent(
    req: GenerateContentParameters,
    userPromptId: string,
  ): Promise<GenerateContentResponse> {
    // Phase 4b — snapshot retry context in the synchronous prelude BEFORE any
    // await. ALS frame from `retryWithBackoff` is guaranteed to be active here.
    // Phase 4b — どの await よりも *前の* 同期前段でリトライコンテキストをスナップショットする。
    // ここでは `retryWithBackoff` の ALS フレームが確実に有効である。
    const executionId = randomUUID();
    const retrySnapshot = snapshotRetryMetadata();
    const isInternal = isInternalPromptId(userPromptId);
    const contextUsage = this.snapshotContextUsage(req, isInternal);

    const ownerSessionId = this.config.getSessionId();
    const ownerUserId = this.config.getTelemetryUserId();
    const { span: llmSpan, context: llmContext } =
      startLLMRequestSpanWithContext(req.model, userPromptId, {
        operationName: this.genAiOperationName,
        providerName: this.genAiProviderName,
        outputType: resolveGenAiOutputType(this.generatorAuthType, req.config),
        sessionId: ownerSessionId,
        userId: ownerUserId,
        contextUsage,
      });
    const requestSessionId =
      getSessionIdFromContext(llmContext) ?? ownerSessionId;
    // Capture span context so the API call and logging activate it via
    // context.with(). Without this, nested OTel spans (HTTP instrumentation,
    // log-bridge spans) parent to session root instead of llm_request.
    // スパンのコンテキストを保持し、API 呼び出しとログ記録で context.with() により有効化する。
    // これがないと、入れ子の OTel スパン（HTTP 計装、ログブリッジのスパン）の親が
    // llm_request ではなくセッションのルートになってしまう。
    const exchange = createGenAiExchange(llmContext, llmSpan, {
      captureContent:
        !isInternal && this.shouldCollectSensitiveSpanAttributes(),
      sensitiveAttributeMaxLength:
        this.config.getTelemetrySensitiveSpanAttributeMaxLength(),
    });
    const spanContext = exchange.context;

    const startTime = Date.now();
    const observation = startModelInvocationObservation({
      sessionId: ownerSessionId,
      executionId,
      model: req.model,
      authType: this.generatorAuthType,
      startedAt: startTime,
      retryAttempt: retrySnapshot.attempt,
    });
    const session = this.startCaptureSession();
    const lifecycle = startRequestLifecycle(
      this.config,
      executionId,
      userPromptId,
      req.model,
    );
    // 【補足】応答が返る前にユーザーが中断（ESC 等）したかを追跡するフラグ。
    // SDK によっては中断後も応答を返すことがあるため、その場合は成功ではなく
    // 'cancelled' として扱い、api_response ログも出さない。
    let responseCompleted = false;
    let abortedBeforeResponseCompletion =
      req.config?.abortSignal?.aborted ?? false;
    const markResponseAborted = () => {
      if (!responseCompleted) abortedBeforeResponseCompletion = true;
    };
    req.config?.abortSignal?.addEventListener('abort', markResponseAborted, {
      once: true,
    });
    try {
      runtimeDiagnostics.recordGenerateContentRequest(req, {
        stream: false,
        source: 'generateContent',
      });
      const response = await context.with(spanContext, async () => {
        if (!isInternal) {
          this.logApiRequest(
            executionId,
            this.toContents(req.contents),
            req.model,
            userPromptId,
            requestSessionId,
          );
        }
        // A nested call must not report dispatch to the enclosing stream.
        // 入れ子の呼び出しが、外側のストリームに送出を報告してはならない。
        // 【補足】observeRequestDispatch(undefined, ...) で送出通知のコールバックを無効化している。
        const result = await session.wrap(() =>
          observeRequestDispatch(undefined, () =>
            this.wrapped.generateContent(req, userPromptId),
          ),
        );
        responseCompleted = true;
        observation?.update(result.usageMetadata, result.modelVersion);
        observation?.finish(
          abortedBeforeResponseCompletion ? 'cancelled' : 'success',
        );
        lifecycle.finish(
          abortedBeforeResponseCompletion ? 'cancelled' : 'success',
        );
        const durationMs = Date.now() - startTime;
        const responseText = isInternal
          ? undefined
          : this.extractResponseText(result, MAX_RESPONSE_TEXT_LENGTH);
        if (!abortedBeforeResponseCompletion) {
          this.safelyLogApiResponse(
            executionId,
            result.responseId ?? '',
            durationMs,
            result.modelVersion || req.model,
            userPromptId,
            requestSessionId,
            result.usageMetadata,
            responseText,
          );
          try {
            await this.safelyLogOpenAIInteraction(
              await session.resolve(req),
              result,
              undefined,
              userPromptId,
            );
          } catch (loggingError) {
            debugLogger.warn('Failed to log OpenAI interaction:', loggingError);
          }
        }
        return result;
      });
      const cancelled = abortedBeforeResponseCompletion;
      const observedFinishReasons = exchange.controller.finalize(!cancelled);
      endLLMRequestSpan(llmSpan, {
        success: !cancelled,
        cancelled,
        ...usageSpanMetadata(response.usageMetadata),
        durationMs: Date.now() - startTime,
        responseId: response.responseId || undefined,
        responseModel: response.modelVersion || undefined,
        finishReasons: observedFinishReasons ?? orderedFinishReasons(response),
        thoughtsTokenCount: response.usageMetadata?.thoughtsTokenCount,
        subagentName: subagentNameContext.getStore() || undefined,
        error: cancelled ? API_CALL_ABORTED_SPAN_STATUS_MESSAGE : undefined,
        ...retrySnapshot,
        config: this.config,
      });
      return response;
    } catch (error) {
      const durationMs = Date.now() - startTime;
      const observedFinishReasons = exchange.controller.finalize(false);
      // End the span BEFORE the (potentially-throwing) logging block, so a
      // logging-side rejection cannot prevent span finalization. Mirrors the
      // streaming path order. A caller-driven abort is a cancellation, while
      // a real upstream failure that merely races an abort remains an error.
      // 例外を投げうるログ記録ブロックより *前に* スパンを終了させ、ログ側の reject が
      // スパンの確定を妨げないようにする。ストリーミング経路と同じ順序。呼び出し側起因の
      // 中断はキャンセル扱いだが、中断とたまたま競合しただけの本物の上流障害はエラーのまま。
      const cancelled =
        (req.config?.abortSignal?.aborted ?? false) && isAbortError(error);
      lifecycle.finish(cancelled ? 'cancelled' : 'error');
      observation?.finish(cancelled ? 'cancelled' : 'error', error);
      endLLMRequestSpan(llmSpan, {
        success: false,
        cancelled,
        durationMs,
        error: cancelled
          ? API_CALL_ABORTED_SPAN_STATUS_MESSAGE
          : API_CALL_FAILED_SPAN_STATUS_MESSAGE,
        errorType: cancelled ? undefined : getErrorType(error),
        errorStatusCode: cancelled ? undefined : getErrorStatus(error),
        finishReasons: observedFinishReasons,
        subagentName: subagentNameContext.getStore() || undefined,
        ...retrySnapshot,
        config: this.config,
      });
      await context.with(spanContext, async () => {
        this.safelyLogApiError(
          executionId,
          '',
          durationMs,
          error,
          req.model,
          userPromptId,
          requestSessionId,
          req.config?.abortSignal,
        );
        try {
          await this.safelyLogOpenAIInteraction(
            await session.resolve(req),
            undefined,
            error,
            userPromptId,
          );
        } catch (loggingError) {
          debugLogger.warn('Failed to log OpenAI interaction:', loggingError);
        }
      });
      throw error;
    } finally {
      req.config?.abortSignal?.removeEventListener(
        'abort',
        markResponseAborted,
      );
    }
  }

  // 【補足】ストリーミング生成。generateContent と同様の前処理の後、
  //   1. wrapped.generateContentStream を呼んでストリーム（AsyncGenerator）を得る。
  //      その際 observeRequestDispatch で「実際の送出時刻」を記録する（TTFT の起点）
  //   2. ストリーム取得に失敗したら、その場でエラーを記録してスパンを終了し再スロー
  //   3. 成功したら loggingStreamWrapper（各チャンクを観測しつつ素通しする）で包み、
  //      さらに bindAsyncGeneratorToContext でスパンのコンテキストを束縛する
  //   4. 呼び出し側へ返すのは next / return / throw を手書きしたジェネレーターで、
  //      一度も反復されないまま return / throw された場合にも元ストリームを確実に閉じ、
  //      ライフサイクル / 観測を正しい状態（interrupted / cancelled / error）で終了させる
  // スパンの終了（成功・エラー・中断）はストリームの消費が終わった時点で loggingStreamWrapper が行う。
  async generateContentStream(
    req: GenerateContentParameters,
    userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    // Phase 4b — snapshot retry context in the synchronous prelude. This is
    // the only point where the ALS frame from `retryWithBackoff` is guaranteed
    // to be active for the streaming path: once this function returns the
    // AsyncGenerator, the caller iterates AFTER `retryWithBackoff` has
    // resolved and the frame has exited. Threaded as a parameter to
    // loggingStreamWrapper so its closure carries the snapshot to all later
    // endLLMRequestSpan callsites (success / error / idle-timeout / abort).
    // Phase 4b — 同期前段でリトライコンテキストをスナップショットする。ストリーミング経路で
    // `retryWithBackoff` の ALS フレームが確実に有効なのはここだけである: この関数が
    // AsyncGenerator を返した後、呼び出し側は `retryWithBackoff` が解決してフレームを抜けた
    // *後に* 反復する。loggingStreamWrapper に引数として渡し、そのクロージャがスナップショットを
    // 後のすべての endLLMRequestSpan 呼び出し箇所（成功 / エラー / アイドルタイムアウト / 中断）へ運ぶ。
    const executionId = randomUUID();
    const retrySnapshot = snapshotRetryMetadata();
    const isInternal = isInternalPromptId(userPromptId);
    const contextUsage = this.snapshotContextUsage(req, isInternal);

    const ownerSessionId = this.config.getSessionId();
    const ownerUserId = this.config.getTelemetryUserId();
    const { span: llmSpan, context: llmContext } =
      startLLMRequestSpanWithContext(req.model, userPromptId, {
        operationName: this.genAiOperationName,
        providerName: this.genAiProviderName,
        outputType: resolveGenAiOutputType(this.generatorAuthType, req.config),
        sessionId: ownerSessionId,
        userId: ownerUserId,
        contextUsage,
      });
    const requestSessionId =
      getSessionIdFromContext(llmContext) ?? ownerSessionId;
    try {
      llmSpan.setAttribute('gen_ai.request.stream', true);
    } catch {
      /* best-effort */
      /* ベストエフォート（失敗しても無視する） */
    }

    // Capture the span context so the stream wrapper can activate it
    // during iteration — not just during generator creation.
    // スパンのコンテキストを保持し、ジェネレーター作成時だけでなく反復中にも
    // ストリームラッパーがそれを有効化できるようにする。
    const exchange = createGenAiExchange(llmContext, llmSpan, {
      captureContent:
        !isInternal && this.shouldCollectSensitiveSpanAttributes(),
      sensitiveAttributeMaxLength:
        this.config.getTelemetrySensitiveSpanAttributeMaxLength(),
    });
    const spanContext = exchange.context;

    const startTime = Date.now();
    const observation = startModelInvocationObservation({
      sessionId: ownerSessionId,
      executionId,
      model: req.model,
      authType: this.generatorAuthType,
      startedAt: startTime,
      retryAttempt: retrySnapshot.attempt,
    });
    const session = this.startCaptureSession();
    const lifecycle = startRequestLifecycle(
      this.config,
      executionId,
      userPromptId,
      req.model,
    );

    let streamRequest: {
      stream: AsyncGenerator<GenerateContentResponse>;
      requestIssuedAtMs: number;
      dispatchedAt: number;
    };
    try {
      runtimeDiagnostics.recordGenerateContentRequest(req, {
        stream: true,
        source: 'generateContentStream',
      });
      streamRequest = await context.with(spanContext, async () => {
        if (!isInternal) {
          this.logApiRequest(
            executionId,
            this.toContents(req.contents),
            req.model,
            userPromptId,
            requestSessionId,
          );
        }
        // 【補足】requestIssuedAtMs（高精度の単調時計 performance.now()）と dispatchedAt
        // （実時刻 Date.now()）を、プロバイダーが markRequestDispatched() を呼んだ瞬間の値で
        // 上書きする。最初の 1 回だけ採用（リトライ等で複数回呼ばれても先頭を保持）。
        // プロバイダーが通知しない場合は、呼び出し開始時刻 / startTime がそのまま使われる。
        return session.wrap(async () => {
          let requestIssuedAtMs = performance.now();
          let dispatchedAt: number | undefined;
          const stream = await observeRequestDispatch(
            () => {
              if (dispatchedAt !== undefined) return;
              dispatchedAt = Date.now();
              requestIssuedAtMs = performance.now();
            },
            () => this.wrapped.generateContentStream(req, userPromptId),
          );
          return {
            stream,
            requestIssuedAtMs,
            dispatchedAt: dispatchedAt ?? startTime,
          };
        });
      });
    } catch (error) {
      const durationMs = Date.now() - startTime;
      const observedFinishReasons = exchange.controller.finalize(false);
      context.with(spanContext, () =>
        this.safelyLogApiError(
          executionId,
          '',
          durationMs,
          error,
          req.model,
          userPromptId,
          requestSessionId,
          req.config?.abortSignal,
        ),
      );
      const cancelled =
        (req.config?.abortSignal?.aborted ?? false) && isAbortError(error);
      lifecycle.finish(cancelled ? 'cancelled' : 'error');
      observation?.finish(cancelled ? 'cancelled' : 'error', error);
      endLLMRequestSpan(llmSpan, {
        success: false,
        cancelled,
        durationMs,
        error: cancelled
          ? API_CALL_ABORTED_SPAN_STATUS_MESSAGE
          : API_CALL_FAILED_SPAN_STATUS_MESSAGE,
        errorType: cancelled ? undefined : getErrorType(error),
        errorStatusCode: cancelled ? undefined : getErrorStatus(error),
        finishReasons: observedFinishReasons,
        subagentName: subagentNameContext.getStore() || undefined,
        ...retrySnapshot,
        config: this.config,
      });
      try {
        await this.safelyLogOpenAIInteraction(
          await session.resolve(req),
          undefined,
          error,
          userPromptId,
        );
      } catch (loggingError) {
        debugLogger.warn('Failed to log OpenAI interaction:', loggingError);
      }
      throw error;
    }
    const { stream, requestIssuedAtMs, dispatchedAt } = streamRequest;
    observation?.touchStream();

    const openaiRequestPromise = this.openaiLogger
      ? session.resolve(req).catch((loggingError: unknown) => {
          debugLogger.warn('Failed to resolve OpenAI request:', loggingError);
          return undefined;
        })
      : undefined;

    const wrapped = bindAsyncGeneratorToContext(
      this.loggingStreamWrapper(
        executionId,
        lifecycle,
        stream,
        startTime,
        dispatchedAt,
        requestIssuedAtMs,
        userPromptId,
        req.model,
        requestSessionId,
        openaiRequestPromise,
        llmSpan,
        req.config?.abortSignal,
        retrySnapshot,
        exchange.controller,
        observation,
      ),
      spanContext,
    );
    // 【補足】iterated: 呼び出し側が一度でも next() したか。一度も反復していないと
    // loggingStreamWrapper（async generator）の本体は開始されておらず、wrapped.return() では
    // 元のプロバイダーストリームが閉じられない。そのため未反復時は元ストリームを直接 return して
    // HTTP 接続などのリソースを解放する。
    let iterated = false;
    const result: AsyncGenerator<GenerateContentResponse> = {
      next: (...args: [] | [unknown]) => {
        iterated = true;
        return wrapped.next(...args);
      },
      return: async (value) => {
        try {
          if (!iterated)
            await withStreamContext(spanContext, () => stream.return(value));
          return await wrapped.return(value);
        } catch (error) {
          lifecycle.finish('error');
          observation?.finish('error', error);
          throw error;
        } finally {
          lifecycle.finish(
            req.config?.abortSignal?.aborted ? 'cancelled' : 'interrupted',
          );
          observation?.finish(
            req.config?.abortSignal?.aborted ? 'cancelled' : 'interrupted',
          );
        }
      },
      throw: async (error) => {
        try {
          if (!iterated) {
            await withStreamContext(spanContext, () =>
              stream.return(undefined),
            );
          }
          return await wrapped.throw(error);
        } catch (actualError) {
          observation?.finish(
            req.config?.abortSignal?.aborted && isAbortError(actualError)
              ? 'cancelled'
              : 'error',
            actualError,
          );
          lifecycle.finish(
            req.config?.abortSignal?.aborted && isAbortError(actualError)
              ? 'cancelled'
              : 'error',
          );
          throw actualError;
        } finally {
          observation?.finish(
            req.config?.abortSignal?.aborted && isAbortError(error)
              ? 'cancelled'
              : 'error',
            error,
          );
          lifecycle.finish(
            req.config?.abortSignal?.aborted && isAbortError(error)
              ? 'cancelled'
              : 'error',
          );
        }
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    return result;
  }

  // 【補足】OpenAI 形式ログ用の「実際に送られたリクエスト」を捕捉するセッション。
  // - wrap(fn): openaiRequestCaptureContext（AsyncLocalStorage）にコールバックを設定して fn を
  //   実行する。OpenAI パイプラインがリクエストを組み立てるとコールバック経由で captured に入る。
  // - resolve(req): 捕捉済みならそれを、無ければ buildOpenAIRequestForLogging で再構築したものを返す。
  // OpenAI ログが無効なら何もしない（捕捉もしない）。
  private startCaptureSession(): {
    wrap: <T>(fn: () => Promise<T>) => Promise<T>;
    resolve: (
      req: GenerateContentParameters,
    ) => Promise<OpenAI.Chat.ChatCompletionCreateParams | undefined>;
  } {
    let captured: OpenAI.Chat.ChatCompletionCreateParams | undefined;
    const skipCapture = !this.openaiLogger;
    return {
      wrap: <T>(fn: () => Promise<T>): Promise<T> =>
        skipCapture
          ? fn()
          : openaiRequestCaptureContext.run((built) => {
              captured = built;
            }, fn),
      resolve: async (req) =>
        this.openaiLogger
          ? (captured ?? (await this.buildOpenAIRequestForLogging(req)))
          : undefined,
    };
  }

  // 【補足】プロバイダーのストリームを素通ししながら観測するラッパー（`async *` は
  // 非同期ジェネレーター関数。`yield` で 1 チャンクずつ呼び出し側へ渡す）。
  // 各チャンクで: 最初のチャンク到着時間（time_to_first_chunk）、最初の応答 ID / モデル版、
  // usageMetadata、finishReason、TTFT / 生成時間を記録し、アイドルタイマーをリセットする。
  // 正常終了時は応答を連結して api_response と OpenAI ログを、例外時は api_error を記録し、
  // finally で（タイムアウト済みでなければ）LLM スパンを終了する。
  private async *loggingStreamWrapper(
    executionId: string,
    lifecycle: ReturnType<typeof startRequestLifecycle>,
    stream: AsyncGenerator<GenerateContentResponse>,
    startTime: number,
    dispatchedAt: number,
    requestIssuedAtMs: number,
    userPromptId: string,
    model: string,
    sessionId: string,
    openaiRequestPromise?: Promise<
      OpenAI.Chat.ChatCompletionCreateParams | undefined
    >,
    span?: Span,
    abortSignal?: AbortSignal,
    // Phase 4b — snapshot of retry context captured BEFORE the stream wrapper
    // returned, when the ALS frame from `retryWithBackoff` was still active.
    // Closure-carried to every endLLMRequestSpan callsite below so the
    // idle-timeout `setTimeout` callback sees the same values as the
    // entry-time read.
    // Phase 4b — ストリームラッパーが返る *前*、`retryWithBackoff` の ALS フレームがまだ
    // 有効だったときに取得したリトライコンテキストのスナップショット。下のすべての
    // endLLMRequestSpan 呼び出し箇所へクロージャで運ばれるので、アイドルタイムアウトの
    // `setTimeout` コールバックも開始時の読み取りと同じ値を見る。
    // 【補足】`ReturnType<typeof f>` は関数 f の戻り値型を取り出すユーティリティ型。
    retrySnapshot?: ReturnType<typeof snapshotRetryMetadata>,
    exchangeController?: GenAiExchangeController,
    observation?: ReturnType<typeof startModelInvocationObservation>,
  ): AsyncGenerator<GenerateContentResponse> {
    const isInternal = isInternalPromptId(userPromptId);
    // Skip collecting full responses for internal prompts to avoid memory
    // overhead, unless OpenAI file logging needs them.
    // 内部用プロンプトでは、OpenAI ファイルログが必要としない限り、メモリ負荷を避けるため
    // 完全な応答の収集をスキップする。
    const shouldCollectResponses = !isInternal || !!this.openaiLogger;
    const responses: GenerateContentResponse[] = [];
    let lastResponseForLogging: GenerateContentResponse | undefined;

    // Track first-seen IDs so _logApiResponse/_logApiError have accurate
    // values even when we skip collecting full responses for internal prompts.
    // 最初に見た ID を記録し、内部用プロンプトで完全な応答の収集を省いた場合でも
    // _logApiResponse / _logApiError が正確な値を持てるようにする。
    let firstResponseId = '';
    let firstModelVersion = '';
    let lastResponse: GenerateContentResponse | undefined;
    let lastUsageMetadata: GenerateContentResponseUsageMetadata | undefined;
    // 【補足】プロバイダーによっては、yield 済みの最後のチャンクに usageMetadata を後から
    // 書き足すことがある【推測】。そのため終了時点で最後のチャンクを見直して最新値を拾う。
    const refreshLateUsageMetadata = () => {
      if (lastResponse?.usageMetadata) {
        lastUsageMetadata = lastResponse.usageMetadata;
      }
    };
    let errorOccurred = false;
    let streamCompleted = false;
    let abortedBeforeStreamCompletion = abortSignal?.aborted ?? false;
    const markStreamAborted = () => {
      if (!streamCompleted) abortedBeforeStreamCompletion = true;
    };
    abortSignal?.addEventListener('abort', markStreamAborted, { once: true });
    const finishReasons = new Map<number, string>();
    let lastError: unknown;
    const subagentName = subagentNameContext.getStore();

    // Internal first-visible-output timing: wall-clock from the provider's
    // first request dispatch (startTime when the provider reports none) to
    // the first chunk containing user-visible content, so request building
    // is not counted. This is distinct from the standard first-chunk timer
    // above.
    // Method-local closure variable — NEVER an instance field — because
    // LoggingContentGenerator is shared across concurrent generateContentStream
    // calls (one per ContentGenerator, see contentGenerator.ts:createContentGenerator).
    // See docs/design/telemetry-llm-request-timing-design.md (D1, D2).
    //
    // 日本語
    // 内部用の「最初の可視出力」までの計時: プロバイダーが最初にリクエストを送出した時刻
    // （プロバイダーが報告しなければ startTime）から、ユーザーに見える内容を含む最初のチャンク
    // までの実時間。リクエスト構築時間は含めない。上の標準的な「最初のチャンク」タイマーとは別物。
    // メソッドローカルなクロージャ変数であり、決してインスタンスフィールドにしてはならない —
    // LoggingContentGenerator は並行する generateContentStream 呼び出しの間で共有されるため
    // （ContentGenerator ごとに 1 つ。contentGenerator.ts の createContentGenerator を参照）。
    // docs/design/telemetry-llm-request-timing-design.md（D1, D2）を参照。
    let ttftMs: number | undefined;
    // From the first to the latest user-visible chunk. Output speed is measured
    // over this window rather than up to stream end, which also includes the
    // time the consumer spends on the final chunk.
    // 最初から最新までの可視チャンクの間隔。出力速度はストリーム終了までではなくこの区間で
    // 測る（ストリーム終了までだと、利用側が最後のチャンクの処理に費やす時間も含まれるため）。
    let generationMs: number | undefined;
    let firstVisibleAt: number | undefined;
    let firstChunkObserved = false;
    // Tracks whether the idle timeout fired and ended the span. If so,
    // a resumed-after-timeout consumer must not call endLLMRequestSpan
    // again (the helper would no-op, but more importantly we skip the
    // redundant work and avoid resetting the timer further).
    // アイドルタイムアウトが発火してスパンを終了したかを追跡する。その場合、タイムアウト後に
    // 再開した利用側が endLLMRequestSpan を再度呼んではならない（ヘルパー自体は何もしないが、
    // より重要なのは冗長な処理を省き、タイマーをそれ以上リセットしないこと）。
    let spanEndedByTimeout = false;

    // Idle timeout: if no chunks arrive for this duration the consumer has
    // likely abandoned the generator without calling .return(). Close the
    // span so it doesn't leak forever. The timer resets on every chunk,
    // so legitimately long-running streams are never affected.
    // アイドルタイムアウト: この時間チャンクが届かなければ、利用側は .return() を呼ばずに
    // ジェネレーターを放棄した可能性が高い。スパンが永遠にリークしないよう閉じる。
    // タイマーはチャンクごとにリセットされるので、正当に長く続くストリームには影響しない。
    const STREAM_IDLE_TIMEOUT_MS = 5 * 60_000; // 5 minutes （5 分のアイドル待ち）
    let spanEndTimeout: ReturnType<typeof setTimeout> | undefined;
    const resetSpanTimeout = span
      ? () => {
          if (spanEndedByTimeout) return;
          if (spanEndTimeout !== undefined) clearTimeout(spanEndTimeout);
          spanEndTimeout = setTimeout(() => {
            refreshLateUsageMetadata();
            const cancelled =
              abortedBeforeStreamCompletion &&
              (lastError === undefined || isAbortError(lastError));
            try {
              span.setAttribute('stream.timed_out', true);
            } catch {
              // OTel errors must not interrupt the consumer.
              // OTel のエラーで利用側を中断させてはならない。
            }
            const observedFinishReasons = exchangeController?.finalize(false);
            endLLMRequestSpan(span, {
              success: false,
              cancelled,
              ...usageSpanMetadata(lastUsageMetadata),
              durationMs: Date.now() - startTime,
              error: cancelled
                ? API_CALL_ABORTED_SPAN_STATUS_MESSAGE
                : lastError !== undefined
                  ? API_CALL_FAILED_SPAN_STATUS_MESSAGE
                  : 'Stream span timed out (idle)',
              errorType:
                lastError !== undefined && !cancelled
                  ? getErrorType(lastError)
                  : undefined,
              errorStatusCode:
                lastError !== undefined && !cancelled
                  ? getErrorStatus(lastError)
                  : undefined,
              responseId: firstResponseId || undefined,
              responseModel: firstModelVersion || undefined,
              finishReasons:
                observedFinishReasons ??
                (finishReasons.size > 0
                  ? [...finishReasons.entries()]
                      .sort(([left], [right]) => left - right)
                      .map(([, reason]) => reason)
                  : undefined),
              subagentName: subagentName || undefined,
              ...retrySnapshot,
              config: this.config,
            });
            spanEndedByTimeout = true;
            abortSignal?.removeEventListener('abort', markStreamAborted);
          }, STREAM_IDLE_TIMEOUT_MS);
          // 【補足】unref() により、このタイマーだけが残っていてもプロセス終了を妨げない。
          spanEndTimeout.unref();
        }
      : undefined;
    resetSpanTimeout?.();

    try {
      for await (const response of stream) {
        if (!firstChunkObserved && !spanEndedByTimeout) {
          firstChunkObserved = true;
          try {
            const timeToFirstChunk =
              Math.max(0, performance.now() - requestIssuedAtMs) / 1000;
            if (Number.isFinite(timeToFirstChunk)) {
              span?.setAttribute(
                'gen_ai.response.time_to_first_chunk',
                timeToFirstChunk,
              );
            }
          } catch {
            // OTel errors must not interrupt the consumer.
            // OTel のエラーで利用側を中断させてはならない。
          }
        }
        lastResponse = response;
        if (!firstResponseId && response.responseId) {
          firstResponseId = response.responseId;
        }
        if (!firstModelVersion && response.modelVersion) {
          firstModelVersion = response.modelVersion;
        }
        const candidate = response.candidates?.[0];
        if (shouldCollectResponses) {
          lastResponseForLogging = response;
          if (
            (candidate?.content?.parts?.length ?? 0) > 0 ||
            candidate?.finishReason
          ) {
            responses.push(response);
          }
        }
        if (response.usageMetadata) {
          lastUsageMetadata = response.usageMetadata;
        }
        for (const [position, responseCandidate] of (
          response.candidates ?? []
        ).entries()) {
          if (responseCandidate.finishReason) {
            finishReasons.set(
              responseCandidate.index ?? position,
              String(responseCandidate.finishReason),
            );
          }
        }
        // Capture TTFT on the first stream chunk that contains user-visible
        // content. hasUserVisibleContent skips role-only / usageMetadata-only
        // chunks, so TTFT reflects "model produced something the operator can
        // attribute to user-perceived latency."
        // ユーザーに見える内容を含む最初のストリームチャンクで TTFT を取得する。
        // hasUserVisibleContent は role だけ / usageMetadata だけのチャンクを除外するので、
        // TTFT は「モデルが、ユーザーの体感遅延に帰属できる何かを出力した」時点を反映する。
        // 【補足】`??=` により ttftMs と firstVisibleAt は最初の 1 回だけ設定され、
        // generationMs は可視チャンクのたびに更新される。
        if (hasUserVisibleContent(response)) {
          const now = Date.now();
          firstVisibleAt ??= now;
          ttftMs ??= firstVisibleAt - dispatchedAt;
          generationMs = now - firstVisibleAt;
        }
        resetSpanTimeout?.();
        observation?.update(lastUsageMetadata, firstModelVersion, {
          ttftMs,
          generationMs,
        });
        observation?.touchStream();
        yield response;
      }
      abortedBeforeStreamCompletion ||= abortSignal?.aborted === true;
      streamCompleted = true;
      lifecycle.finish(abortedBeforeStreamCompletion ? 'cancelled' : 'success');
      refreshLateUsageMetadata();
      observation?.update(lastUsageMetadata, firstModelVersion, {
        ttftMs,
        generationMs,
      });
      observation?.finish(
        abortedBeforeStreamCompletion ? 'cancelled' : 'success',
      );
      if (spanEndTimeout !== undefined) {
        clearTimeout(spanEndTimeout);
        spanEndTimeout = undefined;
      }
      // Only log successful API response if no error occurred
      // エラーが起きなかった場合にのみ、成功した API 応答をログに記録する
      const durationMs = Date.now() - startTime;
      if (
        lastResponseForLogging &&
        responses.at(-1) !== lastResponseForLogging
      ) {
        responses.push(lastResponseForLogging);
      }
      const consolidatedResponse = shouldCollectResponses
        ? this.consolidateLlmResponsesForLogging(responses)
        : undefined;
      if (consolidatedResponse) {
        consolidatedResponse.usageMetadata = lastUsageMetadata;
      }
      const streamResponseText = isInternal
        ? undefined
        : this.extractResponseText(
            consolidatedResponse,
            MAX_RESPONSE_TEXT_LENGTH,
          );
      // If the idle timeout already closed the span as failed, do not contradict
      // it with a "success" api_response log or model-output span attributes.
      // The OpenAI interaction log is also skipped — telemetry already carries
      // the timeout signal and a parallel "success" record would be confusing
      // during incident response.
      // アイドルタイムアウトが既にスパンを失敗として閉じている場合、「成功」の api_response
      // ログやモデル出力のスパン属性でそれと矛盾させない。OpenAI のやり取りログもスキップする —
      // テレメトリは既にタイムアウトの信号を持っており、並行して「成功」記録があると障害対応時に
      // 混乱を招く。
      if (!spanEndedByTimeout && !abortedBeforeStreamCompletion) {
        this.safelyLogApiResponse(
          executionId,
          firstResponseId,
          durationMs,
          firstModelVersion || model,
          userPromptId,
          sessionId,
          lastUsageMetadata,
          streamResponseText,
          ttftMs,
          generationMs,
          firstVisibleAt === undefined ? undefined : firstVisibleAt - startTime,
        );
        const openaiRequest = await openaiRequestPromise;
        await this.safelyLogOpenAIInteraction(
          openaiRequest,
          consolidatedResponse,
          undefined,
          userPromptId,
        );
      }
    } catch (error) {
      errorOccurred = true;
      lastError = error;
      refreshLateUsageMetadata();
      observation?.update(lastUsageMetadata, firstModelVersion, {
        ttftMs,
        generationMs,
      });
      observation?.finish(
        abortSignal?.aborted && isAbortError(error) ? 'cancelled' : 'error',
        error,
      );
      abortedBeforeStreamCompletion ||=
        !streamCompleted && abortSignal?.aborted === true;
      lifecycle.finish(
        abortedBeforeStreamCompletion && isAbortError(error)
          ? 'cancelled'
          : 'error',
      );
      // Same gating as the success path above: if the idle timeout already
      // closed the span as failed, do not emit a parallel api_error log
      // (the span is the canonical signal). Otherwise we'd produce the
      // exact contradictory pair the timeout fix targets — span timed-out
      // + api_error log — just on the error branch.
      // 上の成功経路と同じゲート: アイドルタイムアウトが既にスパンを失敗として閉じていれば、
      // 並行する api_error ログは出さない（スパンが正規の信号）。さもないと、タイムアウト修正が
      // 狙った矛盾ペア — スパンはタイムアウト + api_error ログ — をエラー分岐で作ってしまう。
      if (!spanEndedByTimeout) {
        const durationMs = Date.now() - startTime;
        this.safelyLogApiError(
          executionId,
          firstResponseId,
          durationMs,
          error,
          firstModelVersion || model,
          userPromptId,
          sessionId,
          abortSignal,
        );
        const openaiRequest = await openaiRequestPromise;
        await this.safelyLogOpenAIInteraction(
          openaiRequest,
          undefined,
          error,
          userPromptId,
        );
      }
      throw error;
    } finally {
      abortedBeforeStreamCompletion ||=
        !streamCompleted && abortSignal?.aborted === true;
      const cancelled =
        abortedBeforeStreamCompletion &&
        (lastError === undefined || isAbortError(lastError));
      lifecycle.finish(
        cancelled
          ? 'cancelled'
          : errorOccurred
            ? 'error'
            : streamCompleted
              ? 'success'
              : 'interrupted',
      );
      abortSignal?.removeEventListener('abort', markStreamAborted);
      if (spanEndTimeout !== undefined) {
        clearTimeout(spanEndTimeout);
      }
      refreshLateUsageMetadata();
      observation?.update(lastUsageMetadata, firstModelVersion, {
        ttftMs,
        generationMs,
      });
      observation?.finish(
        cancelled
          ? 'cancelled'
          : errorOccurred
            ? 'error'
            : streamCompleted
              ? 'success'
              : 'interrupted',
        lastError,
      );
      // If the idle timeout already ended the span, skip the redundant
      // endLLMRequestSpan call. The helper itself would no-op due to its
      // own ended guard, but we want to avoid pretending the final token
      // counts were recorded — they weren't, the span is the timeout one.
      // アイドルタイムアウトが既にスパンを終了していれば、冗長な endLLMRequestSpan 呼び出しを
      // 省く。ヘルパー自体も終了済みガードで何もしないが、最終トークン数が記録されたかのように
      // 装うのを避けたい — 記録されておらず、スパンはタイムアウト時のものである。
      // 【補足】finally はジェネレーターが正常終了・例外・呼び出し側の return()（break 等）の
      // いずれで終わっても実行される。finally 冒頭のライフサイクル / 観測の最終状態は
      // cancelled > error > success > interrupted の優先順で判定している。
      if (span && !spanEndedByTimeout) {
        const observedFinishReasons = exchangeController?.finalize(
          !errorOccurred && !cancelled && streamCompleted,
        );
        endLLMRequestSpan(span, {
          success: !errorOccurred && !cancelled,
          cancelled,
          ...usageSpanMetadata(lastUsageMetadata),
          ttftMs,
          requestBuildMs: dispatchedAt - startTime,
          durationMs: Date.now() - startTime,
          error: cancelled
            ? API_CALL_ABORTED_SPAN_STATUS_MESSAGE
            : errorOccurred
              ? API_CALL_FAILED_SPAN_STATUS_MESSAGE
              : undefined,
          responseId: firstResponseId || undefined,
          responseModel: firstModelVersion || undefined,
          finishReasons:
            observedFinishReasons ??
            (finishReasons.size > 0
              ? [...finishReasons.entries()]
                  .sort(([left], [right]) => left - right)
                  .map(([, reason]) => reason)
              : undefined),
          thoughtsTokenCount: lastUsageMetadata?.thoughtsTokenCount,
          subagentName: subagentName || undefined,
          errorType:
            lastError && !cancelled ? getErrorType(lastError) : undefined,
          errorStatusCode:
            lastError && !cancelled ? getErrorStatus(lastError) : undefined,
          ...retrySnapshot,
          config: this.config,
        });
      }
    }
  }

  // 【補足】捕捉できなかった場合のフォールバックとして、Gemini 形式のリクエストから
  // OpenAI Chat Completions 形式のリクエストをログ用に再構築する（messages / tools /
  // 主要なサンプリングパラメータのみ）。実際に送られたものと完全一致する保証はない。
  private async buildOpenAIRequestForLogging(
    request: GenerateContentParameters,
  ): Promise<OpenAI.Chat.ChatCompletionCreateParams | undefined> {
    if (!this.openaiLogger) {
      return undefined;
    }

    const requestContext = this.createLoggingRequestContext(request.model);
    const messages = OpenAIContentConverter.convertLlmRequestToOpenAI(
      request,
      requestContext,
      {
        cleanOrphanToolCalls: false,
      },
    );

    const openaiRequest: OpenAI.Chat.ChatCompletionCreateParams = {
      model: request.model,
      messages,
    };

    if (request.config?.tools) {
      openaiRequest.tools =
        await OpenAIContentConverter.convertLlmToolsToOpenAI(
          request.config.tools,
          this.schemaCompliance ?? 'auto',
        );
    }

    if (request.config?.temperature !== undefined) {
      openaiRequest.temperature = request.config.temperature;
    }
    if (request.config?.topP !== undefined) {
      openaiRequest.top_p = request.config.topP;
    }
    if (request.config?.maxOutputTokens !== undefined) {
      openaiRequest.max_tokens = request.config.maxOutputTokens;
    }
    if (request.config?.presencePenalty !== undefined) {
      openaiRequest.presence_penalty = request.config.presencePenalty;
    }
    if (request.config?.frequencyPenalty !== undefined) {
      openaiRequest.frequency_penalty = request.config.frequencyPenalty;
    }

    return openaiRequest;
  }

  private createLoggingRequestContext(model: string): RequestContext {
    return {
      model,
      modalities: this.modalities ?? {},
      // Mirror the pipeline default (see pipeline.ts createRequestContext) so the
      // --openai-logging fallback reconstruction reflects the same split as the
      // request actually sent. Opt out via generationConfig.splitToolMedia = false.
      // パイプラインの既定値（pipeline.ts の createRequestContext を参照）に合わせ、
      // --openai-logging のフォールバック再構築が、実際に送られたリクエストと同じ分割を
      // 反映するようにする。generationConfig.splitToolMedia = false で無効化できる。
      splitToolMedia: this.splitToolMedia ?? true,
      toolResultContentFormat: this.toolResultContentFormat ?? 'parts',
      useAudioDataUri: isDashScopeProvider(this.generatorConfig),
      startTime: 0,
    };
  }

  // 【補足】OpenAI 形式のリクエスト / 応答 / エラーを OpenAILogger（utils/openaiLogger.ts）で
  // ファイルに書き出す。応答は Gemini 形式から OpenAI ChatCompletion 形式に変換して記録する。
  private async logOpenAIInteraction(
    openaiRequest: OpenAI.Chat.ChatCompletionCreateParams | undefined,
    response?: GenerateContentResponse,
    error?: unknown,
    promptId?: string,
  ): Promise<void> {
    if (!this.openaiLogger || !openaiRequest) {
      return;
    }

    const openaiResponse = response
      ? this.convertLlmResponseToOpenAIForLogging(response, openaiRequest)
      : undefined;

    await this.openaiLogger.logInteraction(
      openaiRequest,
      openaiResponse,
      error instanceof Error
        ? error
        : error
          ? new Error(String(error))
          : undefined,
      promptId,
    );
  }

  private async safelyLogOpenAIInteraction(
    openaiRequest: OpenAI.Chat.ChatCompletionCreateParams | undefined,
    response?: GenerateContentResponse,
    error?: unknown,
    promptId?: string,
  ): Promise<void> {
    try {
      await this.logOpenAIInteraction(openaiRequest, response, error, promptId);
    } catch (loggingError) {
      debugLogger.warn('Failed to log OpenAI interaction:', loggingError);
    }
  }

  private convertLlmResponseToOpenAIForLogging(
    response: GenerateContentResponse,
    openaiRequest: OpenAI.Chat.ChatCompletionCreateParams,
  ): OpenAI.Chat.ChatCompletion {
    return OpenAIContentConverter.convertLlmResponseToOpenAI(
      response,
      this.createLoggingRequestContext(openaiRequest.model),
    );
  }

  // 【補足】ストリーミングで分割して届いた複数の応答チャンクを、ログ用に 1 つの応答へ連結する。
  // - テキスト Part は順に追加（thought / thoughtSignature は保持）
  // - functionCall は id（無ければ name）をキーに重複排除し、後から来たもので置き換える
  //   （引数が段階的に届く場合に最終形を残すため）
  // - finishReason / usageMetadata は最後に見た値、responseId 等のメタ情報は最後のチャンクから取る
  // 結果の候補は 1 つ（index 0）に正規化される。
  private consolidateLlmResponsesForLogging(
    responses: GenerateContentResponse[],
  ): GenerateContentResponse | undefined {
    if (responses.length === 0) {
      return undefined;
    }

    const consolidated = new GenerateContentResponse();
    const combinedParts: Part[] = [];
    const functionCallIndex = new Map<string, number>();
    let finishReason: FinishReason | undefined;
    let usageMetadata: GenerateContentResponseUsageMetadata | undefined;

    for (const response of responses) {
      if (response.usageMetadata) {
        usageMetadata = response.usageMetadata;
      }

      const candidate = response.candidates?.[0];
      if (candidate?.finishReason) {
        finishReason = candidate.finishReason;
      }

      const parts = candidate?.content?.parts ?? [];
      for (const part of parts as Part[]) {
        if (typeof part === 'string') {
          combinedParts.push({ text: part });
          continue;
        }

        if ('text' in part) {
          if (part.text) {
            combinedParts.push({
              text: part.text,
              ...(part.thought ? { thought: true } : {}),
              ...(part.thoughtSignature
                ? { thoughtSignature: part.thoughtSignature }
                : {}),
            });
          }
          continue;
        }

        if ('functionCall' in part && part.functionCall) {
          const callKey =
            part.functionCall.id || part.functionCall.name || 'tool_call';
          const existingIndex = functionCallIndex.get(callKey);
          const functionPart = { functionCall: part.functionCall };
          if (existingIndex !== undefined) {
            combinedParts[existingIndex] = functionPart;
          } else {
            functionCallIndex.set(callKey, combinedParts.length);
            combinedParts.push(functionPart);
          }
          continue;
        }

        if ('functionResponse' in part && part.functionResponse) {
          combinedParts.push({ functionResponse: part.functionResponse });
          continue;
        }

        combinedParts.push(part);
      }
    }

    const lastResponse = responses[responses.length - 1];
    const lastCandidate = lastResponse.candidates?.[0];

    consolidated.responseId = lastResponse.responseId;
    consolidated.createTime = lastResponse.createTime;
    consolidated.modelVersion = lastResponse.modelVersion;
    consolidated.promptFeedback = lastResponse.promptFeedback;
    consolidated.usageMetadata = usageMetadata;

    consolidated.candidates = [
      {
        content: {
          role: lastCandidate?.content?.role || 'model',
          parts: combinedParts,
        },
        ...(finishReason ? { finishReason } : {}),
        index: 0,
        safetyRatings: lastCandidate?.safetyRatings || [],
      },
    ];

    return consolidated;
  }

  // 【補足】応答から可視テキスト（thought を除く）を連結し、maxLength を超える場合は
  // 接尾辞 '...[truncated]' を含めて maxLength に収まるよう切り詰める。
  // テキストが 1 つも無ければ undefined。
  private extractResponseText(
    response: GenerateContentResponse | undefined,
    maxLength: number,
  ): string | undefined {
    let text = '';
    let truncated = false;
    const maxPrefixLength = Math.max(
      0,
      maxLength - RESPONSE_TEXT_TRUNCATION_SUFFIX.length,
    );
    const hasText = this.forEachVisibleResponseText(response, (partText) => {
      if (truncated) {
        return;
      }

      const remaining = maxPrefixLength - text.length;
      if (partText.length <= remaining) {
        text += partText;
        return;
      }

      text += partText.slice(0, Math.max(0, remaining));
      truncated = true;
    });

    if (!hasText) {
      return undefined;
    }

    return truncated ? `${text}${RESPONSE_TEXT_TRUNCATION_SUFFIX}` : text;
  }

  private forEachVisibleResponseText(
    response: GenerateContentResponse | undefined,
    onText: (text: string) => void,
  ): boolean {
    const parts = response?.candidates?.[0]?.content?.parts;
    if (!parts?.length) {
      return false;
    }

    let hasText = false;
    for (const part of parts as Array<Part | string>) {
      const text = this.getVisibleResponsePartText(part);
      if (text === undefined) {
        continue;
      }

      hasText = true;
      onText(text);
    }
    return hasText;
  }

  private getVisibleResponsePartText(part: Part | string): string | undefined {
    if (typeof part === 'string') {
      return part;
    }
    if (
      'text' in part &&
      typeof part.text === 'string' &&
      !('thought' in part && part.thought)
    ) {
      return part.text;
    }
    return undefined;
  }

  private shouldCollectSensitiveSpanAttributes(): boolean {
    return areSensitiveSpanAttributesEnabled(this.config);
  }

  // 【補足】埋め込み（embedding）はログ・テレメトリ対象外で、そのまま委譲する。
  async embedContent(
    req: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    return this.wrapped.embedContent(req);
  }

  // 【補足】api_request ログ用に、リクエストの contents を Content[] に正規化する。
  // context-usage-snapshot.ts の同名ヘルパーと似ているが、こちらは thought Part を
  // テキスト化する（toPart 参照）点が異なる。
  private toContents(contents: ContentListUnion): Content[] {
    if (Array.isArray(contents)) {
      // it's a Content[] or a PartsUnion[]
      // Content[] または PartsUnion[] の場合
      return contents.map((c) => this.toContent(c));
    }
    // it's a Content or a PartsUnion
    // Content または PartsUnion の場合
    return [this.toContent(contents)];
  }

  private toContent(content: ContentUnion): Content {
    if (Array.isArray(content)) {
      // it's a PartsUnion[]
      // PartsUnion[] の場合
      return {
        role: 'user',
        parts: this.toParts(content),
      };
    }
    if (typeof content === 'string') {
      // it's a string
      // 文字列の場合
      return {
        role: 'user',
        parts: [{ text: content }],
      };
    }
    if ('parts' in content) {
      // it's a Content - process parts to handle thought filtering
      // Content の場合 — thought の扱いのために parts を処理する
      return {
        ...content,
        parts: content.parts
          ? this.toParts(content.parts.filter((p) => p != null))
          : [],
      };
    }
    // it's a Part
    // Part の場合
    return {
      role: 'user',
      parts: [this.toPart(content as Part)],
    };
  }

  private toParts(parts: PartUnion[]): Part[] {
    return parts.map((p) => this.toPart(p));
  }

  private toPart(part: PartUnion): Part {
    if (typeof part === 'string') {
      // it's a string
      // 文字列の場合
      return { text: part };
    }

    // Handle thought parts for CountToken API compatibility
    // The CountToken API expects parts to have certain required "oneof" fields initialized,
    // but thought parts don't conform to this schema and cause API failures
    // CountToken API との互換性のため thought Part を処理する。
    // CountToken API は、Part に特定の必須 "oneof" フィールドが初期化されていることを期待するが、
    // thought Part はこのスキーマに合わず API エラーの原因になる。
    // 【注意: 実装との差異】このメソッドは api_request ログ用の toContents からのみ使われており、
    // CountToken API には送られていない（上流 gemini-cli からの名残と思われる）。また `thought` は
    // このコードベースでは真偽値なので、thoughtText は実際には "[Thought: true]" になる。
    if ('thought' in part && part.thought) {
      const thoughtText = `[Thought: ${part.thought}]`;

      const newPart = { ...part };
      delete (newPart as Record<string, unknown>)['thought'];

      const hasApiContent =
        'functionCall' in newPart ||
        'functionResponse' in newPart ||
        'inlineData' in newPart ||
        'fileData' in newPart;

      if (hasApiContent) {
        // It's a functionCall or other non-text part. Just strip the thought.
        // functionCall などテキスト以外の Part。thought を取り除くだけにする。
        return newPart;
      }

      // If no other valid API content, this must be a text part.
      // Combine existing text (if any) with the thought, preserving other properties.
      // 他に有効な API コンテンツが無いなら、これはテキスト Part のはず。
      // 既存のテキスト（あれば）と thought を結合し、他のプロパティは保持する。
      const text = (newPart as { text?: unknown }).text;
      const existingText = text ? String(text) : '';
      const combinedText = existingText
        ? `${existingText}\n${thoughtText}`
        : thoughtText;

      return {
        ...newPart,
        text: combinedText,
      };
    }

    return part;
  }
}
