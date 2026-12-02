/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: loggingContentGenerator.ts の LoggingContentGenerator の単体テスト。
// LoggingContentGenerator は実際に LLM API を呼ぶ ContentGenerator を包むデコレーターで、
// 呼び出しの前後でテレメトリ（api_request / api_response / api_error ログ、OpenTelemetry の LLM スパン、
// リクエストライフサイクルイベント、GenAI 交換記録、コンテキスト使用量スナップショット、モデル利用観測）や
// OpenAI 形式のリクエスト / レスポンスのファイル記録（OpenAILogger）を行う。
// このテストでは、包まれる側の生成器をモック（createWrappedGenerator）にし、テレメトリ関連モジュールも
// すべてモックに差し替えて、「何が・いつ・どの値で・何回」記録されるかを検証する。主なグループ:
//   - Managed invocation observation: モデル利用観測（withModelObservationScope）への報告
//   - request lifecycle: started / ended イベントの順序と outcome（success / error / cancelled / interrupted）
//   - スパン属性・TTFT（最初のチャンクまでの時間）・トークン数・キャンセル判定・ログ失敗時の耐性
//   - Phase 4b retry context propagation: retryContext（試行回数など）のスパンへの伝播
import type { Mock } from 'vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
  GenerateContentParameters,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { GenerateContentResponse } from '@google/genai';
import { SpanStatusCode } from '@opentelemetry/api';
import type { Config } from '../../config/config.js';
import type { RequestLifecycleEvent } from '../../telemetry/request-lifecycle.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import { AuthType } from '../contentGenerator.js';
import { LoggingContentGenerator } from './index.js';
import { OpenAIContentConverter } from '../openaiContentGenerator/converter.js';
import { StreamingToolCallParser } from '../openaiContentGenerator/streamingToolCallParser.js';
import { openaiRequestCaptureContext } from '../openaiContentGenerator/requestCaptureContext.js';
import { markRequestDispatched } from './request-dispatch.js';
import { setToolCallPreparations } from '../tool-call-preparation.js';
import {
  convertResponsesEventToGemini,
  ResponsesStreamState,
} from '../openaiResponsesContentGenerator/responses-converter.js';
import {
  logApiRequest,
  logApiResponse,
  logApiError,
} from '../../telemetry/loggers.js';
import { isTelemetrySdkInitialized } from '../../telemetry/index.js';
import { startLLMRequestSpanWithContext } from '../../telemetry/session-tracing.js';
import { OpenAILogger } from '../../utils/openaiLogger.js';
import type OpenAI from 'openai';
import { APIUserAbortError } from 'openai';
import { setGenAiUsageProvenance } from '../../telemetry/gen-ai-usage.js';
import { withModelObservationScope } from '../../telemetry/model-observation.js';
import { retryContext } from '../../utils/retryContext.js';
import {
  collect,
  content,
  drain,
  fnCall,
  fnResponse,
  streamOf,
  userText,
} from '../../test-utils/model-fixtures.js';

// 【補足】以下 vi.hoisted() で作る値は、vi.mock() のファクトリ（ファイル先頭へ巻き上げられる）から参照する共有状態。
// - activeOtelContext: モック版 OpenTelemetry の「現在アクティブなコンテキスト」のラベル。
//   どのスパンのコンテキスト内で処理が動いたかを文字列で確認するために使う
// - loggingSpanRecords: 作成された LLM スパンの記録（属性、ステータス、終了済みか、終了時メタデータ）
// - loggingSpanNamesWithSetStatusFailure / loggingSpanAttributeFailures: setStatus / setAttribute を
//   わざと失敗させる対象。テレメトリが失敗しても本処理が壊れないことの検証用
// - loggingSpanAttributeSetAttempts: setAttribute が試みられたキーの履歴
// - genAiExchangeState: GenAI 交換記録（createGenAiExchange）のコントローラーと finalize の戻り値
const activeOtelContext = vi.hoisted(() => ({ current: 'root' }));
const loggingSpanRecords = vi.hoisted(
  (): Array<{
    name: string;
    attributes: Record<string, string | number | boolean>;
    statuses: Array<{ code: number; message?: string }>;
    ended: boolean;
    /** endLLMRequestSpan metadata, captured to assert what is forwarded. （endLLMRequestSpan に渡されたメタデータ。何が転送されたかを検証するために保存する） */
    endMetadata?: {
      success?: boolean;
      cancelled?: boolean;
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      cachedInputTokensReported?: boolean;
      cacheCreationInputTokens?: number;
      responseModel?: string;
      finishReasons?: string[];
      ttftMs?: number;
      requestBuildMs?: number;
      requestSetupMs?: number;
      attempt?: number;
      retryTotalDelayMs?: number;
      durationMs?: number;
      error?: string;
    };
  }> => [],
);
const loggingSpanNamesWithSetStatusFailure = vi.hoisted(
  () => new Set<string>(),
);
const loggingSpanAttributeFailures = vi.hoisted(() => new Set<string>());
const loggingSpanAttributeSetAttempts = vi.hoisted((): string[] => []);
const startLLMRequestSpanWithContextMock = vi.hoisted(() => vi.fn());
const genAiExchangeState = vi.hoisted(
  (): {
    controllers: Array<{ finalize: ReturnType<typeof vi.fn> }>;
    finalizeResult: string[] | undefined;
  } => ({
    controllers: [],
    finalizeResult: undefined,
  }),
);

// 【補足】OpenTelemetry API の context / trace を簡易実装に差し替えるモック。
// 本物のコンテキスト伝播（AsyncLocalStorage ベース）の代わりに、activeOtelContext.current という
// 文字列ラベルを context.with() の実行中だけ切り替える。fn が Promise を返す場合は finally で元に戻す。
// trace.setSpan はスパン名をラベルとするコンテキストを作り、trace.getSpan はそこからスパンを取り出す。
// これにより「プロバイダー呼び出しやログ出力が LLM スパンのコンテキスト内で実行されたか」を検証できる。
vi.mock('@opentelemetry/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@opentelemetry/api')>();

  function runWithActive<T>(label: string, fn: () => T): T {
    const previous = activeOtelContext.current;
    activeOtelContext.current = label;
    try {
      const result = fn();
      if (result instanceof Promise) {
        return result.finally(() => {
          activeOtelContext.current = previous;
        }) as T;
      }
      activeOtelContext.current = previous;
      return result;
    } catch (error) {
      activeOtelContext.current = previous;
      throw error;
    }
  }

  return {
    ...actual,
    context: {
      ...actual.context,
      active: () => ({ label: activeOtelContext.current }),
      with<T>(ctx: unknown, fn: () => T): T {
        const label =
          typeof ctx === 'object' &&
          ctx !== null &&
          'label' in ctx &&
          typeof ctx.label === 'string'
            ? ctx.label
            : activeOtelContext.current;
        return runWithActive(label, fn);
      },
    },
    trace: {
      ...actual.trace,
      setSpan: (_ctx: unknown, span: unknown) => ({
        label:
          typeof span === 'object' &&
          span !== null &&
          '__spanName' in span &&
          typeof span.__spanName === 'string'
            ? span.__spanName
            : 'span',
        span,
      }),
      getSpan: (ctx: unknown) =>
        typeof ctx === 'object' && ctx !== null && 'span' in ctx
          ? ctx.span
          : undefined,
    },
  };
});

// 【補足】スパンのステータスメッセージ定数だけを持つモック。gen-ai-request.js のモックは
// createGenAiExchange が作ったコントローラーを genAiExchangeState に貯め、finalize の戻り値を差し替え可能にする。
vi.mock('../../telemetry/tracer.js', () => ({
  API_CALL_FAILED_SPAN_STATUS_MESSAGE: 'API call failed',
  API_CALL_ABORTED_SPAN_STATUS_MESSAGE: 'API call aborted',
}));

vi.mock('../../telemetry/gen-ai-request.js', () => ({
  createGenAiExchange: vi.fn((parent: unknown) => {
    const controller = {
      finalize: vi.fn(() => genAiExchangeState.finalizeResult),
    };
    genAiExchangeState.controllers.push(controller);
    return { context: parent, controller };
  }),
}));

vi.mock('../../telemetry/session-tracing.js', () => ({
  startLLMRequestSpanWithContext: startLLMRequestSpanWithContextMock,
}));

// 【補足】テレメトリの入口モジュールのモック。endLLMRequestSpan は、該当スパンの記録に終了メタデータを保存し、
// 失敗（success でもキャンセルでもない）ならエラーステータスを設定してからスパンを終了する、という本番の
// 振る舞いを再現している。isTelemetrySdkInitialized は各テストで true / false を切り替える。
// areSensitiveSpanAttributesEnabled は「SDK 初期化済みかつ設定で機微属性の記録が有効」のときだけ true。
vi.mock('../../telemetry/index.js', () => {
  const isTelemetrySdkInitialized = vi.fn(() => true);

  return {
    endLLMRequestSpan: vi.fn(
      (
        span: {
          __spanName: string;
          setStatus: (status: { code: number; message?: string }) => void;
          end: () => void;
        },
        metadata?: {
          success: boolean;
          cancelled?: boolean;
          inputTokens?: number;
          outputTokens?: number;
          cachedInputTokens?: number;
          cachedInputTokensReported?: boolean;
          cacheCreationInputTokens?: number;
          responseModel?: string;
          finishReasons?: string[];
          ttftMs?: number;
          requestBuildMs?: number;
          requestSetupMs?: number;
          attempt?: number;
          retryTotalDelayMs?: number;
          durationMs?: number;
          error?: string;
        },
      ) => {
        // Capture metadata on the matching span record so tests can assert
        // token counts, durationMs, success, error are forwarded correctly.
        // 対応するスパンの記録にメタデータを保存し、トークン数・durationMs・success・error が
        // 正しく転送されたかをテストで検証できるようにする。
        const record = loggingSpanRecords.find(
          (r) => r.name === span.__spanName && r.endMetadata === undefined,
        );
        if (record) {
          record.endMetadata = metadata;
        }
        try {
          if (metadata && !metadata.success && !metadata.cancelled) {
            span.setStatus({
              code: 2,
              message: metadata.error ?? 'unknown error',
            }); // ERROR （エラーステータス）
          }
          span.end();
        } catch {
          // Match production best-effort behavior.
          // 本番のベストエフォート（失敗しても続行する）挙動に合わせる。
          span.end();
        }
      },
    ),
    addSystemPromptAttributes: vi.fn(),
    addToolSchemaAttributes: vi.fn(),
    addModelOutputAttributes: vi.fn(),
    isTelemetrySdkInitialized,
    areSensitiveSpanAttributesEnabled: vi.fn(
      (config: Pick<Config, 'getTelemetryIncludeSensitiveSpanAttributes'>) =>
        isTelemetrySdkInitialized() &&
        config.getTelemetryIncludeSensitiveSpanAttributes(),
    ),
  };
});

// 【補足】api_request / api_response / api_error のログ関数をモックにして、呼び出し引数を検証できるようにする。
// OpenAILogger（OpenAI 形式のやり取りをファイルに書くクラス）もモックにし、logInteraction の呼び出しを記録する。
vi.mock('../../telemetry/loggers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../telemetry/loggers.js')>();
  return {
    ...actual,
    logApiRequest: vi.fn(),
    logApiResponse: vi.fn(),
    logApiError: vi.fn(),
  };
});

vi.mock('../../utils/openaiLogger.js', () => ({
  OpenAILogger: vi.fn().mockImplementation(() => ({
    logInteraction: vi.fn().mockResolvedValue(undefined),
  })),
}));

// 【補足】モック版の LLM スパン（'qwen-code.llm_request'）を作り、その記録を loggingSpanRecords に追加する。
// 返すオブジェクトは本物の Span の一部メソッド（setStatus / setAttribute / setAttributes / end / spanContext）を持ち、
// 失敗指定されたキーやスパン名では例外を投げる。options の各値は gen_ai.* などの初期属性として記録する。
function createOwnedLlmSpan(
  model: string,
  promptId: string,
  options?: {
    operationName?: string;
    providerName?: string;
    outputType?: string;
    sessionId?: string;
    userId?: string;
  },
) {
  const name = 'qwen-code.llm_request';
  const record = {
    name,
    attributes: {
      model,
      prompt_id: promptId,
      ...(options?.operationName
        ? { 'gen_ai.operation.name': options.operationName }
        : {}),
      ...(options?.providerName
        ? { 'gen_ai.provider.name': options.providerName }
        : {}),
      ...(options?.outputType
        ? { 'gen_ai.output.type': options.outputType }
        : {}),
      ...(options?.sessionId ? { 'session.id': options.sessionId } : {}),
      ...(options?.userId ? { 'gen_ai.user.id': options.userId } : {}),
    } as Record<string, string | number | boolean>,
    statuses: [] as Array<{ code: number; message?: string }>,
    ended: false,
  };
  loggingSpanRecords.push(record);
  return {
    __spanName: name,
    setStatus(status: { code: number; message?: string }) {
      if (loggingSpanNamesWithSetStatusFailure.has(name)) {
        throw new Error('set-status-fail');
      }
      record.statuses.push(status);
    },
    setAttribute(key: string, value: string | number | boolean) {
      loggingSpanAttributeSetAttempts.push(key);
      if (loggingSpanAttributeFailures.has(key)) {
        throw new Error('set-attribute-fail');
      }
      record.attributes[key] = value;
    },
    setAttributes(attrs: Record<string, string | number | boolean>) {
      Object.assign(record.attributes, attrs);
    },
    end() {
      record.ended = true;
    },
    spanContext: () => ({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      traceFlags: 1,
    }),
  };
}

// 【補足】OpenAI 形式への変換関数（OpenAIContentConverter の静的メソッド）をスパイし、既定では固定値を返させる。
// OpenAILogger に渡す内容を簡単に検証するため。本物の変換を使いたいテスト向けに元の関数も保存しておく。
const realConvertLlmRequestToOpenAI =
  OpenAIContentConverter.convertLlmRequestToOpenAI;
const convertLlmRequestToOpenAISpy = vi
  .spyOn(OpenAIContentConverter, 'convertLlmRequestToOpenAI')
  .mockReturnValue([{ role: 'user', content: 'converted' }]);
const convertLlmToolsToOpenAISpy = vi
  .spyOn(OpenAIContentConverter, 'convertLlmToolsToOpenAI')
  .mockResolvedValue([{ type: 'function', function: { name: 'tool' } }]);
const convertLlmResponseToOpenAISpy = vi
  .spyOn(OpenAIContentConverter, 'convertLlmResponseToOpenAI')
  .mockReturnValue({
    id: 'openai-response',
    object: 'chat.completion',
    created: 123456789,
    model: 'test-model',
    choices: [],
  } as OpenAI.Chat.ChatCompletion);

// 【補足】テスト用の Config スタブ。LoggingContentGenerator が参照するメソッドだけを実装し、
// overrides で authType / logPrompts / sessionId / userId / includeSensitiveSpanAttributes などを差し替える。
// notifyRequestLifecycle は vi.fn() で、リクエストライフサイクルイベントの記録先として検証に使う。
const createConfig = (overrides: Record<string, unknown> = {}): Config => {
  const configContent: Record<string, unknown> = {
    authType: 'openai',
    enableOpenAILogging: false,
    ...overrides,
  };
  return {
    getContentGeneratorConfig: () => configContent,
    getAuthType: () => configContent['authType'] as AuthType | undefined,
    getWorkingDir: () => process.cwd(),
    getTelemetryIncludeSensitiveSpanAttributes: () =>
      Boolean(configContent['includeSensitiveSpanAttributes']),
    getTelemetryLogPromptsEnabled: () =>
      Boolean(configContent['logPrompts'] ?? true),
    getTelemetrySensitiveSpanAttributeMaxLength: () =>
      (configContent['sensitiveSpanAttributeMaxLength'] as number) ??
      1024 * 1024,
    getChatRecordingService: () => undefined,
    notifyRequestLifecycle: vi.fn(),
    getSessionId: () =>
      (configContent['sessionId'] as string | undefined) ?? 'test-session',
    getTelemetryUserId: () => configContent['userId'] as string | undefined,
    getUserMemory: () => (configContent['userMemory'] as string) ?? '',
    getAutoMemoryPrompt: () =>
      (configContent['autoMemoryPrompt'] as string) ?? '',
    getAutoCompactThreshold: () =>
      configContent['autoCompactThreshold'] as number | undefined,
    getToolRegistry: () =>
      configContent['toolRegistry'] ?? { getTool: () => undefined },
    getSkillManager: () => configContent['skillManager'] ?? null,
  } as unknown as Config;
};

// 【補足】包まれる側（wrapped）の ContentGenerator をモック関数から組み立てる。
// createResponse は GenerateContentResponse を ID・モデル版・Part 群・使用量・終了理由から作る。
const createWrappedGenerator = (
  generateContent: ContentGenerator['generateContent'],
  generateContentStream: ContentGenerator['generateContentStream'],
): ContentGenerator =>
  ({
    generateContent,
    generateContentStream,
    embedContent: vi.fn(),
  }) as ContentGenerator;

const createResponse = (
  responseId: string,
  modelVersion: string,
  parts: Array<Record<string, unknown>>,
  usageMetadata?: GenerateContentResponseUsageMetadata,
  finishReason?: string,
): GenerateContentResponse => {
  const response = new GenerateContentResponse();
  response.responseId = responseId;
  response.modelVersion = modelVersion;
  response.usageMetadata = usageMetadata;
  response.candidates = [
    {
      content: {
        role: 'model',
        parts: parts as never[],
      },
      finishReason: finishReason as never,
      index: 0,
      safetyRatings: [],
    },
  ];
  return response;
};

// 【補足】作成された LLM スパンの記録を取り出す。無ければテスト失敗として例外を投げる。
const llmSpan = () => {
  const spanRecord = loggingSpanRecords.find(
    (record) => record.name === 'qwen-code.llm_request',
  );
  if (!spanRecord) {
    throw new Error('qwen-code.llm_request span was not created');
  }
  return spanRecord;
};

// 【補足】期待値用の定数:
// - MAX_RESPONSE_TEXT_LENGTH / RESPONSE_TEXT_TRUNCATION_SUFFIX: スパンに記録する応答テキストの上限と切り詰め時の接尾辞
// - TTFC: 最初のチャンクまでの時間（time to first chunk）の属性名
// - FAILED_STATUS / CANCELLED: 失敗時のスパンステータス、キャンセル時の終了メタデータ
// - OPENAI_LOGS: OpenAI ログ記録を有効にする ContentGeneratorConfig の上書き値
const MAX_RESPONSE_TEXT_LENGTH = 4096;
const RESPONSE_TEXT_TRUNCATION_SUFFIX = '...[truncated]';
const TTFC = 'gen_ai.response.time_to_first_chunk';
const FAILED_STATUS = [
  { code: SpanStatusCode.ERROR, message: 'API call failed' },
];
const CANCELLED = {
  success: false,
  cancelled: true,
  error: 'API call aborted',
};
const OPENAI_LOGS = { enableOpenAILogging: true, openAILoggingDir: 'logs' };

/** A response carrying one text part. （テキスト Part を 1 つ持つ応答） */
const resp = (id: string, text = 'ok', model = 'test-model') =>
  createResponse(id, model, [{ text }]);

/** Usage metadata; the total defaults to prompt + candidates. （使用量メタデータ。合計は既定で prompt + candidates） */
const usage = (
  promptTokenCount: number,
  candidatesTokenCount: number,
  totalTokenCount = promptTokenCount + candidatesTokenCount,
  cachedContentTokenCount?: number,
): GenerateContentResponseUsageMetadata => ({
  promptTokenCount,
  candidatesTokenCount,
  ...(cachedContentTokenCount !== undefined ? { cachedContentTokenCount } : {}),
  totalTokenCount,
});

// 【補足】resolving / rejecting は「value で解決 / error で拒否する Promise を返すモック関数」、
// streams は「チャンクを順に yield する非同期イテレーターで解決するモック関数」を作る。
const resolving = (value: unknown) => vi.fn().mockResolvedValue(value);
const rejecting = (error: unknown) => vi.fn().mockRejectedValue(error);
const streams = (...chunks: GenerateContentResponse[]) =>
  resolving(streamOf(...chunks));
/** A wrapped stream call that yields `chunks`, then throws `error`. （`chunks` を yield した後に `error` を投げる、包まれる側のストリーム呼び出し） */
const failingStream = (error: unknown, ...chunks: GenerateContentResponse[]) =>
  resolving(
    (async function* () {
      yield* chunks;
      throw error;
    })(),
  );
// 【補足】OpenAI SDK がユーザー中断時に投げる APIUserAbortError を作る（キャンセル判定の検証用）。
const userAbort = () =>
  new APIUserAbortError({ message: 'Request was aborted.' });

/** `{ model, contents: 'Hello' }`, plus `config` when given. （`{ model, contents: 'Hello' }`。config が与えられればそれも付ける） */
const helloRequest = (config?: Record<string, unknown>, model = 'test-model') =>
  ({
    model,
    contents: 'Hello',
    ...(config ? { config } : {}),
  }) as unknown as GenerateContentParameters;

/** A request whose contents are one user text turn. （contents がユーザーのテキスト 1 ターンだけのリクエスト） */
const textRequest = (
  text: string,
  model = 'test-model',
  config?: Record<string, unknown>,
) =>
  ({
    model,
    contents: [userText(text)],
    ...(config ? { config } : {}),
  }) as unknown as GenerateContentParameters;

/** A generator for test-model on OpenAI auth unless `overrides` say otherwise. （`overrides` で指定しない限り、OpenAI 認証の test-model 用の生成器を作る） */
const makeGenerator = (
  {
    generate = vi.fn(),
    stream = vi.fn(),
  }: {
    generate?: ContentGenerator['generateContent'];
    stream?: ContentGenerator['generateContentStream'];
  },
  overrides: Partial<ContentGeneratorConfig> = {},
  config = createConfig(),
) =>
  new LoggingContentGenerator(
    createWrappedGenerator(generate, stream),
    config,
    {
      model: 'test-model',
      authType: AuthType.USE_OPENAI,
      ...overrides,
    },
  );

type RunOptions = {
  request?: GenerateContentParameters;
  overrides?: Partial<ContentGeneratorConfig>;
  config?: Config;
};

/** One non-stream call through a fresh generator wrapping `generate`. （`generate` を包んだ新しい生成器で、非ストリーミング呼び出しを 1 回行う） */
const runContent = (
  generate: ContentGenerator['generateContent'],
  promptId: string,
  { request = helloRequest(), overrides, config }: RunOptions = {},
) =>
  makeGenerator({ generate }, overrides, config).generateContent(
    request,
    promptId,
  );

// 【補足】モデル利用観測（telemetry/model-observation.ts の withModelObservationScope）のテスト。
// スコープ内で行った LLM 呼び出しの結果（outcome）と使用量が observe コールバックへちょうど 1 回報告されることを確認する。
// 観測は OpenTelemetry とは独立した仕組み（managed-runtime/managed-session-diagnostics.ts がセッション単位の
// 統計収集に使う）なので、テレメトリ SDK が無効でも動く必要がある。
describe('Managed invocation observation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(startLLMRequestSpanWithContext).mockImplementation(
      (model, promptId, options) => {
        const span = createOwnedLlmSpan(model, promptId, options);
        return {
          span: span as never,
          context: {
            label: span.__spanName,
            span,
            getValue: () => options?.sessionId,
          } as never,
        };
      },
    );
  });
  // 【補足】observe を受け取る観測スコープの中で run を実行するヘルパー。`<T>` はジェネリクス（Java の <T> と同じ）。
  const scope = <T>(observe: ReturnType<typeof vi.fn>, run: () => T) =>
    withModelObservationScope(
      {
        sessionId: 'test-session',
        source: 'main',
        observe,
        observationFailed: vi.fn(),
      },
      run,
    );

  // 【補足】テレメトリ無効かつ logApiResponse が例外を投げても、観測には success と使用量が報告されること。
  it('collects model usage with telemetry disabled and a throwing telemetry logger', async () => {
    vi.mocked(isTelemetrySdkInitialized).mockReturnValue(false);
    vi.mocked(logApiResponse).mockImplementationOnce(() => {
      throw new Error('logger');
    });
    const observe = vi.fn();
    const response = resp('observed');
    response.usageMetadata = usage(13, 5);
    await scope(observe, () => runContent(resolving(response), 'managed'));
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.calls[0][0]).toMatchObject({
      outcome: 'success',
      usage: { promptTokenCount: 13, candidatesTokenCount: 5 },
    });
  });

  // 【補足】ストリームを途中で return()（消費側が閉じる）した場合、2 回 return しても観測は 1 回だけで outcome は 'interrupted'。
  it.each([false, true])(
    'closes a returned stream exactly once after iterated=%s',
    async (iterated) => {
      const observe = vi.fn();
      const iterator = await scope(observe, () =>
        openStream(streams(resp('partial')), 'managed-return'),
      );
      if (iterated) await iterator.next();
      await iterator.return(undefined);
      await iterator.return(undefined);
      expect(observe).toHaveBeenCalledOnce();
      expect(observe.mock.calls[0][0].outcome).toBe('interrupted');
    },
  );

  // 【補足】ストリーム途中で中断された場合も、それまでの部分的な使用量を保持し outcome は 'cancelled'。
  // retryContext の attempt: 2 から、バックオフ再試行の序数（backoffRetryOrdinal = attempt − 1 = 1）が報告されること。
  it('retains partial usage on provider cancellation and an explicit outer retry ordinal', async () => {
    const observe = vi.fn();
    const abort = new AbortController();
    const response = resp('partial');
    response.usageMetadata = usage(10, 2);
    const iterator = await scope(observe, () =>
      retryContext.run(
        { attempt: 2, requestSetupMs: 0, retryTotalDelayMs: 10 },
        () =>
          openStream(failingStream(userAbort(), response), 'managed-abort', {
            request: helloRequest({ abortSignal: abort.signal }),
          }),
      ),
    );
    await iterator.next();
    abort.abort();
    await expect(iterator.next()).rejects.toBeInstanceOf(APIUserAbortError);
    expect(observe).toHaveBeenCalledOnce();
    expect(observe.mock.calls[0][0]).toMatchObject({
      outcome: 'cancelled',
      backoffRetryOrdinal: 1,
      usage: { candidatesTokenCount: 2 },
    });
  });
});

/** Opens a stream through a fresh generator wrapping `stream`. （`stream` を包んだ新しい生成器でストリームを開く） */
const openStream = (
  stream: ContentGenerator['generateContentStream'],
  promptId: string,
  { request = helloRequest(), overrides, config }: RunOptions = {},
) =>
  makeGenerator({ stream }, overrides, config).generateContentStream(
    request,
    promptId,
  );

/** Opens a stream on `generator` and consumes it, returning what it yielded. （`generator` でストリームを開いて最後まで消費し、yield されたものを返す） */
const streamFrom = async (
  generator: LoggingContentGenerator,
  promptId: string,
  request = helloRequest(),
) => collect(await generator.generateContentStream(request, promptId));

/** `openStream`, then consumes the stream and returns what it yielded. （`openStream` の後にストリームを消費し、yield されたものを返す） */
const runStream = async (...args: Parameters<typeof openStream>) =>
  collect(await openStream(...args));

// 【補足】検証用アクセサー: スパン作成時のオプション、各ログ関数に渡されたイベント、最新の OpenAILogger、
// 最後に作られた GenAI 交換の finalize、ログ関数を 1 回だけ失敗させる failOnce。
const spanOptions = (call = 0) =>
  vi.mocked(startLLMRequestSpanWithContext).mock.calls[call]?.[2];
const loggedRequest = () => vi.mocked(logApiRequest).mock.calls[0][1];
const loggedResponse = () => vi.mocked(logApiResponse).mock.calls[0][1];
const loggedError = () => vi.mocked(logApiError).mock.calls[0][1];
/** The OpenAILogger of the latest generator built with OpenAI logging on. （OpenAI ログ記録を有効にして作った最新の生成器の OpenAILogger） */
const openaiLogger = () =>
  vi.mocked(OpenAILogger).mock.results.at(-1)?.value as {
    logInteraction: Mock;
  };
const loggedOpenAIRequest = () =>
  openaiLogger().logInteraction.mock
    .calls[0][0] as OpenAI.Chat.ChatCompletionCreateParams;
const lastFinalize = () => genAiExchangeState.controllers.at(-1)?.finalize;
const failOnce = (logger: unknown, message: string) =>
  (logger as Mock).mockImplementationOnce(() => {
    throw new Error(message);
  });

/** A promise plus the function that resolves it. （Promise と、それを解決する関数の組） */
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

/**
 * Captures the 5-min stream idle-timeout callback through a setTimeout spy so
 * a test can fire it by hand: fake timers interact poorly with
 * async-generator iteration.
 *
 * 日本語
 * setTimeout のスパイを通じて、ストリームの 5 分アイドルタイムアウトのコールバックを捕まえ、
 * テストから手動で発火できるようにする。フェイクタイマーは非同期ジェネレーターの反復とうまく噛み合わないため。
 * 【補足】遅延が 5 分のタイマーだけを横取りし、それ以外は本物の setTimeout に委ねる。restore() でスパイを解除する。
 */
const captureIdleTimeout = () => {
  const realSetTimeout = global.setTimeout;
  const idle: { callback?: () => void } = {};
  const spy = vi.spyOn(global, 'setTimeout').mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    const [cb, ms] = args;
    if (ms === 5 * 60_000) {
      idle.callback = cb as () => void;
      return { unref: () => {} } as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(...args);
  }) as typeof setTimeout);
  return Object.assign(idle, { restore: () => spy.mockRestore() });
};

// 【補足】LoggingContentGenerator 本体のテスト群。beforeEach で共有状態（スパン記録・失敗指定・GenAI 交換）を
// すべてクリアし、テレメトリ有効・ルートコンテキストの状態から各テストを始める。
describe('LoggingContentGenerator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTelemetrySdkInitialized).mockReturnValue(true);
    vi.mocked(startLLMRequestSpanWithContext).mockImplementation(
      (model, promptId, options) => {
        const span = createOwnedLlmSpan(model, promptId, options);
        return {
          span: span as never,
          context: {
            label: span.__spanName,
            span,
            getValue: () => options?.sessionId,
          } as never,
        };
      },
    );
    activeOtelContext.current = 'root';
    loggingSpanRecords.length = 0;
    loggingSpanNamesWithSetStatusFailure.clear();
    loggingSpanAttributeFailures.clear();
    loggingSpanAttributeSetAttempts.length = 0;
    genAiExchangeState.controllers.length = 0;
    genAiExchangeState.finalizeResult = undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
    convertLlmRequestToOpenAISpy.mockClear();
    convertLlmToolsToOpenAISpy.mockClear();
    convertLlmResponseToOpenAISpy.mockClear();
  });

  // 【補足】リクエストライフサイクル（config.notifyRequestLifecycle に通知される started / ended イベント）のテスト。
  // 1 リクエストにつき started と ended がちょうど 1 回ずつ、同じ executionId で出ること、
  // 終了理由（outcome）が success / error / cancelled / interrupted に正しく分類されることを検証する。
  // ストリーミングでは「いつ終わったか」が消費側の操作（next / return / throw）や中断・アイドルタイムアウトに
  // 左右されるため、多くの境界ケースを網羅している。
  describe('request lifecycle', () => {
    // 【補足】events: 通知されたイベント一覧。expectEnded: started → ended の 2 件だけがあり、
    // ID・開始時刻・promptId が一致し、durationMs = endedAt − startedAt であることを確認する共通アサーション。
    const events = (config: Config): RequestLifecycleEvent[] =>
      vi
        .mocked(config.notifyRequestLifecycle)
        .mock.calls.map(([event]) => event);

    const expectEnded = (
      config: Config,
      outcome: 'success' | 'error' | 'cancelled' | 'interrupted',
    ) => {
      const [start, end] = events(config);
      expect(events(config)).toHaveLength(2);
      expect(start).toMatchObject({
        v: 1,
        kind: 'request',
        phase: 'started',
        sessionId: 'test-session',
        model: 'test-model',
      });
      expect(start).not.toHaveProperty('durationMs');
      expect(start).not.toHaveProperty('outcome');
      expect(end).toMatchObject({
        executionId: start.executionId,
        startedAt: start.startedAt,
        promptId: start.promptId,
        phase: 'ended',
        outcome,
      });
      if (end.phase === 'ended') {
        expect(end.durationMs).toBeGreaterThanOrEqual(0);
        expect(end.endedAt - start.startedAt).toBe(end.durationMs);
      }
    };

    // 【補足】プロバイダー呼び出しより前に started が通知されていること（generate の中で確認）、
    // テレメトリ無効でもライフサイクルは動き、api_response ログの execution_id と一致すること。
    it('publishes start before the provider and succeeds with telemetry disabled', async () => {
      vi.mocked(isTelemetrySdkInitialized).mockReturnValue(false);
      const config = createConfig({ logPrompts: false });
      const generate = vi.fn(async () => {
        expect(events(config)).toHaveLength(1);
        expect(events(config)[0]).toMatchObject({ phase: 'started' });
        return resp('response');
      });
      await runContent(generate, 'lifecycle-success', { config });
      expectEnded(config, 'success');
      expect(loggedResponse().execution_id).toBe(events(config)[0].executionId);
    });

    // 【補足】最後まで消費したストリームは（チャンク 0 件でも）success で終わること。
    it.each([false, true])(
      'succeeds for a consumed stream, empty=%s',
      async (empty) => {
        const config = createConfig();
        await runStream(
          empty ? streams() : streams(resp('stream-response')),
          'lifecycle-stream',
          { config },
        );
        expectEnded(config, 'success');
      },
    );

    // 【補足】非ストリーミング呼び出しの失敗、ストリームを開く段階の失敗、反復途中の失敗のいずれでも
    // error で 1 回だけ終わること。`as const` は配列をリテラル型のタプルとして扱わせる指定。
    it.each(['content', 'stream', 'iteration'] as const)(
      'ends once when %s fails',
      async (path) => {
        const config = createConfig();
        const error = new Error('provider failed');
        const operation =
          path === 'content'
            ? runContent(rejecting(error), 'lifecycle-failure', { config })
            : path === 'stream'
              ? openStream(rejecting(error), 'lifecycle-failure', { config })
              : runStream(
                  failingStream(error, resp('partial')),
                  'lifecycle-failure',
                  { config },
                );
        await expect(operation).rejects.toBe(error);
        expectEnded(config, 'error');
      },
    );

    // 【補足】abort() を呼んだ時点ではまだ ended を出さず、プロバイダーが実際に終了（AbortError）してから
    // cancelled で終わること。中断要求と実際の終了を区別するため。
    it('confirms cancellation when an aborted provider actually exits', async () => {
      const config = createConfig();
      const abort = new AbortController();
      const gate = deferred();
      const generate = vi.fn(async () => {
        await gate.promise;
        throw userAbort();
      });
      const pending = runContent(generate, 'lifecycle-abort', {
        config,
        request: helloRequest({ abortSignal: abort.signal }),
      });
      abort.abort();
      expect(events(config).map((event) => event.phase)).toEqual(['started']);
      gate.resolve();
      await expect(pending).rejects.toBeInstanceOf(APIUserAbortError);
      expectEnded(config, 'cancelled');
    });

    // 【補足】ストリーミングでも同様に、中断後に反復が AbortError で抜けた時点で cancelled になること。
    it('confirms cancellation when stream iteration exits after abort', async () => {
      const config = createConfig();
      const abort = new AbortController();
      const iterator = await openStream(
        failingStream(userAbort(), resp('partial')),
        'lifecycle-stream-abort',
        { config, request: helloRequest({ abortSignal: abort.signal }) },
      );
      await iterator.next();
      abort.abort();
      expect(events(config)).toHaveLength(1);
      await expect(iterator.next()).rejects.toBeInstanceOf(APIUserAbortError);
      expectEnded(config, 'cancelled');
    });

    // 【補足】消費側が return() でストリームを閉じたら、元のストリーム（source）にも return を伝えて閉じ、
    // interrupted（reason: consumer_closed）で 1 回だけ終わること。エラーログは出さない。
    it.each([false, true])(
      'requests source return and ends once after iteration=%s',
      async (iterated) => {
        const config = createConfig();
        const source = streamOf(resp('first'), resp('second'));
        const close = vi.spyOn(source, 'return');
        const iterator = await openStream(
          resolving(source),
          'lifecycle-return',
          { config },
        );
        if (iterated) await iterator.next();
        await iterator.return(undefined);
        await iterator.return(undefined);
        expect(close).toHaveBeenCalled();
        expectEnded(config, 'interrupted');
        expect(events(config)[1]).toMatchObject({ reason: 'consumer_closed' });
        expect(logApiError).not.toHaveBeenCalled();
      },
    );

    // 【補足】最初の next() より前に消費側が throw(error) した場合も、source を閉じて error で終わること。
    it('reports an injected failure before the first next and requests source return', async () => {
      const config = createConfig();
      const source = streamOf(resp('unconsumed'));
      const close = vi.spyOn(source, 'return');
      const iterator = await openStream(resolving(source), 'lifecycle-throw', {
        config,
      });
      const error = new Error('consumer failed');
      await expect(iterator.throw(error)).rejects.toBe(error);
      expect(close).toHaveBeenCalledWith(undefined);
      expectEnded(config, 'error');
    });

    // 【補足】中断済みの状態で消費側が AbortError を throw した場合は cancelled として終わること。
    it('confirms an injected abort before the first next after requesting source return', async () => {
      const config = createConfig();
      const abort = new AbortController();
      const source = streamOf(resp('unconsumed'));
      const close = vi.spyOn(source, 'return');
      const iterator = await openStream(
        resolving(source),
        'lifecycle-throw-abort',
        {
          config,
          request: helloRequest({ abortSignal: abort.signal }),
        },
      );
      abort.abort();
      const error = userAbort();
      await expect(iterator.throw(error)).rejects.toBe(error);
      expect(close).toHaveBeenCalledWith(undefined);
      expectEnded(config, 'cancelled');
    });

    // 【補足】source の後始末（return）自体が失敗した場合は、中断済みであってもその後始末エラーを優先して投げ、
    // error として終わること（後始末の失敗を握りつぶさない）。
    it.each(['return', 'throw'] as const)(
      'preserves a source cleanup error on early %s despite an aborted signal',
      async (operation) => {
        const config = createConfig();
        const abort = new AbortController();
        const source = streamOf(resp('unconsumed'));
        const cleanupError = new Error('cleanup failed');
        vi.spyOn(source, 'return').mockRejectedValue(cleanupError);
        const iterator = await openStream(
          resolving(source),
          'lifecycle-cleanup-error',
          {
            config,
            request: helloRequest({ abortSignal: abort.signal }),
          },
        );
        abort.abort();
        const result =
          operation === 'throw'
            ? iterator.throw(userAbort())
            : iterator.return(undefined);
        await expect(result).rejects.toBe(cleanupError);
        expectEnded(config, 'error');
      },
    );

    // 【補足】開いただけで消費も close もしていないストリームを「完了」と宣言しないこと（started のまま）。
    it('does not declare an unconsumed and unclosed stream complete', async () => {
      const config = createConfig();
      const iterator = await openStream(
        streams(resp('unconsumed')),
        'lifecycle-abandoned',
        { config },
      );
      expect(events(config).map((event) => event.phase)).toEqual(['started']);
      await iterator.return(undefined);
      expectEnded(config, 'interrupted');
    });

    // 【補足】スパンの 5 分アイドルタイマーが発火してスパンが閉じられても、リクエストライフサイクルは終わらせず、
    // その後ストリームが正常に完了したら success で終わること（スパンとライフサイクルは独立）。
    it('continues request lifecycle after the span idle timer fires', async () => {
      const config = createConfig();
      const idle = captureIdleTimeout();
      const gate = deferred();
      try {
        const iterator = await openStream(
          resolving(
            (async function* () {
              yield resp('first');
              await gate.promise;
              yield resp('late');
            })(),
          ),
          'lifecycle-idle',
          { config },
        );
        await iterator.next();
        expect(idle.callback).toBeDefined();
        idle.callback?.();
        expect(events(config).map((event) => event.phase)).toEqual(['started']);
        gate.resolve();
        expect((await iterator.next()).done).toBe(false);
        expect((await iterator.next()).done).toBe(true);
        expectEnded(config, 'success');
      } finally {
        gate.resolve();
        idle.restore();
      }
    });

    // 【補足】アイドルタイマー発火 → 中断 の後の終わり方（AbortError / return / 正常終了 / プロバイダーエラー）ごとに、
    // プロバイダーエラーだけは error、それ以外は cancelled と分類されること。
    it.each(['abort-error', 'return', 'done', 'provider-error'] as const)(
      'classifies %s after idle then cancellation',
      async (exit) => {
        const config = createConfig();
        const abort = new AbortController();
        const idle = captureIdleTimeout();
        const error =
          exit === 'provider-error'
            ? new Error('provider failed')
            : userAbort();
        try {
          const iterator = await openStream(
            resolving(
              (async function* () {
                yield resp('first');
                if (exit === 'abort-error' || exit === 'provider-error')
                  throw error;
              })(),
            ),
            'lifecycle-idle-abort',
            { config, request: helloRequest({ abortSignal: abort.signal }) },
          );
          await iterator.next();
          expect(idle.callback).toBeDefined();
          idle.callback!();
          abort.abort();
          expect(events(config)).toHaveLength(1);
          if (exit === 'return') await iterator.return(undefined);
          else if (exit === 'done')
            expect((await iterator.next()).done).toBe(true);
          else await expect(iterator.next()).rejects.toBe(error);
          expectEnded(
            config,
            exit === 'provider-error' ? 'error' : 'cancelled',
          );
        } finally {
          idle.restore();
        }
      },
    );

    // 【補足】ストリームが完了して success が確定した後、OpenAI ログ記録の待ち中に中断されても success のままであること。
    it('retains success when cancellation follows completion during logging', async () => {
      const config = createConfig();
      const abort = new AbortController();
      const loggingEntered = deferred();
      const loggingGate = deferred();
      const generator = makeGenerator(
        { stream: streams(resp('complete')) },
        { enableOpenAILogging: true },
        config,
      );
      openaiLogger().logInteraction.mockImplementationOnce(() => {
        loggingEntered.resolve();
        return loggingGate.promise;
      });
      const iterator = await generator.generateContentStream(
        helloRequest({ abortSignal: abort.signal }),
        'lifecycle-completed-abort',
      );
      await iterator.next();
      const pending = iterator.next();
      try {
        await loggingEntered.promise;
        expectEnded(config, 'success');
        abort.abort();
        loggingGate.resolve();
        expect((await pending).done).toBe(true);
        expectEnded(config, 'success');
      } finally {
        loggingGate.resolve();
      }
    });

    // 【補足】プロバイダー失敗時、遅い OpenAI ログ記録の完了を待たずに ended（error）を出すこと。
    // 終了時刻・所要時間はログ記録前の時刻で確定し、後から時計を進めても変わらない（同一イベントオブジェクト）。
    it('ends a provider failure before delayed OpenAI logging completes', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      const config = createConfig();
      const providerError = new Error('provider failed');
      const loggingEntered = deferred();
      const loggingGate = deferred();
      const generator = makeGenerator(
        { stream: failingStream(providerError) },
        { enableOpenAILogging: true },
        config,
      );
      openaiLogger().logInteraction.mockImplementationOnce(() => {
        loggingEntered.resolve();
        return loggingGate.promise;
      });
      const iterator = await generator.generateContentStream(
        helloRequest(),
        'lifecycle-delayed-error-log',
      );
      const pending = iterator.next();
      try {
        await loggingEntered.promise;
        expectEnded(config, 'error');
        const end = events(config)[1];
        expect(end).toMatchObject({ endedAt: 10_000, durationMs: 0 });
        vi.setSystemTime(40_000);
        expect(events(config)).toHaveLength(2);
        loggingGate.resolve();
        await expect(pending).rejects.toBe(providerError);
        expectEnded(config, 'error');
        expect(events(config)[1]).toBe(end);
      } finally {
        loggingGate.resolve();
      }
    });

    // 【補足】同じ promptId・同じ応答の 2 リクエストを並行させ、完了順が逆転しても executionId で区別され、
    // それぞれの started / ended が正しく対応すること。
    it('keeps concurrent identical prompts distinct when completion order reverses', async () => {
      const config = createConfig();
      const firstGate = deferred();
      const secondGate = deferred();
      const generate = vi
        .fn()
        .mockImplementationOnce(async () => {
          await firstGate.promise;
          return resp('same-response');
        })
        .mockImplementationOnce(async () => {
          await secondGate.promise;
          return resp('same-response');
        });
      const generator = makeGenerator({ generate }, undefined, config);
      const first = generator.generateContent(helloRequest(), 'same-prompt');
      const second = generator.generateContent(helloRequest(), 'same-prompt');
      const [firstStart, secondStart] = events(config);
      expect(firstStart.executionId).not.toBe(secondStart.executionId);
      secondGate.resolve();
      await second;
      firstGate.resolve();
      await first;
      expect(
        events(config).map((event) => [event.executionId, event.phase]),
      ).toEqual([
        [firstStart.executionId, 'started'],
        [secondStart.executionId, 'started'],
        [secondStart.executionId, 'ended'],
        [firstStart.executionId, 'ended'],
      ]);
      expect(events(config).slice(2)).toEqual([
        expect.objectContaining({ outcome: 'success' }),
        expect.objectContaining({ outcome: 'success' }),
      ]);
    });
  });

  // 【補足】LLM スパン作成時に、所有する Config のセッション ID・ユーザー ID が渡されること。
  it('passes the owning config identity to a standalone LLM span', async () => {
    await runContent(resolving(resp('resp-owner')), 'owner-prompt', {
      request: textRequest('hello'),
      config: createConfig({
        sessionId: 'owner-session',
        userId: 'owner-user',
      }),
    });

    expect(startLLMRequestSpanWithContext).toHaveBeenCalledWith(
      'test-model',
      'owner-prompt',
      expect.objectContaining({
        sessionId: 'owner-session',
        userId: 'owner-user',
      }),
    );
  });

  // 【補足】非ストリーミング要求の開始前に、コンテキスト使用量スナップショット（context-usage-snapshot.ts）を
  // 作ってスパンのオプションに渡すこと。
  it('snapshots context usage before a non-stream request starts', async () => {
    await runContent(resolving(resp('resp-context')), 'context-prompt', {
      request: textRequest('hello', 'test-model', {
        systemInstruction: 'system',
      }),
      overrides: { contextWindowSize: 100_000 },
    });

    expect(spanOptions()?.contextUsage).toMatchObject({
      version: 1,
      window_size_tokens: 100_000,
      breakdown: { system_prompt_tokens: 2, messages_tokens: 2 },
      estimated: true,
    });
  });

  // 【補足】実行中にモデルを切り替え（contextWindowSize が変わる）たら、次の要求からは新しい値を使うこと。
  // 生成時の値をキャッシュせず、毎回 ContentGeneratorConfig を読み直していることの確認。
  it('reads the live context window after a hot model switch', async () => {
    const generatorConfig = {
      model: 'test-model',
      authType: AuthType.QWEN_OAUTH,
      contextWindowSize: 1_000_000,
    };
    const generator = new LoggingContentGenerator(
      createWrappedGenerator(resolving(resp('resp-context')), vi.fn()),
      createConfig(),
      generatorConfig,
    );
    const request = textRequest('hello');

    await generator.generateContent(request, 'before-model-switch');
    generatorConfig.contextWindowSize = 262_144;
    await generator.generateContent(request, 'after-model-switch');

    expect(spanOptions(0)?.contextUsage?.window_size_tokens).toBe(1_000_000);
    expect(spanOptions(1)?.contextUsage?.window_size_tokens).toBe(262_144);
  });

  // 【補足】ストリーミングでも反復開始前にスナップショットを作ること。
  it('snapshots context usage before a stream is iterated', async () => {
    const stream = await openStream(
      streams(resp('resp-context')),
      'context-stream-prompt',
      {
        request: textRequest('hello'),
        overrides: { contextWindowSize: 100_000 },
      },
    );

    expect(spanOptions()?.contextUsage?.window_size_tokens).toBe(100_000);
    await drain(stream); // so span finalization runs （スパンの終了処理を走らせるため）
  });

  // 【補足】テレメトリ無効でも、api_request と api_response のログが同じ UUID 形式の execution_id を共有すること。
  it('shares one execution identity across request and response with telemetry disabled', async () => {
    vi.mocked(isTelemetrySdkInitialized).mockReturnValue(false);
    await runContent(resolving(resp('shared-response')), 'same-prompt');
    expect(loggedRequest().execution_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(loggedResponse().execution_id).toBe(loggedRequest().execution_id);
  });

  // 【補足】promptId も応答 ID も同じストリームを重ねて開いても、execution_id で区別されること。
  it('keeps overlapping streams distinct even with identical prompt and response IDs', async () => {
    const generator = makeGenerator({
      stream: vi.fn().mockImplementation(async () =>
        (async function* () {
          yield resp('same-response');
        })(),
      ),
    });
    const first = await generator.generateContentStream(
      helloRequest(),
      'same-prompt',
    );
    const second = await generator.generateContentStream(
      helloRequest(),
      'same-prompt',
    );
    const ids = vi
      .mocked(logApiRequest)
      .mock.calls.map((call) => call[1].execution_id);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).not.toBe(ids[0]);
    await collect(second);
    await collect(first);
    expect(
      vi.mocked(logApiResponse).mock.calls.map((call) => call[1].execution_id),
    ).toEqual([ids[1], ids[0]]);
  });

  // 【補足】プロバイダー失敗時の api_error ログも、api_request と同じ execution_id を持つこと。
  it('keeps the request identity on provider failure', async () => {
    await expect(
      runContent(
        vi.fn().mockRejectedValue(new Error('provider failed')),
        'failed-prompt',
      ),
    ).rejects.toThrow('provider failed');
    expect(loggedError().execution_id).toBe(loggedRequest().execution_id);
    expect(loggedError().execution_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  // 【補足】テレメトリ無効時はコンテキスト使用量スナップショットを作らない（無駄な計算を省く）。
  it('skips context snapshot work when telemetry is disabled', async () => {
    vi.mocked(isTelemetrySdkInitialized).mockReturnValue(false);
    await runContent(
      resolving(resp('resp-context')),
      'context-disabled-prompt',
      {
        request: textRequest('hello'),
      },
    );

    expect(spanOptions()?.contextUsage).toBeUndefined();
  });

  // 【補足】スパンのコンテキストが論理的な親セッション（例: サブエージェントの親）を示す場合、
  // API ログのセッション ID には Config の値ではなく、その親セッション ID を使うこと。
  it('uses the final logical-parent session for API logs', async () => {
    vi.mocked(startLLMRequestSpanWithContext).mockImplementationOnce(
      (model, promptId, options) => {
        const span = createOwnedLlmSpan(model, promptId, {
          ...options,
          sessionId: 'parent-session',
        });
        return {
          span: span as never,
          context: {
            label: span.__spanName,
            span,
            getValue: () => 'parent-session',
          } as never,
        };
      },
    );
    await runContent(resolving(resp('resp-parent')), 'parent-prompt', {
      request: textRequest('hello'),
      config: createConfig({ sessionId: 'different-owner' }),
    });

    expect(logApiRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'parent-session',
    );
    expect(logApiResponse).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'parent-session',
      undefined,
    );
  });

  // 【補足】ストリームを開いた時点のセッション ID を記録し、反復中に Config のセッションが変わっても
  // 開いた時点の値（stream-session-B）を使うこと。反復やレスポンスログが LLM スパンのコンテキスト内で動き、
  // 終了後はルートコンテキストに戻ることも確認する。
  it('snapshots the owning identity before stream iteration', async () => {
    const iterationContexts: string[] = [];
    const responseLogContexts: string[] = [];
    vi.mocked(logApiResponse).mockImplementationOnce(() => {
      responseLogContexts.push(activeOtelContext.current);
    });
    let activeSessionId = 'stream-session-B';
    const config = createConfig({ userId: 'stream-user' });
    vi.spyOn(config, 'getSessionId').mockImplementation(() => activeSessionId);

    const stream = await openStream(
      vi.fn().mockImplementation(async () =>
        (async function* () {
          iterationContexts.push(activeOtelContext.current);
          yield resp('resp-stream');
        })(),
      ),
      'stream-owner-prompt',
      { request: textRequest('hello'), config },
    );
    activeSessionId = 'stream-session-C';
    await drain(stream); // runs every logging and span finalization path （ログ記録とスパン終了処理のすべての経路を走らせる）

    expect(startLLMRequestSpanWithContext).toHaveBeenCalledWith(
      'test-model',
      'stream-owner-prompt',
      expect.objectContaining({
        sessionId: 'stream-session-B',
        userId: 'stream-user',
      }),
    );
    expect(iterationContexts).toEqual(['qwen-code.llm_request']);
    expect(responseLogContexts).toEqual(['qwen-code.llm_request']);
    expect(logApiRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'stream-session-B',
    );
    expect(logApiResponse).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'stream-session-B',
      undefined,
    );
    expect(activeOtelContext.current).toBe('root');
  });

  // 【補足】基本経路の総合テスト: api_request / api_response のログ、思考（thought）Part の正規化
  // （リクエスト側の thought フィールドや null Part を取り除く）、OpenAI 形式でのやり取りのファイル記録を検証する。
  it('logs request/response, normalizes thought parts, and logs OpenAI interaction', async () => {
    const generator = makeGenerator(
      {
        generate: resolving(
          createResponse(
            'resp-1',
            'model-v2',
            [{ text: 'ok' }, { text: 'hidden thought', thought: true }],
            usage(3, 5),
            'STOP',
          ),
        ),
      },
      {
        enableOpenAILogging: true,
        openAILoggingDir: 'logs',
        schemaCompliance: 'openapi_30',
      },
      createConfig({ authType: AuthType.USE_ANTHROPIC }),
    );

    const request = {
      model: 'test-model',
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'Hello', thought: 'internal' },
            {
              functionCall: { id: 'call-1', name: 'tool', args: '{}' },
              thought: 'strip-me',
            },
            null,
          ],
        },
      ],
      config: {
        temperature: 0.3,
        topP: 0.9,
        maxOutputTokens: 256,
        presencePenalty: 0.2,
        frequencyPenalty: 0.1,
        tools: [
          {
            functionDeclarations: [
              { name: 'tool', description: 'desc', parameters: {} },
            ],
          },
        ],
      },
    } as unknown as GenerateContentParameters;

    const response = await generator.generateContent(request, 'prompt-1');

    // 【補足】ログ上のリクエストでは、テキスト Part の thought は `[Thought: ...]` として本文に連結され、
    // functionCall Part の thought は取り除かれ、null Part は除外される。
    // OpenAI 形式の記録では、温度などのサンプリング設定が snake_case（top_p, max_tokens など）に変換される。
    expect(response.responseId).toBe('resp-1');
    expect(logApiRequest).toHaveBeenCalledTimes(1);
    const loggedContents = JSON.parse(loggedRequest().request_text || '[]');
    expect(loggedContents[0].parts[0]).toEqual({
      text: 'Hello\n[Thought: internal]',
    });
    expect(loggedContents[0].parts[1]).toEqual({
      functionCall: { id: 'call-1', name: 'tool', args: '{}' },
    });

    expect(logApiResponse).toHaveBeenCalledTimes(1);
    const responseEvent = loggedResponse();
    expect(responseEvent.response_id).toBe('resp-1');
    expect(responseEvent.model).toBe('model-v2');
    expect(llmSpan().attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
    });
    expect(llmSpan().endMetadata).toMatchObject({
      responseModel: 'model-v2',
      finishReasons: ['STOP'],
    });
    expect(responseEvent.prompt_id).toBe('prompt-1');
    expect(responseEvent.auth_type).toBe(AuthType.USE_OPENAI);
    expect(responseEvent.input_token_count).toBe(3);
    expect(responseEvent.response_text).toBe('ok');

    expect(convertLlmRequestToOpenAISpy).toHaveBeenCalledTimes(1);
    expect(convertLlmToolsToOpenAISpy).toHaveBeenCalledTimes(1);
    expect(convertLlmResponseToOpenAISpy).toHaveBeenCalledTimes(1);

    expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);
    const [openaiRequest, openaiResponse, openaiError] =
      openaiLogger().logInteraction.mock.calls[0];
    expect(openaiRequest).toEqual(
      expect.objectContaining({
        model: 'test-model',
        messages: [{ role: 'user', content: 'converted' }],
        tools: [{ type: 'function', function: { name: 'tool' } }],
        temperature: 0.3,
        top_p: 0.9,
        max_tokens: 256,
        presence_penalty: 0.2,
        frequency_penalty: 0.1,
      }),
    );
    expect(openaiResponse).toEqual({
      id: 'openai-response',
      object: 'chat.completion',
      created: 123456789,
      model: 'test-model',
      choices: [],
    });
    expect(openaiError).toBeUndefined();
  });

  /** Runs one call with `logPrompts` set; a stream is drained so response logging finalizes. （`logPrompts` を設定して 1 回呼び出す。ストリームは応答ログが確定するよう最後まで消費する） */
  const runWithLogPrompts = async (stream: boolean, logPrompts: boolean) => {
    const marker = logPrompts ? 'KEEP' : 'SENSITIVE';
    const tag = `${stream ? 'stream-' : ''}${logPrompts ? '' : 'no'}prompts`;
    const response = resp(`resp-${tag}`, `${marker}_RESPONSE_MARKER`);
    const options = {
      request: textRequest(`${marker}_REQUEST_MARKER`),
      config: createConfig({ logPrompts }),
    };
    if (stream) await runStream(streams(response), `prompt-${tag}`, options);
    else await runContent(resolving(response), `prompt-${tag}`, options);
  };

  // 【補足】logPrompts が false（プロンプト内容をテレメトリに含めない設定）なら、非ストリーミング・ストリーミング
  // どちらでも request_text / response_text をログに含めないこと（プライバシー保護）。
  it.each([
    [
      'omits request_text and response_text from API telemetry when logPrompts is false',
      false,
    ],
    [
      'omits request_text and response_text from API telemetry for streaming when logPrompts is false',
      true,
    ],
  ] as const)('%s', async (_title, stream) => {
    await runWithLogPrompts(stream, false);

    expect(logApiRequest).toHaveBeenCalledTimes(1);
    expect(loggedRequest().request_text).toBeUndefined();
    expect(logApiResponse).toHaveBeenCalledTimes(1);
    expect(loggedResponse().response_text).toBeUndefined();
  });

  // 【補足】logPrompts が true なら request_text / response_text を含めること。
  // ストリーミングでは応答が連結されるので完全一致ではなく toContain で確認する。
  // `expect(x)[responseMatcher](...)` はマッチャー名を文字列で動的に選ぶ書き方。
  it.each([
    [
      'keeps request_text and response_text in API telemetry when logPrompts is true',
      false,
      'toBe',
    ],
    [
      'keeps request_text and response_text in API telemetry for streaming when logPrompts is true',
      true,
      'toContain',
    ],
  ] as const)('%s', async (_title, stream, responseMatcher) => {
    await runWithLogPrompts(stream, true);

    expect(loggedRequest().request_text).toContain('KEEP_REQUEST_MARKER');
    expect(loggedResponse().response_text)[responseMatcher](
      'KEEP_RESPONSE_MARKER',
    );
  });

  // 【補足】非ストリーミング成功時、LLM スパンを model / prompt_id 属性付きで作り、エラーステータスなしで終了し、
  // GenAI 交換を成功（true）で確定すること。
  it('creates and closes the non-stream API span on success', async () => {
    await runContent(resolving(resp('resp-span')), 'prompt-span');

    const spanRecord = llmSpan();
    expect(spanRecord.attributes).toMatchObject({
      model: 'test-model',
      prompt_id: 'prompt-span',
    });
    expect(spanRecord.statuses).toEqual([]);
    expect(spanRecord.ended).toBe(true);
    expect(lastFinalize()).toHaveBeenCalledWith(true);
  });

  // 【補足】プロバイダーが中断を握りつぶして（例外を投げずに）部分応答を返した場合でも、signal が中断済みなら
  // キャンセルとして記録し、api_response ログは出さないこと。
  it('records cancellation when a non-stream provider resolves after swallowing an abort', async () => {
    const abortController = new AbortController();
    const response = resp('resp-cancelled', 'partial');
    await runContent(
      vi.fn().mockImplementation(async () => {
        abortController.abort();
        return response;
      }),
      'prompt-swallowed-abort',
      { request: helloRequest({ abortSignal: abortController.signal }) },
    );

    expect(llmSpan().endMetadata).toMatchObject(CANCELLED);
    expect(logApiResponse).not.toHaveBeenCalled();
    expect(lastFinalize()).toHaveBeenCalledWith(false);
  });

  // 【補足】プロバイダー完了後（ログ記録中）に中断されても、成功の記録をキャンセルに書き換えないこと。
  it('does not let a non-stream abort after provider completion rewrite success', async () => {
    const abortController = new AbortController();
    vi.mocked(logApiResponse).mockImplementationOnce(() =>
      abortController.abort(),
    );
    await runContent(
      resolving(resp('resp-complete', 'done')),
      'prompt-complete-before-abort',
      { request: helloRequest({ abortSignal: abortController.signal }) },
    );

    expect(llmSpan().endMetadata).toMatchObject({
      success: true,
      cancelled: false,
    });
    expect(lastFinalize()).toHaveBeenCalledWith(true);
  });

  // 【補足】gen_ai.output.type（responseMimeType から求める出力形式）は、Gemini / Vertex の通信形式のときだけ記録する。
  // 認証種別ごとに gen_ai.provider.name（gcp.gemini / gcp.vertex_ai）や operation.name も変わることを確認する。
  it('emits output type only for Gemini and Vertex wire configurations', async () => {
    const request = helloRequest(
      { responseMimeType: 'application/json' },
      'request-model',
    );
    const run = (authType: AuthType, promptId: string) =>
      runContent(resolving(resp('response', 'ok', 'actual-model')), promptId, {
        request,
        overrides: { model: 'request-model', authType },
      });

    await run(AuthType.USE_GEMINI, 'g');
    await run(AuthType.USE_VERTEX_AI, 'v');
    await run(AuthType.USE_OPENAI, 'o');

    expect(loggingSpanRecords[0]!.attributes).toMatchObject({
      'gen_ai.operation.name': 'generate_content',
      'gen_ai.provider.name': 'gcp.gemini',
      'gen_ai.output.type': 'json',
    });
    expect(loggingSpanRecords[1]!.attributes).toMatchObject({
      'gen_ai.operation.name': 'generate_content',
      'gen_ai.provider.name': 'gcp.vertex_ai',
      'gen_ai.output.type': 'json',
    });
    expect(
      loggingSpanRecords[2]!.attributes['gen_ai.output.type'],
    ).toBeUndefined();
  });

  // 【補足】複数候補（candidates）の終了理由は、配列の並びではなく候補の index 順に並べて記録すること。
  // また応答のモデル名（actual-model）を responseModel として記録する。
  it('orders non-stream finish reasons by candidate index', async () => {
    const response = createResponse(
      'response',
      'actual-model',
      [{ text: 'first' }],
      undefined,
      'MAX_TOKENS',
    );
    response.candidates = [
      { ...response.candidates![0]!, index: 1 },
      { ...response.candidates![0]!, index: 0, finishReason: 'STOP' as never },
    ];
    await runContent(resolving(response), 'prompt', {
      request: helloRequest(undefined, 'request-model'),
      overrides: { model: 'request-model' },
    });

    expect(llmSpan().endMetadata).toMatchObject({
      responseModel: 'actual-model',
      finishReasons: ['STOP', 'MAX_TOKENS'],
    });
  });

  // 【補足】非ストリーミングのスパンにはストリーム関連の属性（gen_ai.request.stream、TTFC）を付けないこと。
  it('omits standard stream attributes from non-stream LLM spans', async () => {
    await runContent(resolving(resp('resp')), 'prompt-stream-attr');

    const { attributes } = llmSpan();
    expect(attributes['gen_ai.request.stream']).toBeUndefined();
    expect(attributes['llm_request.stream']).toBeUndefined();
    expect(attributes[TTFC]).toBeUndefined();
  });

  // 【補足】ストリーミングのスパンには標準属性 gen_ai.request.stream = true と TTFC を付け、
  // 旧来の独自属性 llm_request.stream は付けないこと。
  it('marks streaming LLM spans with the standard stream attributes', async () => {
    await runStream(streams(resp('resp-1')), 'prompt-stream-attr');

    const { attributes } = llmSpan();
    expect(attributes['gen_ai.request.stream']).toBe(true);
    expect(attributes['llm_request.stream']).toBeUndefined();
    expect(attributes[TTFC]).toBeGreaterThanOrEqual(0);
  });

  // 【補足】非ストリーミング成功時に、入出力トークン数・所要時間、およびキャッシュ済み入力トークン数が
  // プロバイダーから報告されたかどうか（setGenAiUsageProvenance で付けた由来情報）をスパン終了処理に渡すこと。
  it('forwards token counts and duration to endLLMRequestSpan on non-stream success', async () => {
    const usageMetadata = usage(42, 17, 59, 0);
    setGenAiUsageProvenance(usageMetadata, {
      cachedInputTokensReported: false,
    });
    await runContent(
      resolving(
        createResponse('resp', 'test-model', [{ text: 'ok' }], usageMetadata),
      ),
      'prompt-meta',
    );

    const { endMetadata } = llmSpan();
    expect(endMetadata).toMatchObject({
      success: true,
      inputTokens: 42,
      outputTokens: 17,
      cachedInputTokensReported: false,
    });
    expect(endMetadata!.durationMs).toBeGreaterThanOrEqual(0);
  });

  // 【補足】非ストリーミング失敗時に、失敗メタデータと、GenAI 交換の finalize が返した終了理由をスパンに渡すこと。
  it('forwards error metadata to endLLMRequestSpan on non-stream failure', async () => {
    genAiExchangeState.finalizeResult = ['raw-error'];
    await expect(
      runContent(rejecting(new Error('upstream-down')), 'prompt-err'),
    ).rejects.toThrow('upstream-down');

    expect(llmSpan().endMetadata).toMatchObject({
      success: false,
      error: 'API call failed',
      finishReasons: ['raw-error'],
    });
    expect(lastFinalize()).toHaveBeenCalledWith(false);
  });

  it('does not emit an api_error event when the user cancelled the request', async () => {
    // A user cancel surfaces as the SDK's APIUserAbortError with the caller's
    // signal aborted; the span already records it, so it must not also be a
    // qwen-code.api_error. Regression for #8356 at the layer the bug is about:
    // the util-level isAbortError fix alone does not gate this telemetry path.
    //
    // 日本語
    // ユーザーによるキャンセルは、呼び出し元の signal が中断済みの状態で SDK の APIUserAbortError として現れる。
    // スパンが既にそれを記録しているので、qwen-code.api_error としても出してはならない。
    // バグが関わる層での #8356 の回帰テスト: ユーティリティ層の isAbortError 修正だけでは、
    // このテレメトリ経路を抑止できない。
    await expect(
      runContent(rejecting(userAbort()), 'prompt-cancel', {
        request: helloRequest({ abortSignal: AbortSignal.abort() }),
      }),
    ).rejects.toBeInstanceOf(APIUserAbortError);

    expect(logApiError).not.toHaveBeenCalled();
    const spanRecord = llmSpan();
    expect(spanRecord.endMetadata).toMatchObject(CANCELLED);
    expect(spanRecord.statuses).toHaveLength(0);
  });

  // The gate is scoped to genuine user cancels, so each remaining cell of its
  // truth table must still report the failure.
  // この抑止（gate）は本物のユーザーキャンセルに限定されるので、真理値表の残りのマスはすべて
  // 引き続き失敗として報告しなければならない。
  // 【補足】判定条件は「エラーが中断の形をしている」かつ「呼び出し元の signal が中断済み」の両方。
  // 下の 4 ケースはどちらか一方しか満たさない（または signal 自体が無い）ので api_error を出す。
  it.each([
    // A non-abort failure with no aborted signal at all.
    // 中断ではない失敗で、signal も一切中断されていない。
    [
      'still emits an api_error event for a real failure that is not a cancel',
      new Error('upstream-down'),
      undefined,
      'toThrow',
      'upstream-down',
    ],
    // An abort-shaped error can come from the network rather than the user;
    // with the caller's signal never fired it is a genuine failure, so the
    // gate cannot key on the error shape alone.
    // 中断の形をしたエラーはユーザーではなくネットワークから来ることもある。呼び出し元の signal が
    // 発火していないなら本物の失敗なので、エラーの形だけで判定することはできない。
    [
      'still emits an api_error event for an abort-shaped error the user did not cause',
      userAbort(),
      new AbortController().signal,
      'toBeInstanceOf',
      APIUserAbortError,
    ],
    // A genuine upstream failure landing just as the user cancels is still a
    // real error, so the gate cannot key on the aborted signal alone.
    // ユーザーがキャンセルしたちょうどその時に届いた本物の上流の失敗は、依然として本物のエラーなので、
    // signal が中断済みかどうかだけで判定することもできない。
    [
      'still emits an api_error event for a real failure that races a cancel',
      new Error('rate limited'),
      AbortSignal.abort(),
      'toThrow',
      'rate limited',
    ],
    // No `config.abortSignal` at all: nobody could have cancelled, so an
    // abort-shaped rejection is a real failure. Pins against relaxing the
    // signal check to `?? true`.
    // `config.abortSignal` が一切無い: 誰もキャンセルできなかったので、中断の形をした拒否は本物の失敗である。
    // signal の判定を `?? true`（signal が無ければ中断扱い）に緩めることを防ぐための固定テスト。
    [
      'still emits an api_error event for an abort-shaped error when the request has no signal',
      userAbort(),
      undefined,
      'toBeInstanceOf',
      APIUserAbortError,
    ],
  ] as const)('%s', async (_title, error, abortSignal, matcher, expected) => {
    await expect(
      runContent(rejecting(error), 'prompt-api-error', {
        request: helloRequest(abortSignal && { abortSignal }),
      }),
    ).rejects[matcher](expected as never);

    expect(logApiError).toHaveBeenCalledTimes(1);
  });

  it('does not emit an api_error event when the user cancels during stream setup', async () => {
    // Cancelling before any chunk exists (Esc while the SDK request is still
    // being established) rejects stream *setup*, not the iterator: a call site
    // separate from the non-stream and mid-stream ones. The openai SDK only
    // swallows aborts in the stream iterator, not in the create call, so
    // APIUserAbortError genuinely arrives here. Dropping the signal argument
    // at this site would re-emit the #8356 noise.
    //
    // 日本語
    // チャンクが 1 つも無いうちのキャンセル（SDK の要求がまだ確立中に Esc を押す）は、イテレーターではなく
    // ストリームの「セットアップ」を拒否させる。これは非ストリーミングやストリーム途中とは別の呼び出し箇所である。
    // openai SDK が中断を握りつぶすのはストリームのイテレーター内だけで create 呼び出しでは握りつぶさないので、
    // APIUserAbortError は実際にここへ届く。この箇所で signal 引数を渡し忘れると #8356 のノイズが再発する。
    await expect(
      openStream(rejecting(userAbort()), 'prompt-stream-setup-cancel', {
        request: helloRequest({ abortSignal: AbortSignal.abort() }),
      }),
    ).rejects.toBeInstanceOf(APIUserAbortError);

    expect(logApiError).not.toHaveBeenCalled();
    const spanRecord = llmSpan();
    expect(spanRecord.endMetadata).toMatchObject(CANCELLED);
    expect(spanRecord.statuses).toHaveLength(0);
  });

  /** A stream that yields one chunk, then aborts the request and throws. （チャンクを 1 つ yield した後、要求を中断して例外を投げるストリーム） */
  const openCancelledStream = (error: unknown, promptId: string) => {
    const controller = new AbortController();
    return openStream(
      resolving(
        (async function* () {
          yield resp('resp-1', 'partial');
          controller.abort();
          throw error;
        })(),
      ),
      promptId,
      { request: helloRequest({ abortSignal: controller.signal }) },
    );
  };

  it('does not emit an api_error event when the user cancels mid-stream', async () => {
    // The stream wrapper's catch is a third call site and needs its own
    // coverage. The pinned openai SDK swallows a mid-stream abort
    // (`core/streaming.mjs`: `if (isAbortError(e)) return;`), so an openai
    // stream cancel ends the iterator normally and never reaches this catch;
    // this case keeps the wrapper honest for a provider that does propagate
    // the SDK error. The shape that genuinely lands here is pinned below.
    //
    // 日本語
    // ストリームラッパーの catch は 3 つ目の呼び出し箇所なので、独自の検証が必要。固定バージョンの openai SDK は
    // ストリーム途中の中断を握りつぶす（`core/streaming.mjs`: `if (isAbortError(e)) return;`）ので、openai の
    // ストリームキャンセルはイテレーターを正常終了させ、この catch には届かない。このケースは、SDK のエラーを
    // 実際に伝播させるプロバイダーに対してもラッパーが正しく動くことを保証する。実際にここへ届く形は下で固定する。
    const stream = await openCancelledStream(
      userAbort(),
      'prompt-stream-cancel',
    );

    await expect(drain(stream)).rejects.toBeInstanceOf(APIUserAbortError);
    expect(logApiError).not.toHaveBeenCalled();
  });

  it('does not emit an api_error event for a DOMException-shaped mid-stream cancel', async () => {
    // The real mid-stream cancel shape on the @google/genai path: its SSE
    // reader (`processStreamResponse`) has no abort special-case, so an abort
    // during a read rejects with the fetch DOMException named 'AbortError'.
    // Pins that the gate's `isAbortError` covers the AbortError-name branch
    // at the stream call site, not only the openai `APIUserAbortError`.
    //
    // 日本語
    // @google/genai 経路での実際のストリーム途中キャンセルの形: その SSE リーダー（`processStreamResponse`）には
    // 中断の特別扱いが無いので、読み取り中の中断は fetch の 'AbortError' という名前の DOMException で拒否される。
    // ストリームの呼び出し箇所で、抑止判定の `isAbortError` が openai の `APIUserAbortError` だけでなく
    // 名前が AbortError のエラーの分岐もカバーしていることを固定する。
    const stream = await openCancelledStream(
      new DOMException('The operation was aborted.', 'AbortError'),
      'prompt-stream-cancel-dom',
    );

    await expect(drain(stream)).rejects.toMatchObject({ name: 'AbortError' });
    expect(logApiError).not.toHaveBeenCalled();
    expect(llmSpan().endMetadata).toMatchObject(CANCELLED);
    expect(logApiResponse).not.toHaveBeenCalled();
  });

  // 【補足】ストリームの最後のチャンクを yield した「後」に usageMetadata が付与されるプロバイダーでも、
  // その使用量をスパンに渡すこと（記録をストリーム終了時まで遅らせる必要がある）。
  it('forwards usage attached to the final response after it was yielded', async () => {
    const response = resp('r1', 'a');
    await runStream(
      resolving(
        (async function* () {
          yield response;
          response.usageMetadata = usage(100, 50);
        })(),
      ),
      'prompt-tok',
    );

    expect(llmSpan().endMetadata).toMatchObject({
      success: true,
      inputTokens: 100,
      outputTokens: 50,
    });
    expect(lastFinalize()).toHaveBeenCalledWith(true);
  });

  // 【補足】後から付与された使用量は、その後ストリームが失敗しても失われずに記録されること。
  it('retains late-attached usage when the stream subsequently fails', async () => {
    const response = resp('r1', 'a');
    const stream = await openStream(
      resolving(
        (async function* () {
          yield response;
          response.usageMetadata = usage(10, 5);
          throw new Error('late failure');
        })(),
      ),
      'prompt-late-usage-error',
    );

    await expect(drain(stream)).rejects.toThrow('late failure');
    expect(llmSpan().endMetadata).toMatchObject({
      success: false,
      inputTokens: 10,
      outputTokens: 5,
    });
  });

  // 【補足】2 種類の「最初の応答までの時間」を区別して計測すること:
  //   - TTFC（time to first chunk、標準属性）: 何であれ最初のチャンクが届くまで。performance.now()（単調時計）で計測
  //   - TTFT（time to first token、ユーザーに見える最初のトークンまで）: 空チャンクは除き、テキストのあるチャンクまで。Date.now() で計測
  // ここでは 1 つ目のチャンクが空なので TTFC = 0.1 秒、TTFT = 300ms になる。
  it('separates standard first-chunk timing from user-visible TTFT', async () => {
    let wallClockMs = 0;
    let monotonicClockMs = 0;
    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => wallClockMs);
    const performanceNowSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => monotonicClockMs);
    const streamFn = vi.fn().mockImplementation(async () => {
      wallClockMs = 40;
      monotonicClockMs = 40;
      return (async function* () {
        // The wall clock is deliberately driven apart from the monotonic
        // clock: time_to_first_chunk must come from performance.now()
        // (100ms -> 0.1s), so a mutant reading Date.now() (900ms -> 0.9s)
        // fails the toBeCloseTo(0.1) assertion below instead of passing.
        // 壁時計（Date.now）は意図的に単調時計（performance.now）とずらしてある: time_to_first_chunk は
        // performance.now() から求めなければならない（100ms → 0.1 秒）。誤って Date.now() を読む変異実装
        // （900ms → 0.9 秒）は、下の toBeCloseTo(0.1) のアサーションで見逃されずに失敗する。
        wallClockMs = 900;
        monotonicClockMs = 100;
        yield createResponse('r1', 'test-model', [], usage(10, 0));
        wallClockMs = 300;
        monotonicClockMs = 300;
        yield createResponse(
          'r2',
          'test-model',
          [{ text: 'hi' }],
          usage(10, 2),
        );
      })();
    });

    try {
      await runStream(streamFn, 'prompt-ttft');

      const spanRecord = llmSpan();
      expect(spanRecord.attributes[TTFC]).toBeCloseTo(0.1);
      expect(spanRecord.endMetadata?.ttftMs).toBe(300);
      expect(loggedResponse().ttft_ms).toBe(300);
    } finally {
      dateNowSpy.mockRestore();
      performanceNowSpy.mockRestore();
    }
  });

  /** Runs `chunks`, each arriving at its wall-clock time, then ends at `endMs`. （`chunks` をそれぞれ指定の壁時計時刻に届けて流し、`endMs` で終了する） */
  const runTimedStream = async (
    chunks: Array<[number, GenerateContentResponse]>,
    endMs: number,
  ) => {
    let wallClockMs = 0;
    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => wallClockMs);
    try {
      await runStream(
        resolving(
          (async function* () {
            for (const [atMs, chunk] of chunks) {
              wallClockMs = atMs;
              yield chunk;
            }
            wallClockMs = endMs;
          })(),
        ),
        'prompt-timed',
      );
    } finally {
      dateNowSpy.mockRestore();
    }
  };

  // 【補足】ツール呼び出しだけのストリーム（テキストが無い）では、ツール呼び出しの準備通知
  // （setToolCallPreparations。ツール名が判明した時点）を TTFT とし、完全な呼び出しまでを生成時間とすること。
  it('times a tool-call-only stream from its preparation to the complete call', async () => {
    const preparation = createResponse('r1', 'test-model', []);
    setToolCallPreparations(preparation, [
      { callId: 'call_1', toolName: 'read_file' },
    ]);
    await runTimedStream(
      [
        [800, preparation],
        [
          1200,
          createResponse(
            'r1',
            'test-model',
            [{ functionCall: { id: 'call_1', name: 'read_file', args: {} } }],
            usage(10, 40),
            'STOP',
          ),
        ],
      ],
      1215,
    );

    expect(loggedResponse()).toMatchObject({
      duration_ms: 1215,
      ttft_ms: 800,
      generation_ms: 400,
    });
    expect(llmSpan().endMetadata?.ttftMs).toBe(800);
  });

  // 【補足】TTFT はリクエストを組み立て始めた時点ではなく、最初に送出した時点（markRequestDispatched、
  // request-dispatch.ts）から測ること。2 回目の送出（リトライなど）では起点を動かさない。
  // 組み立て時間（requestBuildMs = 200）や、最初の可視出力までのオフセットも別に記録する。
  it('times TTFT from the first request dispatch, not from before the request is built', async () => {
    let wallClockMs = 0;
    let monotonicClockMs = 0;
    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => wallClockMs);
    const performanceNowSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => monotonicClockMs);
    const streamFn = vi.fn().mockImplementation(async () => {
      wallClockMs = 200;
      monotonicClockMs = 200;
      markRequestDispatched();
      wallClockMs = 250;
      monotonicClockMs = 250;
      markRequestDispatched();
      return (async function* () {
        wallClockMs = 1000;
        monotonicClockMs = 1000;
        yield createResponse('r1', 'test-model', [{ text: 'a' }]);
        wallClockMs = 1500;
        monotonicClockMs = 1500;
        yield createResponse('r1', 'test-model', [{ text: 'b' }]);
        wallClockMs = 1600;
        monotonicClockMs = 1600;
        yield createResponse('r1', 'test-model', [], usage(10, 40), 'STOP');
      })();
    });

    try {
      await runStream(streamFn, 'prompt-dispatch');

      expect(loggedResponse()).toMatchObject({
        duration_ms: 1600,
        ttft_ms: 800,
        generation_ms: 500,
        first_visible_offset_ms: 1000,
      });
      const spanRecord = llmSpan();
      expect(spanRecord.endMetadata).toMatchObject({
        ttftMs: 800,
        requestBuildMs: 200,
        durationMs: 1600,
      });
      expect(spanRecord.attributes[TTFC]).toBeCloseTo(0.8);
    } finally {
      dateNowSpy.mockRestore();
      performanceNowSpy.mockRestore();
    }
  });

  // 【補足】ストリームのセットアップ中に入れ子で別の非ストリーミング要求が送出されても、その送出は
  // 外側の TTFT の起点にしないこと（送出の記録は要求ごとのスコープに閉じている）。
  it('ignores dispatches from a nested non-streaming request during stream setup', async () => {
    let now = 0;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const generator = makeGenerator({
      generate: async () => {
        now = 200;
        markRequestDispatched();
        return resp('inner');
      },
      stream: async () => {
        await generator.generateContent(helloRequest(), 'nested');
        now = 800;
        markRequestDispatched();
        return (async function* () {
          now = 1000;
          yield resp('outer');
        })();
      },
    });

    try {
      await streamFrom(generator, 'outer');
      const responses = vi
        .mocked(logApiResponse)
        .mock.calls.map((call) => call[1]);
      expect(responses.map((response) => response.response_id)).toEqual([
        'inner',
        'outer',
      ]);
      expect(responses[0].ttft_ms).toBeUndefined();
      expect(responses[1].ttft_ms).toBe(200);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  // 【補足】入れ子のストリーム要求が反復中にリトライ送出しても、外側の TTFT の時計を開始させないこと。
  it('keeps a nested stream retry from starting the outer TTFT clock', async () => {
    let now = 0;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const inner = makeGenerator({
      stream: async () => {
        now = 200;
        markRequestDispatched();
        return (async function* () {
          now = 300;
          markRequestDispatched();
          now = 600;
          yield resp('inner');
        })();
      },
    });
    const outer = makeGenerator({
      stream: async () => {
        await streamFrom(inner, 'inner');
        now = 800;
        markRequestDispatched();
        return (async function* () {
          now = 1000;
          yield resp('outer');
        })();
      },
    });

    try {
      await streamFrom(outer, 'outer');

      expect(
        vi.mocked(logApiResponse).mock.calls.map((call) => call[1]),
      ).toMatchObject([
        { response_id: 'inner', ttft_ms: 400 },
        { response_id: 'outer', ttft_ms: 200, first_visible_offset_ms: 1000 },
      ]);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  // 【補足】可視出力がすべて 1 チャンクで届いた場合、生成時間（最初の可視出力から最後の可視出力まで）は 0。
  it('reports zero generation time when all visible output arrives in one chunk', async () => {
    await runTimedStream(
      [
        [900, createResponse('r1', 'test-model', [{ text: 'done' }])],
        [905, createResponse('r1', 'test-model', [], usage(10, 40), 'STOP')],
      ],
      910,
    );

    expect(loggedResponse()).toMatchObject({
      duration_ms: 910,
      ttft_ms: 900,
      generation_ms: 0,
    });
  });

  // 【補足】ストリーミングで、usageMetadata の cachedContentTokenCount（プロンプトキャッシュに当たった入力トークン数）を
  // cachedInputTokens としてスパン終了処理に渡すこと。
  it('forwards cachedInputTokens from usageMetadata to endLLMRequestSpan (Phase 4a)', async () => {
    await runStream(
      streams(
        createResponse(
          'r1',
          'test-model',
          [{ text: 'ok' }],
          usage(100, 20, 160, 40),
        ),
      ),
      'prompt-cache',
    );

    expect(llmSpan().endMetadata).toMatchObject({
      success: true,
      inputTokens: 100,
      cachedInputTokens: 40,
    });
  });

  it('forwards a converter-reported cache creation count to endLLMRequestSpan', async () => {
    // The value only survives because provenance is a WeakMap keyed on the
    // usage object and the stream forwards that same reference. Reading
    // provenance off the converter's own object (which the converter tests
    // do) cannot see a copy, a spread or a JSON round-trip on the way.
    //
    // 日本語
    // この値が残るのは、由来情報（provenance）が usage オブジェクトをキーとする WeakMap に保存されており、
    // ストリームがその同じ参照をそのまま転送しているからに過ぎない。変換器自身のオブジェクトから由来情報を読む
    // （変換器のテストがしていること）だけでは、途中でのコピー・スプレッド・JSON の往復変換を検出できない。
    // 【補足】そこで本物の変換器（convertOpenAIChunkToLlm）で OpenAI の usage.prompt_tokens_details.cache_write_tokens
    // を変換し、LoggingContentGenerator を通った後もキャッシュ作成トークン数が届くことを端から端まで確認する。
    const converted = OpenAIContentConverter.convertOpenAIChunkToLlm(
      {
        object: 'chat.completion.chunk',
        id: 'chunk-cache-write',
        created: 123,
        model: 'test-model',
        choices: [],
        usage: {
          prompt_tokens: 373,
          completion_tokens: 112,
          total_tokens: 485,
          prompt_tokens_details: { cache_write_tokens: 256 },
        },
      } as unknown as OpenAI.Chat.ChatCompletionChunk,
      {
        requestId: 'cache-write-request',
        isStreaming: true,
        toolCallParser: new StreamingToolCallParser(),
        model: 'test-model',
        modalities: { image: true, pdf: true, audio: true, video: true },
        startTime: 0,
      } as Parameters<typeof OpenAIContentConverter.convertOpenAIChunkToLlm>[1],
    );

    await runStream(
      streams(
        createResponse(
          'r1',
          'test-model',
          [{ text: 'ok' }],
          converted.usageMetadata,
        ),
      ),
      'prompt-cache-write',
    );

    expect(llmSpan().endMetadata).toMatchObject({
      inputTokens: 373,
      cacheCreationInputTokens: 256,
    });
  });

  // 【補足】プロバイダーがキャッシュ作成トークン数を返さない場合は、0 ではなく undefined のままにすること。
  it('leaves cache creation unreported when the provider omits the field', async () => {
    const converted = OpenAIContentConverter.convertOpenAIChunkToLlm(
      {
        object: 'chat.completion.chunk',
        id: 'chunk-no-cache-write',
        created: 123,
        model: 'test-model',
        choices: [],
        usage: {
          prompt_tokens: 373,
          completion_tokens: 112,
          total_tokens: 485,
        },
      } as unknown as OpenAI.Chat.ChatCompletionChunk,
      {
        requestId: 'no-cache-write-request',
        isStreaming: true,
        toolCallParser: new StreamingToolCallParser(),
        model: 'test-model',
        modalities: { image: true, pdf: true, audio: true, video: true },
        startTime: 0,
      } as Parameters<typeof OpenAIContentConverter.convertOpenAIChunkToLlm>[1],
    );

    await runStream(
      streams(
        createResponse(
          'r1',
          'test-model',
          [{ text: 'ok' }],
          converted.usageMetadata,
        ),
      ),
      'prompt-no-cache-write',
    );

    // Absent must stay absent: session-tracing writes the attribute only when
    // the value is defined, so a defaulted 0 would emit it on every turn.
    // 無いものは無いままでなければならない: session-tracing は値が定義されているときだけ属性を書くので、
    // 既定値の 0 にしてしまうと毎ターンその属性が出力されてしまう。
    expect(llmSpan().endMetadata!.cacheCreationInputTokens).toBeUndefined();
  });

  // 【補足】ユーザーに見えるチャンクが 1 つも無いストリームでは ttftMs を undefined にすること。
  it('leaves ttftMs undefined when stream yields no user-visible chunks (Phase 4a)', async () => {
    // Only usage-metadata chunks (no text/functionCall/etc): TTFT is only
    // meaningful when content arrives.
    // 使用量メタデータだけのチャンク（テキストや functionCall などが無い）: TTFT は内容が届いたときにだけ意味を持つ。
    // 【補足】一方 TTFC（何であれ最初のチャンク）は記録される。
    await runStream(
      streams(createResponse('r1', 'test-model', [], usage(5, 0))),
      'prompt-no-content',
    );

    const spanRecord = llmSpan();
    expect(spanRecord.endMetadata!.ttftMs).toBeUndefined();
    expect(spanRecord.attributes[TTFC]).toBeGreaterThanOrEqual(0);
    expect(loggedResponse().ttft_ms).toBeUndefined();
  });

  // 【補足】チャンクが 0 件のストリームでは TTFC 属性も付けないこと。
  it('omits first-chunk timing when a stream yields no chunks', async () => {
    await runStream(streams(), 'prompt-empty-stream');

    expect(llmSpan().attributes[TTFC]).toBeUndefined();
  });

  // 【補足】TTFC 属性の setAttribute が失敗しても、チャンクごとに再試行せず（試行は 1 回だけ）、
  // ストリームの内容はそのまま消費側へ流れること。テレメトリの失敗で本処理を乱さないため。
  it('does not retry first-chunk telemetry after setAttribute fails', async () => {
    loggingSpanAttributeFailures.add(TTFC);
    const responses = [
      createResponse('r1', 'test-model', [], usage(5, 0)),
      resp('r2'),
    ];

    const seen = await runStream(
      streams(...responses),
      'prompt-first-chunk-attribute-failure',
    );

    expect(seen).toEqual(responses);
    expect(
      loggingSpanAttributeSetAttempts.filter((key) => key === TTFC),
    ).toHaveLength(1);
    expect(llmSpan().attributes[TTFC]).toBeUndefined();
  });

  // 【補足】非ストリーミングでも cachedInputTokens をスパン終了処理に渡すこと。
  it('forwards cachedInputTokens to endLLMRequestSpan on non-stream success (Phase 4a)', async () => {
    await runContent(
      resolving(
        createResponse(
          'resp-cache',
          'test-model',
          [{ text: 'ok' }],
          usage(100, 30, 190, 60),
        ),
      ),
      'prompt-cache-non-stream',
      { request: { model: 'test-model', contents: 'Hi' } },
    );

    expect(llmSpan().endMetadata).toMatchObject({
      success: true,
      inputTokens: 100,
      outputTokens: 30,
      cachedInputTokens: 60,
    });
  });

  // 【補足】api_response ログや OpenAI ログ記録が失敗しても、非ストリーミングの応答はそのまま返り、
  // スパンにもエラーステータスを付けないこと（ログはベストエフォート）。
  it('preserves non-stream success when response and OpenAI logging fail', async () => {
    failOnce(logApiResponse, 'response-log-fail');
    const generator = makeGenerator(
      { generate: resolving(resp('resp-safe')) },
      { enableOpenAILogging: true },
    );
    openaiLogger().logInteraction.mockRejectedValueOnce(
      new Error('openai-log-fail'),
    );

    const response = await generator.generateContent(
      helloRequest(),
      'prompt-safe',
    );

    expect(response.responseId).toBe('resp-safe');
    expect(logApiResponse).toHaveBeenCalledTimes(1);
    expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);
    expect(llmSpan().statuses).toEqual([]);
  });

  // 【補足】api_response ログの response_text は上限（4096 文字）で切り詰め、末尾に '...[truncated]' を付けること。
  it('truncates long response text in API response telemetry', async () => {
    const longText = 'x'.repeat(MAX_RESPONSE_TEXT_LENGTH + 100);
    await runContent(resolving(resp('resp-long', longText)), 'prompt-long');

    const responseText = loggedResponse().response_text;
    expect(responseText).toHaveLength(MAX_RESPONSE_TEXT_LENGTH);
    expect(responseText).toBe(
      `${longText.slice(
        0,
        MAX_RESPONSE_TEXT_LENGTH - RESPONSE_TEXT_TRUNCATION_SUFFIX.length,
      )}${RESPONSE_TEXT_TRUNCATION_SUFFIX}`,
    );
  });

  // 【補足】思考 Part だけ、または functionCall だけの応答では、可視テキストが無いので response_text を省くこと。
  it.each([
    ['thought-only', [{ text: 'hidden thought', thought: true }]],
    [
      'functionCall-only',
      [{ functionCall: { id: 'call-1', name: 'tool', args: '{}' } }],
    ],
  ])('omits response_text for %s API responses', async (_name, parts) => {
    await runContent(
      resolving(createResponse('resp-empty', 'test-model', parts)),
      'prompt-empty',
    );

    expect(loggedResponse().response_text).toBeUndefined();
  });

  // 【補足】プロバイダーのエラーを、ステータスコード・リクエスト ID・エラー種別付きで api_error ログと OpenAI ログに
  // 記録してから再スローすること。スパンのステータスメッセージにはエラー本文（'boom'）を含めず、
  // 固定文言 'API call failed' にする（機微情報の漏えい防止）。
  it('logs errors with status code and request id, then rethrows', async () => {
    const error = Object.assign(new Error('boom'), {
      status: 429,
      request_id: 'req-99',
      type: 'rate_limit',
    });
    await expect(
      runContent(rejecting(error), 'prompt-2', {
        overrides: { enableOpenAILogging: true },
      }),
    ).rejects.toThrow('boom');

    expect(logApiError).toHaveBeenCalledTimes(1);
    const errorEvent = loggedError();
    expect(errorEvent.response_id).toBe('req-99');
    expect(errorEvent.status_code).toBe(429);
    expect(errorEvent.error_type).toBe('rate_limit');
    expect(errorEvent.prompt_id).toBe('prompt-2');

    const [, , openaiError] = openaiLogger().logInteraction.mock.calls[0];
    expect(openaiError).toBeInstanceOf(Error);
    expect((openaiError as Error).message).toBe('boom');

    const spanRecord = llmSpan();
    expect(spanRecord.statuses).toEqual(FAILED_STATUS);
    expect(JSON.stringify(spanRecord.statuses)).not.toContain('boom');
    expect(spanRecord.ended).toBe(true);
  });

  // 【補足】api_request ログの記録自体が失敗した場合は、プロバイダーを呼ばずに失敗させ、api_error を記録し、
  // スパンのステータスにはそのエラー本文を含めないこと。
  it('sanitizes non-stream request logging errors in span status', async () => {
    const generateContent = vi.fn();
    failOnce(logApiRequest, 'request-log-secret');

    await expect(
      runContent(generateContent, 'prompt-log-prep', {
        overrides: { enableOpenAILogging: true },
      }),
    ).rejects.toThrow('request-log-secret');

    expect(generateContent).not.toHaveBeenCalled();
    expect(logApiError).toHaveBeenCalledTimes(1);
    const spanRecord = llmSpan();
    expect(spanRecord.statuses).toEqual(FAILED_STATUS);
    expect(JSON.stringify(spanRecord.statuses)).not.toContain(
      'request-log-secret',
    );
    expect(spanRecord.ended).toBe(true);
  });

  // 【補足】ストリーミング応答のログでは、複数チャンクを 1 つの応答に連結（consolidate）して記録すること:
  //   - response_text はテキストを連結した 'Hello world'
  //   - 同じ ID の functionCall は最後の（完成した）引数の 1 つにまとめる
  //   - 使用量は最後に届いたもの、終了理由・応答 ID は最後のチャンクのもの
  it('logs streaming responses and consolidates tool calls', async () => {
    const usage1 = {
      promptTokenCount: 1,
    } as GenerateContentResponseUsageMetadata;
    const usage2 = usage(2, 4);
    const response1 = createResponse(
      'resp-1',
      'model-stream',
      [
        { text: 'Hello' },
        { functionCall: { id: 'call-1', name: 'tool', args: '{}' } },
      ],
      usage1,
    );
    const response2 = createResponse(
      'resp-2',
      'model-stream',
      [
        { text: ' world' },
        { functionCall: { id: 'call-1', name: 'tool', args: '{"x":1}' } },
        { functionResponse: { name: 'tool', response: { output: 'ok' } } },
      ],
      undefined,
      'STOP',
    );
    const usageResponse = createResponse(
      'resp-usage',
      'model-stream',
      [],
      usage2,
    );

    const seen = await runStream(
      streams(response1, usageResponse, response2),
      'prompt-3',
      { overrides: { enableOpenAILogging: true } },
    );
    expect(seen).toHaveLength(3);

    expect(logApiResponse).toHaveBeenCalledTimes(1);
    const responseEvent = loggedResponse();
    expect(responseEvent.response_id).toBe('resp-1');
    expect(responseEvent.input_token_count).toBe(2);
    expect(responseEvent.response_text).toBe('Hello world');

    expect(convertLlmResponseToOpenAISpy).toHaveBeenCalledTimes(1);
    const [consolidatedResponse] = convertLlmResponseToOpenAISpy.mock.calls[0];
    const consolidatedParts =
      consolidatedResponse.candidates?.[0]?.content?.parts || [];
    expect(consolidatedParts).toEqual([
      { text: 'Hello' },
      { functionCall: { id: 'call-1', name: 'tool', args: '{"x":1}' } },
      { text: ' world' },
      { functionResponse: { name: 'tool', response: { output: 'ok' } } },
    ]);
    expect(consolidatedResponse.usageMetadata).toBe(usage2);
    expect(consolidatedResponse.responseId).toBe('resp-2');
    expect(consolidatedResponse.candidates?.[0]?.finishReason).toBe('STOP');

    const spanRecord = llmSpan();
    expect(spanRecord.statuses).toEqual([]);
    expect(spanRecord.ended).toBe(true);
    expect(lastFinalize()).toHaveBeenCalledWith(true);
  });

  // 【補足】使用量だけのチャンクが大量（1000 件）に流れても、ログ用に全件をメモリに保持せず、
  // 内容のあるチャンクと最後のメタデータチャンクだけを連結処理に渡すこと（メモリ使用量の抑制）。
  it('does not retain every metadata-only streaming response for logging', async () => {
    const contentResponse = resp('resp-content', 'Hello', 'model-stream');
    const usageResponses = Array.from({ length: 1_000 }, (_, index) => {
      const response = new GenerateContentResponse();
      response.responseId = `resp-usage-${index}`;
      response.modelVersion = 'model-stream';
      response.candidates = [];
      response.usageMetadata = { totalTokenCount: index };
      return response;
    });
    const generator = makeGenerator({
      stream: streams(contentResponse, ...usageResponses),
    });
    const consolidateSpy = vi.spyOn(
      generator as unknown as {
        consolidateLlmResponsesForLogging: (
          responses: GenerateContentResponse[],
        ) => GenerateContentResponse | undefined;
      },
      'consolidateLlmResponsesForLogging',
    );

    await streamFrom(generator, 'prompt-metadata-only');

    expect(consolidateSpy).toHaveBeenCalledOnce();
    expect(consolidateSpy.mock.calls[0]?.[0]).toEqual([
      contentResponse,
      usageResponses.at(-1),
    ]);
  });

  // 【補足】ストリーミングでも、ログ記録の失敗で消費側に届くチャンクやスパンの終了が影響を受けないこと。
  it('preserves stream success when response and OpenAI logging fail', async () => {
    failOnce(logApiResponse, 'response-log-fail');
    const response = resp('resp-safe-stream', 'ok', 'model-stream');
    const generator = makeGenerator(
      { stream: streams(response) },
      { enableOpenAILogging: true },
    );
    openaiLogger().logInteraction.mockRejectedValueOnce(
      new Error('openai-log-fail'),
    );

    const seen = await streamFrom(generator, 'prompt-safe-stream');

    expect(seen).toEqual([response]);
    expect(logApiResponse).toHaveBeenCalledTimes(1);
    expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);
    expect(llmSpan().ended).toBe(true);
  });

  // 【補足】ストリーミング成功時はスパンのステータスを設定しない（OpenTelemetry では UNSET が成功の既定）。
  it('leaves stream success status unset', async () => {
    const response = resp('resp-status', 'ok', 'model-stream');

    const seen = await runStream(streams(response), 'prompt-status');

    expect(seen).toEqual([response]);
    const spanRecord = llmSpan();
    expect(spanRecord.statuses).toEqual([]);
    expect(spanRecord.ended).toBe(true);
  });

  // 【補足】包まれた生成器がストリームを作る間、LLM スパンがアクティブなコンテキストになっていること
  // （下位の HTTP 呼び出しなどがこのスパンの子として記録されるため）。
  it('activates the stream span while the wrapped generator creates the stream', async () => {
    const response = resp('resp-1', 'Hello', 'model-stream');
    let activeContextDuringWrappedCall = '';

    await runStream(
      vi.fn().mockImplementation(async () => {
        activeContextDuringWrappedCall = activeOtelContext.current;
        return streamOf(response);
      }),
      'prompt-3',
    );

    expect(activeContextDuringWrappedCall).toBe('qwen-code.llm_request');
  });

  // 【補足】ストリームのセットアップ失敗時、api_error ログはスパンのコンテキスト内かつスパン終了前に記録すること。
  // ストリーム属性は付き、TTFC は無く、ステータスメッセージにエラー本文を含めないことも確認する。
  it('logs stream setup errors before leaving the stream span context', async () => {
    let activeContextDuringApiError = '';
    let spanEndedDuringApiError = true;
    vi.mocked(logApiError).mockImplementationOnce(() => {
      activeContextDuringApiError = activeOtelContext.current;
      spanEndedDuringApiError = llmSpan().ended;
    });

    await expect(
      openStream(rejecting(new Error('setup-fail')), 'prompt-setup-error'),
    ).rejects.toThrow('setup-fail');

    expect(logApiError).toHaveBeenCalledTimes(1);
    expect(activeContextDuringApiError).toBe('qwen-code.llm_request');
    expect(spanEndedDuringApiError).toBe(false);

    const spanRecord = llmSpan();
    expect(spanRecord.attributes['gen_ai.request.stream']).toBe(true);
    expect(spanRecord.attributes['llm_request.stream']).toBeUndefined();
    expect(spanRecord.attributes[TTFC]).toBeUndefined();
    expect(spanRecord.statuses).toEqual(FAILED_STATUS);
    expect(JSON.stringify(spanRecord.statuses)).not.toContain('setup-fail');
    expect(spanRecord.ended).toBe(true);
  });

  // 【補足】反復途中でストリームが失敗した場合、api_response は出さずに api_error を記録し、OpenAI ログには
  // エラー付きで記録すること。それまでに届いた部分応答のモデル名・使用量はスパンに渡す。
  it('logs stream errors and skips response logging', async () => {
    const response1 = createResponse(
      'resp-1',
      'model-stream',
      [{ text: 'partial' }],
      usage(12, 3),
    );
    const stream = await openStream(
      failingStream(new Error('stream-fail'), response1),
      'prompt-4',
      { overrides: { enableOpenAILogging: true } },
    );

    await expect(drain(stream)).rejects.toThrow('stream-fail');

    expect(logApiResponse).not.toHaveBeenCalled();
    expect(logApiError).toHaveBeenCalledTimes(1);
    expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);

    const spanRecord = llmSpan();
    expect(spanRecord.attributes[TTFC]).toBeGreaterThanOrEqual(0);
    expect(spanRecord.statuses).toEqual(FAILED_STATUS);
    expect(JSON.stringify(spanRecord.statuses)).not.toContain('stream-fail');
    expect(spanRecord.endMetadata).toMatchObject({
      responseModel: 'model-stream',
      inputTokens: 12,
      outputTokens: 3,
    });
    expect(spanRecord.ended).toBe(true);
  });

  // 【補足】OpenAI Responses API のストリームで error イベントが届いた場合（変換器が例外を投げる）、
  // 入れ子のエラー情報（code / type）から、メッセージ・エラー種別・ステータスコード 429 を復元して
  // api_error ログ・OpenAI ログ・スパンに記録すること。
  it('reports nested Responses stream errors with provider details', async () => {
    const message =
      'Your requests to gpt-6-astra in eastus have exceeded rate limit.';
    const expectedMessage = `Responses API error: rate_limit_exceeded: ${message}`;
    const stream = await openStream(
      resolving(
        (async function* () {
          const chunk = convertResponsesEventToGemini(
            {
              event: 'error',
              data: {
                type: 'error',
                error: {
                  message,
                  type: 'too_many_requests',
                  code: 'rate_limit_exceeded',
                },
              },
            },
            'gpt-6-astra',
            new ResponsesStreamState(),
          );
          if (chunk) yield chunk;
        })(),
      ),
      'prompt-responses-error',
      {
        request: helloRequest(undefined, 'gpt-6-astra'),
        overrides: {
          model: 'gpt-6-astra',
          authType: AuthType.USE_OPENAI_RESPONSES,
          enableOpenAILogging: true,
        },
      },
    );

    await expect(drain(stream)).rejects.toThrow(expectedMessage);

    expect(logApiResponse).not.toHaveBeenCalled();
    expect(logApiError).toHaveBeenCalledTimes(1);
    expect(loggedError()).toMatchObject({
      error_message: expectedMessage,
      error_type: 'too_many_requests',
      status_code: 429,
      auth_type: AuthType.USE_OPENAI_RESPONSES,
    });
    const [, , openaiError] = openaiLogger().logInteraction.mock.calls[0];
    expect(openaiError).toMatchObject({
      message: expectedMessage,
      code: 'rate_limit_exceeded',
      type: 'too_many_requests',
      status: 429,
    });
    expect(llmSpan().endMetadata).toMatchObject({
      success: false,
      errorType: 'too_many_requests',
      errorStatusCode: 429,
    });
  });

  /** Options for a 'request-model' call whose request carries `signal`. （リクエストに `signal` を持たせた 'request-model' 呼び出し用のオプション） */
  const requestModelWith = (abortSignal?: AbortSignal) => ({
    request: helloRequest(abortSignal && { abortSignal }, 'request-model'),
    overrides: { model: 'request-model' },
  });

  // 【補足】部分応答の後に中断と本物のエラーが同時に起きた場合、エラーが中断の形をしていないのでキャンセルではなく
  // 失敗として記録すること（部分応答の使用量・終了理由も保持する）。
  it('keeps a real partial-stream failure as an error when it races an abort', async () => {
    const abortController = new AbortController();
    const response = createResponse(
      'resp-abort',
      'model-stream',
      [{ text: 'partial' }],
      usage(9, 2),
      'STOP',
    );
    const stream = await openStream(
      resolving(
        (async function* () {
          yield response;
          abortController.abort();
          throw new Error('aborted upstream');
        })(),
      ),
      'prompt-abort',
      requestModelWith(abortController.signal),
    );

    await expect(drain(stream)).rejects.toThrow('aborted upstream');
    const spanRecord = llmSpan();
    expect(spanRecord.attributes[TTFC]).toBeGreaterThanOrEqual(0);
    expect(spanRecord.endMetadata).toMatchObject({
      success: false,
      cancelled: false,
      error: 'API call failed',
      responseModel: 'model-stream',
      inputTokens: 9,
      outputTokens: 2,
      finishReasons: ['STOP'],
    });
  });

  // 【補足】プロバイダーが中断を握りつぶしてストリームを正常終了させた場合でも、signal が中断済みなら
  // キャンセルとして記録し、api_response は出さないこと（openai SDK はストリーム途中の中断を握りつぶすため重要）。
  it('records cancellation when a provider ends normally after swallowing an abort', async () => {
    const abortController = new AbortController();
    const response = resp('resp-cancelled', 'partial', 'model-stream');

    await runStream(
      resolving(
        (async function* () {
          yield response;
          abortController.abort();
        })(),
      ),
      'prompt-swallowed-abort',
      requestModelWith(abortController.signal),
    );

    expect(llmSpan().endMetadata).toMatchObject(CANCELLED);
    expect(logApiResponse).not.toHaveBeenCalled();
  });

  // 【補足】ストリーム完了後（応答ログ記録中）に中断されても、成功をキャンセルに書き換えないこと。
  it('does not let an abort after stream completion rewrite success', async () => {
    const abortController = new AbortController();
    const response = resp('resp-complete', 'done', 'model-stream');
    vi.mocked(logApiResponse).mockImplementationOnce(() =>
      abortController.abort(),
    );

    await runStream(
      streams(response),
      'prompt-late-abort',
      requestModelWith(abortController.signal),
    );

    expect(abortController.signal.aborted).toBe(true);
    expect(llmSpan().endMetadata).toMatchObject({
      success: true,
      cancelled: false,
    });
  });

  // 【補足】ストリーミングでも、複数チャンクにまたがる候補の終了理由を候補 index 順にまとめて記録すること。
  it('orders stream finish reasons by candidate index across chunks', async () => {
    const firstResponse = createResponse(
      'resp-multi',
      'model-stream',
      [{ text: 'partial' }],
      undefined,
      'SAFETY',
    );
    firstResponse.candidates = [
      { ...firstResponse.candidates![0]!, index: 2 },
      {
        ...firstResponse.candidates![0]!,
        index: 0,
        finishReason: 'STOP' as never,
      },
    ];
    const secondResponse = createResponse(
      'resp-multi',
      'model-stream',
      [{ text: 'done' }],
      undefined,
      'MAX_TOKENS',
    );
    secondResponse.candidates![0]!.index = 1;

    await runStream(
      streams(firstResponse, secondResponse),
      'prompt-multi-candidate',
      requestModelWith(),
    );

    expect(llmSpan().endMetadata).toMatchObject({
      responseModel: 'model-stream',
      finishReasons: ['STOP', 'MAX_TOKENS', 'SAFETY'],
    });
  });

  // 【補足】アイドルタイムアウトでスパンが失敗として閉じられた後にストリームが正常完了しても、
  // 成功の api_response ログや OpenAI ログを出さないこと。タイムアウト時には abort リスナーも外し、
  // スパンには stream.timed_out 属性と、それまでの部分的な使用量・終了理由を記録する。
  it('skips success api_response log when stream span is ended by idle timeout (#4212)', async () => {
    // The 5-min idle timeout would otherwise leave a contradictory pair of
    // signals during incident response: the span says "timed out / error"
    // while the api_response log says "success".
    // そうしないと 5 分のアイドルタイムアウトが、障害対応時に矛盾する 2 つのシグナルを残してしまう:
    // スパンは「タイムアウト / エラー」と言い、api_response ログは「成功」と言う。
    const idle = captureIdleTimeout();
    const abortController = new AbortController();
    const removeAbortListener = vi.spyOn(
      abortController.signal,
      'removeEventListener',
    );

    try {
      // Created before the first yield so the test can release the stream
      // as soon as it reads the first chunk.
      // 最初の yield より前に作っておき、テストが最初のチャンクを読んだらすぐストリームを解放できるようにする。
      const gate = deferred();
      const response1 = createResponse(
        'resp-idle',
        'model-stream',
        [{ text: 'partial' }],
        usage(15, 4),
        'MAX_TOKENS',
      );
      // OpenAI logging is on to verify the post-loop OpenAI interaction log
      // is also gated by spanEndedByTimeout: without it,
      // safelyLogOpenAIInteraction short-circuits unconditionally and the
      // skip behavior would go untested.
      // OpenAI ログ記録を有効にしておき、ループ後の OpenAI やり取りのログも spanEndedByTimeout で
      // 抑止されることを検証する。無効だと safelyLogOpenAIInteraction が無条件に早期 return するので、
      // スキップの挙動が検証されないままになる。
      const stream = await openStream(
        resolving(
          (async function* () {
            yield response1;
            // Meanwhile the idle timer fires and ends the span as failed.
            // その間にアイドルタイマーが発火し、スパンを失敗として終了させる。
            await gate.promise;
          })(),
        ),
        'prompt-idle-timeout',
        {
          request: helloRequest({ abortSignal: abortController.signal }),
          overrides: { enableOpenAILogging: true },
        },
      );
      const iterator = stream[Symbol.asyncIterator]();

      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(idle.callback).toBeDefined();

      idle.callback?.(); // the span should end as timed-out （スパンはタイムアウトとして終了するはず）
      expect(removeAbortListener).toHaveBeenCalledWith(
        'abort',
        expect.any(Function),
      );

      const spanRecord = llmSpan();
      expect(spanRecord.attributes['stream.timed_out']).toBe(true);
      expect(spanRecord.attributes[TTFC]).toBeGreaterThanOrEqual(0);
      expect(spanRecord.endMetadata?.success).toBe(false);
      expect(spanRecord.endMetadata?.error).toBe(
        'Stream span timed out (idle)',
      );
      expect(spanRecord.endMetadata).toMatchObject({
        responseModel: 'model-stream',
        inputTokens: 15,
        outputTokens: 4,
        finishReasons: ['MAX_TOKENS'],
      });
      expect(spanRecord.ended).toBe(true);
      expect(lastFinalize()).toHaveBeenCalledWith(false);

      gate.resolve();
      const done = await iterator.next();
      expect(done.done).toBe(true);

      // Though the stream then completes cleanly, no success-flavored
      // api_response or OpenAI-interaction log may be emitted: the span's
      // timeout state is the canonical signal.
      // その後ストリームが正常に完了しても、成功を示す api_response や OpenAI やり取りのログを
      // 出してはならない: スパンのタイムアウト状態が正となるシグナルである。
      expect(logApiResponse).not.toHaveBeenCalled();
      expect(openaiLogger().logInteraction).not.toHaveBeenCalled();
    } finally {
      idle.restore();
    }
  });

  // 【補足】アイドルタイムアウトでスパンが閉じた後にストリームが例外を投げても、api_error ログや OpenAI ログを出さないこと
  // （例外自体は消費側へ伝播する）。
  it('skips api_error log when stream throws after idle timeout already closed the span (#4302)', async () => {
    // Same gating as the success path: once the idle timeout closed the span
    // as failed, a downstream throw must not emit an api_error log either,
    // or telemetry shows "span timed-out + log api_error", the contradictory
    // pair the timeout fix targets.
    // 成功経路と同じ抑止: アイドルタイムアウトがスパンを失敗として閉じた後は、下流で例外が投げられても
    // api_error ログを出してはならない。さもないとテレメトリに「スパンはタイムアウト + api_error ログ」という、
    // タイムアウト修正が解消しようとしている矛盾した組が現れる。
    const idle = captureIdleTimeout();

    try {
      const gate = deferred();
      const response1 = resp('resp-throw', 'partial', 'model-stream');
      const downstreamError = new Error('upstream-fail');
      const stream = await openStream(
        resolving(
          (async function* () {
            yield response1;
            await gate.promise;
            throw downstreamError;
          })(),
        ),
        'prompt-throw-after-timeout',
        { overrides: { enableOpenAILogging: true } },
      );
      const iterator = stream[Symbol.asyncIterator]();

      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(idle.callback).toBeDefined();

      idle.callback?.(); // the span is now closed as timed-out （これでスパンはタイムアウトとして閉じられた）
      gate.resolve(); // let the stream throw （ストリームに例外を投げさせる）
      await expect(iterator.next()).rejects.toThrow('upstream-fail');

      expect(llmSpan().endMetadata?.error).toBe('Stream span timed out (idle)');
      // Neither error-flavored telemetry path may fire: the span's timeout
      // state is the canonical signal.
      // エラーを示すテレメトリ経路はどちらも発火してはならない: スパンのタイムアウト状態が正となるシグナルである。
      expect(logApiError).not.toHaveBeenCalled();
      expect(openaiLogger().logInteraction).not.toHaveBeenCalled();
    } finally {
      idle.restore();
    }
  });

  // 【補足】応答待ちで止まったストリームを中断した後にアイドルタイムアウトが閉じた場合、タイムアウト属性は付けつつも
  // 結果はキャンセルとして分類し、エラーステータスは付けないこと。
  it('keeps an aborted hanging stream classified as cancelled when the idle timeout closes it', async () => {
    vi.useFakeTimers();
    const abortController = new AbortController();
    const gate = deferred();
    const stream = await openStream(
      resolving(
        (async function* () {
          await gate.promise;
          yield resp('late', 'late');
        })(),
      ),
      'prompt-aborted-idle-timeout',
      { request: helloRequest({ abortSignal: abortController.signal }) },
    );
    const iterator = stream[Symbol.asyncIterator]();
    const pendingNext = iterator.next();

    abortController.abort();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    gate.resolve();
    await pendingNext;
    await iterator.return(undefined);
    vi.useRealTimers();

    const record = llmSpan();
    expect(record.attributes['stream.timed_out']).toBe(true);
    expect(record.endMetadata).toMatchObject(CANCELLED);
    expect(record.statuses).toHaveLength(0);
  });

  // 【補足】プロバイダーのエラーを既に観測した後、エラーログ記録の待ち中に中断とアイドルタイムアウトが重なっても、
  // キャンセルに書き換えず失敗として記録すること（先に観測した事実を優先）。
  it('keeps an observed provider error when abort races blocked error logging', async () => {
    vi.useFakeTimers();
    const abortController = new AbortController();
    const errorLogGate = deferred();
    const generator = makeGenerator(
      { stream: failingStream(new Error('provider failed')) },
      { enableOpenAILogging: true },
    );
    openaiLogger().logInteraction.mockReturnValueOnce(errorLogGate.promise);

    const stream = await generator.generateContentStream(
      helloRequest({ abortSignal: abortController.signal }),
      'prompt-error-abort-timeout',
    );
    const pendingNext = stream.next();
    await vi.waitFor(() => expect(logApiError).toHaveBeenCalledTimes(1));

    abortController.abort();
    await vi.advanceTimersByTimeAsync(6 * 60_000);

    const record = llmSpan();
    expect(record.attributes['stream.timed_out']).toBe(true);
    expect(record.endMetadata).toMatchObject({
      success: false,
      cancelled: false,
      error: 'API call failed',
    });
    expect(record.statuses).toEqual(FAILED_STATUS);

    errorLogGate.resolve();
    await expect(pendingNext).rejects.toThrow('provider failed');
    vi.useRealTimers();
  });

  // 【補足】api_error ログや OpenAI ログの記録が失敗しても、元のストリームのエラーがそのまま消費側に届くこと。
  it('preserves stream errors when error logging fails', async () => {
    failOnce(logApiError, 'api-log-fail');
    const generator = makeGenerator(
      {
        stream: failingStream(
          new Error('stream-fail'),
          resp('resp-1', 'partial', 'model-stream'),
        ),
      },
      { enableOpenAILogging: true },
    );
    openaiLogger().logInteraction.mockRejectedValueOnce(
      new Error('openai-log-fail'),
    );

    const stream = await generator.generateContentStream(
      helloRequest(),
      'prompt-4',
    );
    await expect(drain(stream)).rejects.toThrow('stream-fail');

    expect(logApiError).toHaveBeenCalledTimes(1);
    expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);
    const spanRecord = llmSpan();
    expect(spanRecord.statuses).toEqual(FAILED_STATUS);
    expect(spanRecord.ended).toBe(true);
  });

  // 【補足】スパンの setStatus が失敗しても、元のエラーが伝播し、スパンは終了すること。
  it('preserves stream errors when the error status update fails', async () => {
    loggingSpanNamesWithSetStatusFailure.add('qwen-code.llm_request');
    const stream = await openStream(
      failingStream(
        new Error('stream-fail'),
        resp('resp-1', 'partial', 'model-stream'),
      ),
      'prompt-error-status',
    );

    await expect(drain(stream)).rejects.toThrow('stream-fail');

    expect(logApiError).toHaveBeenCalledTimes(1);
    const spanRecord = llmSpan();
    expect(spanRecord.statuses).toEqual([]);
    expect(spanRecord.ended).toBe(true);
  });

  // 【補足】消費側が for await から break（内部で return() が呼ばれる）して途中でやめた場合も、スパンを終了し、
  // GenAI 交換は未完了（false）として確定すること。
  it('ends the stream span when the consumer stops early', async () => {
    const stream = await openStream(
      streams(
        resp('resp-1', 'first', 'model-stream'),
        resp('resp-2', 'second', 'model-stream'),
      ),
      'prompt-4',
    );
    for await (const _item of stream) {
      break;
    }

    const spanRecord = llmSpan();
    expect(spanRecord.attributes[TTFC]).toBeGreaterThanOrEqual(0);
    expect(spanRecord.statuses).toEqual([]);
    expect(spanRecord.ended).toBe(true);
    expect(lastFinalize()).toHaveBeenCalledWith(false);
  });

  // 【補足】OpenAI ログ用にリクエストを再構築するとき、生成器の設定（対応モダリティ = 画像などの入力種別、
  // ツール結果の形式）を変換器に渡すこと。ここでは本物の変換器を使い、画像が image_url の data URI になることを確認する。
  it('uses generator modalities when converting logged OpenAI requests', async () => {
    convertLlmRequestToOpenAISpy.mockImplementationOnce(
      (request, requestContext, options) =>
        realConvertLlmRequestToOpenAI(request, requestContext, options),
    );
    const request = {
      model: 'test-model',
      contents: [
        content(
          'user',
          { text: 'Inspect this' },
          {
            inlineData: {
              mimeType: 'image/png',
              data: 'img-data',
              displayName: 'diagram.png',
            },
          },
        ),
      ],
    } as unknown as GenerateContentParameters;

    await runContent(resolving(resp('resp-5')), 'prompt-5', {
      request,
      overrides: {
        enableOpenAILogging: true,
        modalities: { image: true },
        toolResultContentFormat: 'string',
      },
    });

    expect(convertLlmRequestToOpenAISpy).toHaveBeenCalledWith(
      request,
      expect.objectContaining({
        model: 'test-model',
        modalities: { image: true },
        toolResultContentFormat: 'string',
      }),
      { cleanOrphanToolCalls: false },
    );
    expect(loggedOpenAIRequest().messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,img-data' },
          },
        ],
      },
    ]);
  });

  // 【補足】toolResultContentFormat: 'string' のとき、再構築した OpenAI ログのツール結果メッセージが文字列になること。
  it('uses string tool result content in reconstructed OpenAI logs when configured', async () => {
    convertLlmRequestToOpenAISpy.mockImplementationOnce(
      (request, requestContext, options) =>
        realConvertLlmRequestToOpenAI(request, requestContext, options),
    );

    await runContent(resolving(resp('resp-tool-log')), 'prompt-tool-log', {
      request: {
        model: 'test-model',
        contents: [
          content('model', fnCall('shell', {}, 'call_1')),
          content(
            'user',
            fnResponse('shell', { output: 'hello world' }, 'call_1'),
          ),
        ],
      },
      overrides: {
        enableOpenAILogging: true,
        toolResultContentFormat: 'string',
      },
    });

    const toolMessage = loggedOpenAIRequest().messages.find(
      (message) => message.role === 'tool',
    );
    expect(toolMessage?.content).toBe('hello world');
  });

  // 【補足】音声入力の表現はプロバイダーで異なる: DashScope（Alibaba Cloud）では data URI 形式、
  // OpenAI では生の Base64。baseUrl から判定した useAudioDataUri が OpenAI ログの再構築にも反映されること。
  it.each([
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      true,
      'data:audio/wav;base64,UklGRg==',
    ],
    ['https://api.openai.com/v1', false, 'UklGRg=='],
  ] as const)(
    'mirrors useAudioDataUri=%s in reconstructed OpenAI logs for %s',
    async (baseUrl, expectedUseAudioDataUri, expectedAudioData) => {
      convertLlmRequestToOpenAISpy.mockImplementationOnce(
        (request, requestContext, options) =>
          realConvertLlmRequestToOpenAI(request, requestContext, options),
      );
      const request = {
        model: 'test-model',
        contents: [
          content('user', {
            inlineData: {
              mimeType: 'audio/wav',
              data: 'UklGRg==',
            },
          }),
        ],
      } as unknown as GenerateContentParameters;

      await runContent(resolving(resp('resp-audio-log')), 'prompt-audio-log', {
        request,
        overrides: {
          enableOpenAILogging: true,
          baseUrl,
          modalities: { audio: true },
        },
      });

      expect(convertLlmRequestToOpenAISpy).toHaveBeenCalledWith(
        request,
        expect.objectContaining({
          useAudioDataUri: expectedUseAudioDataUri,
        }),
        { cleanOrphanToolCalls: false },
      );
      expect(loggedOpenAIRequest().messages).toEqual([
        {
          role: 'user',
          content: [
            {
              type: 'input_audio',
              input_audio: {
                data: expectedAudioData,
                format: 'wav',
              },
            },
          ],
        },
      ]);
    },
  );

  // 【補足】包まれた生成器が実際に送ったリクエスト（wire request）を openaiRequestCaptureContext
  // （AsyncLocalStorage で渡されるコールバック）で捕捉した場合は、再構築ではなくその実物をそのまま OpenAI ログに記録すること。
  // プロバイダー固有に注入されるフィールド（reasoning_effort、extra_body など）も失われない。
  it('logs the captured wire request including provider-injected fields (generateContent)', async () => {
    const wireRequest = {
      model: 'deepseek-v4-pro',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.5,
      max_tokens: 1024,
      // Provider-injected fields the synthetic reconstruction would drop:
      // 合成による再構築では落ちてしまう、プロバイダーが注入するフィールド:
      reasoning_effort: 'max',
      extra_body: { thinking: { type: 'enabled' }, enable_thinking: true },
      metadata: { dashscope_user_id: 'abc' },
    } as unknown as OpenAI.Chat.ChatCompletionCreateParams;

    await runContent(
      vi.fn().mockImplementation(async () => {
        openaiRequestCaptureContext.getStore()?.(wireRequest);
        return resp('resp-cap', 'ok', 'deepseek-v4-pro');
      }),
      'prompt-cap',
      {
        request: textRequest('hi', 'deepseek-v4-pro'),
        overrides: { model: 'deepseek-v4-pro', ...OPENAI_LOGS },
      },
    );

    expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);
    // The logger must observe the actual wire request, not a stripped reconstruction.
    // ロガーは、削ぎ落とされた再構築ではなく、実際に送信されたリクエストを見なければならない。
    expect(loggedOpenAIRequest()).toBe(wireRequest);
    expect(loggedOpenAIRequest()).toMatchObject({
      reasoning_effort: 'max',
      extra_body: { thinking: { type: 'enabled' }, enable_thinking: true },
      metadata: { dashscope_user_id: 'abc' },
    });
  });

  // 【補足】ストリーミング要求でも捕捉した実物のリクエスト（stream_options など）を記録すること。
  it('logs the captured wire request for streaming requests (generateContentStream)', async () => {
    const wireRequest = {
      model: 'glm-5.1',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true },
      extra_body: { thinking: { type: 'enabled' } },
    } as unknown as OpenAI.Chat.ChatCompletionCreateParams;
    const chunk = resp('resp-stream-cap', 'ok', 'glm-5.1');

    await runStream(
      vi.fn().mockImplementation(async () => {
        openaiRequestCaptureContext.getStore()?.(wireRequest);
        return streamOf(chunk);
      }),
      'prompt-stream-cap',
      {
        request: textRequest('hi', 'glm-5.1'),
        overrides: { model: 'glm-5.1', ...OPENAI_LOGS },
      },
    );

    expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);
    expect(loggedOpenAIRequest()).toBe(wireRequest);
    expect(loggedOpenAIRequest()).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
      extra_body: { thinking: { type: 'enabled' } },
    });
  });

  // 【補足】捕捉されなかった場合（捕捉するのは openaiContentGenerator/pipeline.ts だけなので、それ以外の生成器）は、
  // 変換器で合成したリクエストを記録すること。
  it('falls back to synthetic request when the wrapped generator does not capture', async () => {
    await runContent(resolving(resp('resp-fallback')), 'prompt-fallback', {
      request: textRequest('hi', 'test-model', { temperature: 0.4 }),
      overrides: OPENAI_LOGS,
    });

    expect(loggedOpenAIRequest()).toEqual(
      expect.objectContaining({ model: 'test-model', temperature: 0.4 }),
    );
  });

  // 【補足】ログ用リクエストの合成が例外を投げても、API の結果（成功の応答 / 元のエラー）がそのまま呼び出し元に届くこと。
  it('does not propagate logging-side throws (success and error paths)', async () => {
    const successResponse = resp('resp-safe');
    const successGen = makeGenerator(
      { generate: resolving(successResponse) },
      OPENAI_LOGS,
    );
    // No capture fires, so resolve() falls through to the synthetic builder.
    // Force the synthetic build to throw; the API result must still surface.
    // 捕捉が発火しないので、resolve() は合成ビルダーにフォールバックする。
    // 合成を強制的に失敗させても、API の結果は表に出てこなければならない。
    convertLlmRequestToOpenAISpy.mockImplementationOnce(() => {
      throw new Error('synth-fail-success');
    });
    const request = textRequest('hi');

    await expect(
      successGen.generateContent(request, 'prompt-safe-success'),
    ).resolves.toBe(successResponse);

    const errorGen = makeGenerator(
      { generate: rejecting(new Error('api-boom')) },
      OPENAI_LOGS,
    );
    convertLlmRequestToOpenAISpy.mockImplementationOnce(() => {
      throw new Error('synth-fail-error');
    });

    await expect(
      errorGen.generateContent(request, 'prompt-safe-error'),
    ).rejects.toThrow('api-boom');
  });

  // 【補足】成功したストリームで OpenAI ログ記録が失敗しても、全チャンクが消費側に届き、例外は表に出ないこと。
  it('does not propagate logging-side throws on a successful stream', async () => {
    const generator = makeGenerator(
      {
        stream: streams(
          resp('resp-stream-safe-1', 'hello'),
          resp('resp-stream-safe-2', ' world'),
        ),
      },
      OPENAI_LOGS,
    );
    openaiLogger().logInteraction.mockRejectedValueOnce(
      new Error('log-fail-on-stream-success'),
    );

    const seen = await streamFrom(
      generator,
      'prompt-stream-safe-success',
      textRequest('hi'),
    );

    // All chunks must reach the consumer; the logger throw must not surface.
    // すべてのチャンクが消費側に届かなければならず、ロガーの例外は表に出てはならない。
    expect(seen).toHaveLength(2);
    expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);
  });

  // 【補足】失敗したストリームで OpenAI ログ記録も失敗した場合、ログ側の例外で元のストリームのエラーを置き換えないこと。
  it('does not let logging-side throws replace the original stream error', async () => {
    const generator = makeGenerator(
      {
        stream: failingStream(
          new Error('stream-api-fail'),
          resp('resp-stream-err', 'partial'),
        ),
      },
      OPENAI_LOGS,
    );
    openaiLogger().logInteraction.mockRejectedValueOnce(
      new Error('log-fail-on-stream-error'),
    );

    const stream = await generator.generateContentStream(
      textRequest('hi'),
      'prompt-stream-safe-error',
    );

    await expect(drain(stream)).rejects.toThrow('stream-api-fail');
    expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);
  });

  // 【補足】内部用の promptId（プロンプト候補の提案、分岐クエリ、投機実行、セッションタイトル生成などの副次的な問い合わせ。
  // utils/internalPromptIds.ts で判定）の場合:
  //   - api_request ログとコンテキスト使用量スナップショットは省く（ユーザーの会話ではないため）
  //   - api_response ログは /stats のトークン集計のために記録するが、response_text は含めない
  //   - OpenAI のファイルログは明示的な診断出力なので、promptId をタグとして付けて書き出す
  // flatMap で「4 種類の promptId × 2 種類のメソッド」の組み合わせを生成してパラメータ化している。
  it.each(
    (['generateContent', 'generateContentStream'] as const).flatMap((method) =>
      [
        'prompt_suggestion',
        'forked_query',
        'speculation',
        'side-query:session-title',
      ].map((promptId) => [promptId, method] as const),
    ),
  )(
    'skips logApiRequest but writes tagged OpenAI logging for internal promptId %s (%s)',
    async (promptId, method) => {
      const stream = method === 'generateContentStream';
      const response = {
        responseId: stream ? 'stream-resp' : 'internal-resp',
        modelVersion: 'test-model',
        candidates: [{ content: { parts: [{ text: 'suggestion' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      } as unknown as GenerateContentResponse;
      const gen = new LoggingContentGenerator(
        createWrappedGenerator(
          stream ? vi.fn() : resolving(response),
          stream ? streams(response) : vi.fn(),
        ),
        createConfig(),
        {
          model: 'test-model',
          enableOpenAILogging: true,
          openAILoggingDir: '/tmp/test-logs',
        },
      );
      const request = textRequest('test');

      if (stream) await streamFrom(gen, promptId, request);
      else await gen.generateContent(request, promptId);

      // logApiRequest should NOT be called for internal prompts
      // 内部プロンプトでは logApiRequest を呼んではならない
      expect(logApiRequest).not.toHaveBeenCalled();
      expect(spanOptions()?.contextUsage).toBeUndefined();
      // logApiResponse SHOULD be called (for /stats token tracking)
      // logApiResponse は呼ぶべき（/stats のトークン集計のため）
      expect(logApiResponse).toHaveBeenCalled();
      expect(loggedResponse().response_text).toBeUndefined();
      // OpenAI file logging is explicit diagnostic output, so internal prompts
      // are written with a tag instead of being dropped.
      // OpenAI のファイルログは明示的な診断出力なので、内部プロンプトは捨てずにタグ付きで書き出す。
      expect(OpenAILogger).toHaveBeenCalled();
      expect(openaiLogger().logInteraction).toHaveBeenCalledTimes(1);
      const [openaiRequest, openaiResponse, openaiError, options] =
        openaiLogger().logInteraction.mock.calls[0];
      expect(openaiRequest).toEqual(
        expect.objectContaining({
          model: 'test-model',
          messages: [{ role: 'user', content: 'converted' }],
        }),
      );
      expect(openaiResponse).toEqual(
        expect.objectContaining({ id: 'openai-response' }),
      );
      expect(openaiError).toBeUndefined();
      expect(options).toBe(promptId);
    },
  );
});

// =========================================================================
// Phase 4b — retryContext ALS propagation into LoggingContentGenerator.
// Asserts the contract: when the LLM call runs inside a retryContext.run()
// frame, endLLMRequestSpan receives the frame's values. When no frame is
// present (warmup, side-query, direct call), `attempt` defaults to 1 and
// requestSetupMs/retryTotalDelayMs stay undefined.
//
// 日本語
// Phase 4b — retryContext の ALS（AsyncLocalStorage）を LoggingContentGenerator へ伝播させる。
// 次の契約を検証する: LLM 呼び出しが retryContext.run() のフレーム内で実行されたら、endLLMRequestSpan は
// そのフレームの値を受け取る。フレームが無い場合（ウォームアップ、副次的な問い合わせ、直接呼び出し）は、
// `attempt` は既定の 1 になり、requestSetupMs / retryTotalDelayMs は undefined のまま。
// 【補足】retryContext は utils/retryContext.ts で定義され、utils/retry.ts の retryWithBackoff が試行ごとに
// 試行回数・リクエスト準備時間・累積待機時間を入れて run() する。ALS は Java の ThreadLocal に近いが、
// スレッドではなく非同期処理の連鎖（Promise / await）に沿って値が引き継がれる。
// =========================================================================
describe('LoggingContentGenerator — Phase 4b retry context propagation', () => {
  beforeEach(() => {
    loggingSpanRecords.length = 0;
    vi.mocked(logApiRequest).mockClear();
    vi.mocked(logApiResponse).mockClear();
    vi.mocked(logApiError).mockClear();
  });

  // 【補足】リトライフレームが無いときの既定値（attempt = 1、他は undefined）を確認する共通アサーション。
  const expectNoRetryFrame = () => {
    const meta = llmSpan().endMetadata!;
    expect(meta.attempt).toBe(1);
    expect(meta.requestSetupMs).toBeUndefined();
    expect(meta.retryTotalDelayMs).toBeUndefined();
  };

  // 【補足】非ストリーミング: フレームの attempt / requestSetupMs / retryTotalDelayMs がスパン終了処理に渡ること。
  it('non-stream: forwards retryContext.attempt/requestSetupMs/retryTotalDelayMs to endLLMRequestSpan', async () => {
    const { retryContext } = await import('../../utils/retryContext.js');
    const generator = makeGenerator({
      generate: resolving(
        createResponse('r-1', 'test-model', [{ text: 'ok' }], usage(10, 5)),
      ),
    });

    // Simulate being invoked from within `retryWithBackoff`'s ALS frame —
    // the LoggingContentGenerator must read these values and forward them.
    // `retryWithBackoff` の ALS フレーム内から呼ばれた状況を模擬する —
    // LoggingContentGenerator はこれらの値を読み取って転送しなければならない。
    await retryContext.run(
      { attempt: 3, requestSetupMs: 1200, retryTotalDelayMs: 1000 },
      async () => {
        await generator.generateContent(helloRequest(), 'prompt-retry');
      },
    );

    expect(llmSpan().endMetadata).toMatchObject({
      success: true,
      attempt: 3,
      requestSetupMs: 1200,
      retryTotalDelayMs: 1000,
    });
  });

  // 【補足】非ストリーミング: フレームが無ければ既定値になること。
  it('non-stream: defaults attempt=1 and leaves setup/delay undefined when no retry context (direct call / warmup)', async () => {
    // No retryContext.run() — direct invocation.
    // retryContext.run() なし — 直接呼び出し。
    await runContent(
      resolving(
        createResponse('r-2', 'test-model', [{ text: 'ok' }], usage(10, 5)),
      ),
      'prompt-direct',
    );

    expectNoRetryFrame();
  });

  // 【補足】ストリーミング: generateContentStream の同期的な前処理でフレームの値をスナップショットし、
  // 反復の終了（ストリームラッパーの finally）でスパン終了処理に渡すこと。
  it('stream: snapshots retry context in synchronous prelude and forwards through stream wrapper finally block', async () => {
    const { retryContext } = await import('../../utils/retryContext.js');
    const generator = makeGenerator({
      stream: streams(
        resp('r-s1', 'a'),
        createResponse('r-s2', 'test-model', [{ text: 'b' }], usage(50, 20)),
      ),
    });

    // Critical: the stream wrapper is iterated AFTER retryContext.run resolves
    // its synchronous body. The closure-captured snapshot must carry values
    // through to the finally block's endLLMRequestSpan call.
    // 重要: ストリームラッパーは retryContext.run が同期的な本体を解決した「後」に反復される。
    // クロージャーに捕捉したスナップショットが、finally ブロックの endLLMRequestSpan 呼び出しまで値を運ばなければならない。
    await retryContext.run(
      { attempt: 2, requestSetupMs: 500, retryTotalDelayMs: 400 },
      async () => {
        await streamFrom(generator, 'prompt-retry-stream');
      },
    );

    expect(llmSpan().endMetadata).toMatchObject({
      success: true,
      attempt: 2,
      requestSetupMs: 500,
      retryTotalDelayMs: 400,
      inputTokens: 50,
      outputTokens: 20,
    });
  });

  // 【補足】ストリーミング: フレームの外で反復した場合は既定値になること。
  it('stream: defaults attempt=1 when iterated outside any retry frame', async () => {
    await runStream(streams(resp('r-s3', 'a')), 'prompt-stream-direct');

    expectNoRetryFrame();
  });

  // 【補足】アイドルタイムアウト経路でも、スナップショットした試行情報がタイムアウト時のスパン終了処理に渡ること。
  it('stream idle-timeout path: retrySnapshot propagates to the setTimeout-fired endLLMRequestSpan (R2 #8)', async () => {
    // Review comment R2 #8: the idle-timeout `setTimeout` fires in a separate
    // macrotask; the closure-captured retrySnapshot must reach its
    // endLLMRequestSpan call. Fake timers must be on from the START so the
    // 5-min setTimeout inside loggingStreamWrapper uses the fake clock.
    //
    // 日本語
    // レビューコメント R2 #8: アイドルタイムアウトの `setTimeout` は別のマクロタスクで発火する
    // （その時点では ALS のフレームは引き継がれない）。クロージャーに捕捉した retrySnapshot が、
    // そこでの endLLMRequestSpan 呼び出しに届かなければならない。loggingStreamWrapper 内の 5 分の
    // setTimeout がフェイク時計を使うよう、フェイクタイマーは最初から有効にしておく必要がある。
    vi.useFakeTimers();

    const { retryContext } = await import('../../utils/retryContext.js');

    // Holds the first .next() until released after the timers advance past
    // the idle timeout, without actually hanging the test runner.
    // 最初の .next() を、タイマーがアイドルタイムアウトを過ぎて解放されるまで保留する。
    // テストランナー自体を実際にハングさせることはない。
    const streamBlocker = deferred();
    const generator = makeGenerator({
      stream: resolving(
        (async function* () {
          await streamBlocker.promise;
          yield resp('never', 'x');
        })(),
      ),
    });
    let iterator: AsyncGenerator<GenerateContentResponse> | undefined;
    let pendingNext:
      | Promise<IteratorResult<GenerateContentResponse>>
      | undefined;

    // generateContentStream captures the retrySnapshot inside the retry
    // frame. The first .next() enters the for-await, resets the idle timer
    // and blocks on streamBlocker, so the 5-min timeout is already scheduled.
    // generateContentStream はリトライフレーム内で retrySnapshot を捕捉する。最初の .next() は for-await に入り、
    // アイドルタイマーをリセットして streamBlocker で待機するので、5 分のタイムアウトは既に予約されている。
    await retryContext.run(
      { attempt: 4, requestSetupMs: 3000, retryTotalDelayMs: 2500 },
      async () => {
        const stream = await generator.generateContentStream(
          helloRequest(),
          'prompt-idle-timeout',
        );
        iterator = stream[Symbol.asyncIterator]();
        pendingNext = iterator.next();
      },
    );

    // Advance past the 5-minute idle timeout (STREAM_IDLE_TIMEOUT_MS).
    // 5 分のアイドルタイムアウト（STREAM_IDLE_TIMEOUT_MS）を過ぎるまで時間を進める。
    await vi.advanceTimersByTimeAsync(6 * 60_000);

    streamBlocker.resolve(); // so the generator can clean up （ジェネレーターが後始末できるように）
    const lateChunk = await pendingNext;
    expect(lateChunk?.done).toBe(false);
    await iterator?.return(undefined);

    vi.useRealTimers();

    const timeoutRecord = loggingSpanRecords.find(
      (r) =>
        r.name === 'qwen-code.llm_request' &&
        r.endMetadata !== undefined &&
        r.endMetadata.error === 'Stream span timed out (idle)',
    );
    expect(timeoutRecord).toBeDefined();
    expect(timeoutRecord!.attributes[TTFC]).toBeUndefined();
    const meta = timeoutRecord!.endMetadata!;
    expect(meta.attempt).toBe(4);
    expect(meta.requestSetupMs).toBe(3000);
    expect(meta.retryTotalDelayMs).toBe(2500);
    expect(meta.error).toBe('Stream span timed out (idle)');
  });
});
