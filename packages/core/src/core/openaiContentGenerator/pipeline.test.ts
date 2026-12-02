/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI 互換 API 向けのリクエスト実行パイプライン
// ContentGenerationPipeline（./pipeline.ts）の単体テスト。
// パイプラインは packages/core/src/core/openaiContentGenerator/openaiContentGenerator.ts から
// 生成され、Gemini 形式（@google/genai）のリクエストを OpenAI 形式に変換して SDK の
// chat.completions.create() を呼び、応答（非ストリーミング: execute() / ストリーミング: executeStream()）を
// Gemini 形式へ戻す。テストでは主に次を検証する:
//   1. ワイヤー（実際に送信される HTTP ボディ）に載るフィールド（thinking/reasoning 系のノブ、
//      max_tokens 等の出力予算、tool_choice、キャッシュキー等）がプロバイダー・モデルごとに正しいこと
//   2. 「thinking 必須」エラーからの学習と 1 回だけの再試行、エラーの秘匿化（redact）
//   3. ストリーミング時のチャンク結合、finish の保留（park）と flush、思考タグ漏洩の扱い
//   4. ストリームの無通信タイムアウト（idle）と総寿命上限（lifetime）のガード
// converter（OpenAIContentConverter）や OpenAI SDK はモックし、パイプライン自身の挙動に焦点を当てる。
// 一部のテストでは本物のプロバイダークラス（DashScope / Default / DeepSeek）を通して end-to-end で確認する。
import type { Mock } from 'vitest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type OpenAI from 'openai';
import type { Candidate, GenerateContentParameters, Part } from '@google/genai';
import {
  FinishReason,
  FunctionCallingConfigMode,
  GenerateContentResponse,
  Type,
} from '@google/genai';
import type { ErrorHandler, PipelineConfig } from './types.js';
import {
  ContentGenerationPipeline,
  NonSSEResponseError,
  StreamContentError,
  StreamInactivityTimeoutError,
  StreamLifetimeExceededError,
} from './pipeline.js';
import { OpenAIContentConverter } from './converter.js';
import { toolCallArgumentsWereIncomplete } from '../incomplete-tool-call-args.js';
import { openaiRequestCaptureContext } from './requestCaptureContext.js';
import { observeRequestDispatch } from '../loggingContentGenerator/request-dispatch.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';
import type { Config } from '../../config/config.js';
import {
  AuthType,
  type ContentGeneratorConfig,
  type PromptCacheSharingParameters,
} from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';
import { determineProvider } from './index.js';
import { DefaultOpenAICompatibleProvider } from './provider/default.js';
import { DashScopeOpenAICompatibleProvider } from './provider/dashscope.js';
import {
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_MAX_LIFETIME_MS,
  MAX_STREAM_GUARD_TIMEOUT_MS,
  QWEN_STREAM_IDLE_TIMEOUT_MS_ENV,
  QWEN_STREAM_MAX_LIFETIME_MS_ENV,
} from './constants.js';
import { logProtocolTagSanitized } from '../../telemetry/loggers.js';
import {
  getGenAiUsageProvenance,
  setGenAiUsageProvenance,
} from '../../telemetry/gen-ai-usage.js';
import { setToolCallPreparations } from '../tool-call-preparation.js';
import { runWithAgentContext } from '../../agents/runtime/agent-context.js';
import { runInForkContext } from '../../tools/agent/fork-subagent.js';
import { findProviderById } from '../../providers/all-providers.js';
import {
  buildInstallPlan,
  resolveBaseUrl,
} from '../../providers/provider-config.js';
import { DeepSeekOpenAICompatibleProvider } from './provider/deepseek.js';
import { getBuiltinDeepSeekReasoning } from '../deepseek-reasoning.js';
import { fnCall } from '../../test-utils/model-fixtures.js';
import { getErrorStatus } from '../../utils/errors.js';
import { retryContext } from '../../utils/retryContext.js';
import { resolveModelPreferenceReasoning } from '../../models/model-preferences.js';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される（vi.mock はファイル先頭へ巻き上げられる）。
// ファクトリ内から参照するモック関数はここで作っておく必要がある。Java の static 初期化順序に近い注意点。
const mockReportOpenAiRequest = vi.hoisted(() => vi.fn());
const mockReportOpenAiResponse = vi.hoisted(() => vi.fn());
const mockReportOpenAiChunk = vi.hoisted(() => vi.fn());
const mockPipelineWarn = vi.hoisted(() => vi.fn());
/** Span attribute writes made through the attempt handle, keyed as recorded. （試行ハンドル経由で書き込まれたスパン属性を、記録されたキーごとに保持する。） */
const mockSpanAttributes = vi.hoisted(() => new Map<string, unknown>());

vi.mock('./converter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./converter.js')>();
  return {
    // The pipeline settles a parked truncation override with this pure numeric
    // verdict, so it must stay real here — only the converter class is stubbed.
    //
    // 日本語
    // パイプラインは保留中の「切り詰め（truncation）上書き」を、この純粋な数値判定関数で確定させるため、
    // ここでは本物のままにしておく必要がある。スタブ化するのは converter クラスだけ。
    corroborateTruncationFromCompletionTokens:
      actual.corroborateTruncationFromCompletionTokens,
    OpenAIContentConverter: {
      convertLlmRequestToOpenAI: vi.fn(),
      convertOpenAIResponseToLlm: vi.fn(),
      convertOpenAIChunkToLlm: vi.fn(),
      convertLlmToolsToOpenAI: vi.fn(),
    },
  };
});
// 【補足】OpenAI SDK 全体をモック化（実際の HTTP 通信は行わない）。クライアントは beforeEach で手組みする。
vi.mock('openai');
// 【補足】'OPENAI_PIPELINE' タグのロガーだけ warn を差し替え、パイプラインが出す警告を検証できるようにする。
vi.mock('../../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      return tag === 'OPENAI_PIPELINE'
        ? { ...logger, warn: mockPipelineWarn }
        : logger;
    },
  };
});
// 【補足】テレメトリ送信はモック化し、呼び出しの有無・回数だけを検証する。
vi.mock('../../telemetry/loggers.js', () => ({
  logProtocolTagSanitized: vi.fn(),
}));
vi.mock('../../telemetry/gen-ai-request.js', () => ({
  reportOpenAiRequest: mockReportOpenAiRequest,
  reportOpenAiResponse: mockReportOpenAiResponse,
  reportOpenAiChunk: mockReportOpenAiChunk,
}));

const DASHSCOPE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const TOKEN_PLAN_URL =
  'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1';
/** A connection error naming proxy credentials, and its redacted form. （プロキシ認証情報を含む接続エラー文字列と、その秘匿化（redact）後の形。） */
const PROXY_ERROR = 'connect ECONNREFUSED token@proxy.local:8080';
const PROXY_ERROR_REDACTED = 'connect ECONNREFUSED <redacted>@proxy.local:8080';

/** `it.each` rows from cases keyed by full title (`$title` would truncate). （完全なタイトルをキーにしたケース群から it.each の行を作る（`$title` だと切り詰められるため）。） */
const titled = <T>(cases: Record<string, T>) => Object.entries(cases);

/** `it.each` rows from cases keyed by `name`, for `$name` titles. （`name` をキーにしたケース群から、`$name` タイトル用の it.each 行を作る。） */
const named = <T>(cases: Record<string, T>) =>
  Object.entries(cases).map(([name, row]) => ({ name, ...row }));

/** A single-turn user request. （1 ターンだけのユーザーリクエスト。） */
function userRequest(
  model = 'test-model',
  config?: GenerateContentParameters['config'],
): GenerateContentParameters {
  return {
    model,
    contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
    ...(config ? { config } : {}),
  };
}

/** A request with thinking turned off, the shape side queries send. （thinking を無効にしたリクエスト。サイドクエリ（side query: 分類器や要約などの補助的な問い合わせ）が送る形。） */
const sideQuery = (model = 'test-model') =>
  userRequest(model, { thinkingConfig: { includeThoughts: false } });

/** Request config forcing the respond_in_schema tool (classifier shape). （respond_in_schema ツールの呼び出しを強制するリクエスト設定（分類器が使う形）。） */
function forcedToolConfig(
  includeThoughts: boolean | undefined,
): GenerateContentParameters['config'] {
  return {
    thinkingConfig: { includeThoughts },
    tools: [
      {
        functionDeclarations: [
          {
            name: 'respond_in_schema',
            parameters: { type: Type.OBJECT, properties: {} },
          },
        ],
      },
    ],
    // 【補足】mode: ANY はツール呼び出しを必須にする指定。OpenAI 形式では tool_choice: 'required' に相当する。
    toolConfig: {
      functionCallingConfig: { mode: FunctionCallingConfigMode.ANY },
    },
  };
}

/** A 400 whose message says the model only accepts thinking turned on. （「このモデルは thinking 有効しか受け付けない」という内容の 400 エラー。） */
const requiredThinkingError = (
  message = 'The value of the enable_thinking parameter is restricted to True.',
) => Object.assign(new Error(message), { status: 400 });

/** An OpenAI stream chunk with a single choice. （choice を 1 つだけ持つ OpenAI のストリームチャンク。） */
function chunkOf(
  delta: Record<string, unknown> = {},
  finish_reason: string | null = null,
  fields: Record<string, unknown> = {},
): OpenAI.Chat.ChatCompletionChunk {
  return {
    id: 'chunk',
    choices: [{ delta, finish_reason }],
    ...fields,
  } as unknown as OpenAI.Chat.ChatCompletionChunk;
}

/** A stream chunk with no choices (keep-alive, trailing, or usage-only). （choices が空のストリームチャンク（keep-alive、末尾チャンク、usage のみのチャンク）。） */
const noChoiceChunk = (fields: Record<string, unknown> = {}) =>
  chunkOf({}, null, { choices: [], ...fields });

/** An SDK stream yielding `items` in order; an Error item is thrown instead. （`items` を順に返す SDK ストリーム。Error の要素は yield せず throw する。） */
// 【補足】async *[Symbol.asyncIterator]() は非同期ジェネレーター。for await...of で回せるオブジェクトになり、
// OpenAI SDK の Stream オブジェクトの代役になる。
function streamOf(...items: unknown[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) {
        if (item instanceof Error) throw item;
        yield item as OpenAI.Chat.ChatCompletionChunk;
      }
    },
  };
}

/** A converted response built from `fields`. （`fields` から組み立てた変換済みレスポンス。） */
const responseWith = (fields: Partial<GenerateContentResponse>) =>
  Object.assign(new GenerateContentResponse(), fields);

/** A converted response whose single model candidate carries `parts`. （単一の model 候補（candidate）が `parts` を持つ変換済みレスポンス。） */
const responseOf = (
  parts: Part[] = [],
  candidate: Partial<Candidate> = {},
  fields: Partial<GenerateContentResponse> = {},
) =>
  responseWith({
    ...fields,
    candidates: [{ content: { parts, role: 'model' }, index: 0, ...candidate }],
  });

/** `responseOf` with a STOP finish reason. （finishReason が STOP の `responseOf`。） */
const finishOf = (
  parts: Part[] = [],
  fields: Partial<GenerateContentResponse> = {},
) => responseOf(parts, { finishReason: FinishReason.STOP }, fields);

// 【補足】Gemini 形式の usageMetadata（トークン使用量）を作るヘルパー。
const usage = (prompt = 10, candidates = 20, total = 30) => ({
  promptTokenCount: prompt,
  candidatesTokenCount: candidates,
  totalTokenCount: total,
});

/** Drains `gen` into `into` (returned). （`gen` を最後まで読み切って `into` に詰め、それを返す。） */
async function collect<T>(gen: AsyncIterable<T>, into: T[] = []) {
  for await (const item of gen) into.push(item);
  return into;
}

/** Drains `gen`; resolves with what it yielded and the error that ended it. （`gen` を読み切り、yield された要素と、終了原因となったエラーを返す。） */
async function settle<T>(gen: AsyncIterable<T>) {
  const items: T[] = [];
  let error: unknown;
  try {
    await collect(gen, items);
  } catch (e) {
    error = e;
  }
  return { items, error };
}

/** The next value `iterator` yields; throws if it is already done. （`iterator` が次に返す値。既に終了していれば例外を投げる。） */
async function nextValue<T>(iterator: AsyncIterator<T>) {
  const result = await iterator.next();
  if (result.done) throw new Error('Expected another response.');
  return result.value;
}

/** Wire usage fields for a stream chunk. （ストリームチャンク用の、ワイヤー形式（OpenAI 形式）の usage フィールド。） */
const wireUsage = (prompt = 10, completion = 20, total = 30) => ({
  usage: {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
  },
});

/** A test-model request carrying `signal`. （`signal`（中断シグナル AbortSignal）を持つ test-model 向けリクエスト。） */
const abortable = (signal = new AbortController().signal) =>
  userRequest('test-model', { abortSignal: signal });

/** Asserts each `expected` field of `body`; an undefined value means absent. （`body` の各 `expected` フィールドを検証する。値が undefined なら「存在しない」ことを意味する。） */
function expectFields(
  body: Record<string, unknown>,
  expected: Record<string, unknown>,
) {
  for (const [key, value] of Object.entries(expected)) {
    expect(body[key]).toEqual(value);
  }
}

/** `response` finished with STOP and carries the default `usage()`. （`response` が STOP で終了し、既定の `usage()` を持つことを検証する。） */
function expectStopWithUsage(response: GenerateContentResponse) {
  expect(response.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
  expect(response.usageMetadata).toEqual(usage());
}

// 【補足】ここから本体のテスト。beforeEach で毎回、モックの OpenAI クライアント・プロバイダー・
// エラーハンドラー・設定を組み立て直し、新しい ContentGenerationPipeline を生成する。
describe('ContentGenerationPipeline', () => {
  const httpResponse = (
    headers: Record<string, string>,
    body: ReadableStream | null = null,
  ) => ({ headers: new Headers(headers), status: 200, body }) as Response;

  let pipeline: ContentGenerationPipeline;
  let mockConfig: PipelineConfig;
  let mockProvider: OpenAICompatibleProvider;
  let mockClient: OpenAI;
  let mockConverter: typeof OpenAIContentConverter;
  let mockErrorHandler: ErrorHandler;
  let mockContentGeneratorConfig: ContentGeneratorConfig;
  let mockCliConfig: Config;

  // 【補足】mockErrorHandler.handle は受け取ったエラーをそのまま再 throw する。
  // 実装（packages/core/src/core/openaiContentGenerator/errorHandler.ts）も最終的に throw するため、
  // テストでは「どのエラーが渡されたか」を検証できるようにしている。
  beforeEach(() => {
    vi.clearAllMocks();
    mockSpanAttributes.clear();
    activeHandle = attemptHandle();
    mockReportOpenAiRequest.mockReturnValue(activeHandle);

    mockClient = {
      baseURL: DEFAULT_OPENAI_BASE_URL,
      chat: {
        completions: {
          create: vi.fn(),
        },
      },
    } as unknown as OpenAI;

    // The pipeline snapshots request-scoped state into context and calls the
    // stateless (mocked) converter namespace directly.
    //
    // 日本語
    // パイプラインはリクエスト単位の状態をコンテキストにスナップショットし、
    // ステートレスな（ここではモック化された）converter の名前空間を直接呼び出す。
    mockConverter = OpenAIContentConverter;

    mockProvider = {
      buildClient: vi.fn().mockReturnValue(mockClient),
      buildRequest: vi.fn().mockImplementation((req) => req),
      buildHeaders: vi.fn().mockReturnValue({}),
      getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
    };

    mockErrorHandler = {
      handle: vi.fn().mockImplementation((error: unknown) => {
        throw error;
      }),
      shouldSuppressErrorLogging: vi.fn().mockReturnValue(false),
    } as unknown as ErrorHandler;

    mockCliConfig = {} as Config;
    mockContentGeneratorConfig = {
      model: 'test-model',
      authType: 'openai' as AuthType,
      // Official endpoint so response_format assertions exercise the
      // buildResponseFormat gate (custom endpoints suppress it).
      //
      // 日本語
      // 公式エンドポイントにしておくことで、response_format の検証が buildResponseFormat の
      // ゲートを通るようにする（カスタムエンドポイントでは response_format が抑止される）。
      baseUrl: 'https://api.openai.com/v1',
      samplingParams: {
        temperature: 0.7,
        top_p: 0.9,
        max_tokens: 1000,
      },
    } as ContentGeneratorConfig;

    mockConfig = {
      cliConfig: mockCliConfig,
      provider: mockProvider,
      contentGeneratorConfig: mockContentGeneratorConfig,
      errorHandler: mockErrorHandler,
    };

    pipeline = new ContentGenerationPipeline(mockConfig);
  });

  // 【補足】SDK の chat.completions.create をモックとして取り出すショートカット。送信ボディの検証に使う。
  const createMock = () => mockClient.chat.completions.create as Mock;

  /**
   * The handle the pipeline is given for one attempt. `recordResponseAttribute`
   * is the only member the OpenRouter capture uses, so it records into a map
   * rather than standing up a real span.
   *
   * 日本語
   * 1 回の試行（attempt）でパイプラインに渡されるハンドル。OpenRouter 属性のキャプチャが使うのは
   * `recordResponseAttribute` だけなので、本物のスパン（トレースの単位）を立てずにマップへ記録する。
   */
  const attemptHandle = () => ({
    controller: {
      recordResponseAttribute: (
        handle: unknown,
        key: string,
        value: unknown,
      ) => {
        if (handle !== activeHandle) return;
        mockSpanAttributes.set(key, value);
      },
    },
    generation: 1,
  });
  let activeHandle: ReturnType<typeof attemptHandle> | undefined;

  /** The body the SDK received on its `index`-th create() call. （SDK が `index` 回目の create() 呼び出しで受け取ったボディ。） */
  const sentBody = (index = 0) => createMock().mock.calls.at(index)![0];

  /** Rebuilds `pipeline` over the current config with `overrides` applied. （現在の設定に `overrides` を適用して `pipeline` を作り直す。） */
  function pipelineWith(overrides: Partial<ContentGeneratorConfig>) {
    mockContentGeneratorConfig = {
      ...mockContentGeneratorConfig,
      ...overrides,
    } as ContentGeneratorConfig;
    mockConfig = {
      ...mockConfig,
      contentGeneratorConfig: mockContentGeneratorConfig,
    };
    pipeline = new ContentGenerationPipeline(mockConfig);
  }

  /** Mocks the converter plus a successful non-streaming completion. （converter と、成功する非ストリーミング応答をまとめてモックする。） */
  function mockCompletion(
    messages: unknown[] = [{ role: 'user', content: 'Hello' }],
    completion: unknown = {
      id: 'r',
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    },
  ) {
    const llmResponse = new GenerateContentResponse();
    (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue(messages);
    (mockConverter.convertOpenAIResponseToLlm as Mock).mockReturnValue(
      llmResponse,
    );
    createMock().mockResolvedValue(completion);
    return { messages, completion, llmResponse };
  }

  /** `mockCompletion(messages)`, then executes `request`. （`mockCompletion(messages)` の後に `request` を実行する。） */
  async function executeOk(
    request: PromptCacheSharingParameters = userRequest(),
    promptId = 'test-prompt-id',
    messages?: unknown[],
  ) {
    const mocked = mockCompletion(messages);
    return { ...mocked, result: await pipeline.execute(request, promptId) };
  }

  /**
   * Rebuilds the pipeline with `overrides`, executes, and returns the SDK
   * body. A `Provider` given builds the requests for real, on the new config.
   *
   * 日本語
   * `overrides` でパイプラインを作り直して実行し、SDK に渡ったボディを返す。
   * `Provider` が指定された場合は、新しい設定の上で本物のプロバイダーがリクエストを組み立てる。
   */
  async function executeWith(
    overrides: Partial<ContentGeneratorConfig>,
    request: GenerateContentParameters,
    promptId = 'forked_query',
    Provider?:
      | typeof DefaultOpenAICompatibleProvider
      | typeof DashScopeOpenAICompatibleProvider,
  ) {
    pipelineWith(overrides);
    if (Provider) {
      const realProvider = new Provider(mockContentGeneratorConfig, {
        getContentGeneratorConfig: () => ({ enableCacheControl: false }),
      } as unknown as Config);
      (mockProvider.buildRequest as Mock).mockImplementation((req) =>
        realProvider.buildRequest(req, promptId),
      );
    }
    await executeOk(request, promptId);
    return sentBody();
  }

  /** Makes the provider hook add `fields` to every request it builds. （プロバイダーのフック（buildRequest）が、組み立てる全リクエストに `fields` を追加するようにする。） */
  const providerAdds = (fields: Record<string, unknown>) =>
    (mockProvider.buildRequest as Mock).mockImplementation((req) => ({
      ...req,
      ...fields,
    }));

  /** Mocks the converted tool list for a `forcedToolConfig` request. （`forcedToolConfig` リクエスト用に、変換後のツール一覧をモックする。） */
  const mockForcedTool = () =>
    (mockConverter.convertLlmToolsToOpenAI as Mock).mockResolvedValue([
      { type: 'function', function: { name: 'respond_in_schema' } },
    ]);

  /** Rebuilds `pipeline` on a real provider class with a mocked client. （本物のプロバイダークラス上に、モッククライアントを使って `pipeline` を作り直す。） */
  function pipelineOnProvider(
    Provider: new (
      config: ContentGeneratorConfig,
      cliConfig: Config,
    ) => OpenAICompatibleProvider,
  ) {
    const provider = new Provider(mockContentGeneratorConfig, mockCliConfig);
    vi.spyOn(provider, 'buildClient').mockReturnValue(mockClient);
    pipeline = new ContentGenerationPipeline({
      ...mockConfig,
      provider,
      cliConfig: mockCliConfig,
      contentGeneratorConfig: mockContentGeneratorConfig,
    });
  }

  /** Serves `stream` from create() and starts a streaming request. （create() から `stream` を返すようにし、ストリーミングリクエストを開始する。） */
  function streamFrom(
    stream: unknown,
    request: PromptCacheSharingParameters = userRequest(),
    promptId = 'test-prompt-id',
  ) {
    (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
    createMock().mockResolvedValue(stream);
    return pipeline.executeStream(request, promptId);
  }

  // 【補足】DashScope の tool_stream（ツール呼び出し引数のストリーミング）をユーザーが samplingParams で
  // 明示的に false にした場合、パイプラインやプロバイダーが true で上書きしないことを確認する。
  it('preserves an explicit DashScope samplingParams.tool_stream opt-out', async () => {
    const model = 'qwen3.8-max';
    pipelineWith({
      model,
      baseUrl: DASHSCOPE_URL,
      enableCacheControl: false,
      enableRequestMetadata: false,
      samplingParams: { tool_stream: false },
    });
    mockCliConfig = {
      getContentGeneratorConfig: () => mockContentGeneratorConfig,
    } as Config;
    pipelineOnProvider(DashScopeOpenAICompatibleProvider);
    mockForcedTool();

    await collect(
      await streamFrom(streamOf(), userRequest(model, forcedToolConfig(false))),
    );

    expect(sentBody()).toMatchObject({
      stream: true,
      tools: [{ type: 'function', function: { name: 'respond_in_schema' } }],
      tool_stream: false,
    });
  });

  /** Makes the chunk converter return `responses`, one per call. （チャンク変換が `responses` を 1 回に 1 つずつ返すようにする。） */
  function convertChunksTo(...responses: GenerateContentResponse[]) {
    const convert = mockConverter.convertOpenAIChunkToLlm as Mock;
    for (const response of responses) convert.mockReturnValueOnce(response);
  }

  /**
   * Makes every chunk conversion assign `contextFields()` onto the request
   * context (as the real converter does for held tags) and return `response`.
   *
   * 日本語
   * すべてのチャンク変換で、リクエストコンテキストに `contextFields()` を代入し（本物の converter が
   * 保留中のタグに対して行うのと同じ）、`response` を返すようにする。
   */
  function convertChunksSetting(
    contextFields: () => Record<string, unknown>,
    response: GenerateContentResponse,
  ) {
    (mockConverter.convertOpenAIChunkToLlm as Mock).mockImplementation(
      (_chunk, context) => {
        Object.assign(context, contextFields());
        return response;
      },
    );
  }

  /** Makes every chunk conversion return `response`. （すべてのチャンク変換が `response` を返すようにする。） */
  const convertEveryChunkTo = (response: GenerateContentResponse) =>
    (mockConverter.convertOpenAIChunkToLlm as Mock).mockReturnValue(response);

  /**
   * Runs `body` with the real chunk converter installed on the module-level
   * stub, then puts the factory default back. That stub is shared with every
   * later test in this file and the top-level `vi.clearAllMocks()` clears
   * calls without uninstalling implementations, so an explicit restore is what
   * keeps the suite order-independent.
   *
   * 日本語
   * モジュールレベルのスタブに本物のチャンク変換関数を組み込んで `body` を実行し、その後ファクトリの
   * 既定状態に戻す。このスタブはファイル内の後続テストすべてと共有されており、トップレベルの
   * `vi.clearAllMocks()` は呼び出し履歴を消すだけで実装（mockImplementation）は外さない。
   * そのため明示的に元へ戻すことで、テストの実行順序に依存しないようにしている。
   */
  async function withRealChunkConverter(
    body: () => Promise<void>,
    parsingOptions: Record<string, boolean> = {
      contentOnlyThinkingTagLeaks: true,
    },
  ) {
    const actual =
      await vi.importActual<typeof import('./converter.js')>('./converter.js');
    vi.mocked(
      OpenAIContentConverter.convertOpenAIChunkToLlm,
    ).mockImplementation(actual.OpenAIContentConverter.convertOpenAIChunkToLlm);
    mockProvider.getResponseParsingOptions = vi
      .fn()
      .mockReturnValue(parsingOptions);
    // 【補足】try/finally で、body が失敗しても必ず mockReset() でスタブを初期状態に戻す。
    try {
      await body();
    } finally {
      vi.mocked(OpenAIContentConverter.convertOpenAIChunkToLlm).mockReset();
    }
  }

  /** Streams `chunks` (an Error item throws) and collects what is yielded. （`chunks` をストリーミングし（Error の要素は throw される）、yield されたものを集める。） */
  const streamed = async (...chunks: unknown[]) =>
    collect(await streamFrom(streamOf(...chunks)));

  /** Makes create() reject with `error`. （create() が `error` で reject するようにする。） */
  function failCreate(error: Error) {
    (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
    createMock().mockRejectedValue(error);
  }

  /** The AbortSignal the SDK received on its first create() call. （SDK が最初の create() 呼び出しで受け取った AbortSignal。） */
  const sentSignal = () => createMock().mock.calls[0][1]?.signal as AbortSignal;

  /**
   * `promise` rejects with the `redacted` message, the error handler saw that
   * message for `request`, and `original`'s own message no longer has `secret`.
   *
   * 日本語
   * `promise` が秘匿化後（`redacted`）のメッセージで reject されること、エラーハンドラーが `request` に
   * 対してそのメッセージを受け取ったこと、元のエラー `original` 自身のメッセージからも `secret` が
   * 消えていることを検証する。
   */
  async function expectRedacted(
    promise: Promise<unknown>,
    request: GenerateContentParameters,
    original: Error,
    redacted: string,
    secret: string,
  ) {
    await expect(promise).rejects.toThrow(redacted);
    expect(mockErrorHandler.handle).toHaveBeenCalledWith(
      expect.objectContaining({ message: redacted }),
      expect.any(Object),
      request,
    );
    expect(original.message).not.toContain(secret);
  }
  // 【補足】コンストラクタでプロバイダーの buildClient() が呼ばれ、OpenAI クライアントが作られることを確認する。
  describe('constructor', () => {
    it('should initialize with correct configuration', () => {
      expect(mockProvider.buildClient).toHaveBeenCalled();
    });
  });

  // 【補足】非ストリーミング実行 execute() のテスト群。リクエスト変換・送信ボディの形
  // （モデル名、ツール、thinking/reasoning 系フィールド、出力予算）・再試行・エラー処理・中断シグナルを検証する。
  describe('execute', () => {
    // 【補足】正常系の一連の流れ: リクエスト変換 → SDK 呼び出し（stream: false、samplingParams 反映）
    // → テレメトリへのリクエスト/レスポンス報告 → レスポンス変換、の各段階が正しい引数で呼ばれることを確認する。
    it('should successfully execute non-streaming request', async () => {
      const request = userRequest();
      const telemetryAttempt = {};
      mockReportOpenAiRequest.mockReturnValueOnce(telemetryAttempt);

      const { messages, completion, llmResponse, result } =
        await executeOk(request);

      const context = expect.objectContaining({
        model: 'test-model',
        modalities: {},
      });
      expect(result).toBe(llmResponse);
      expect(mockConverter.convertLlmRequestToOpenAI).toHaveBeenCalledWith(
        request,
        context,
      );
      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'test-model',
          messages,
          stream: false,
          temperature: 0.7,
          top_p: 0.9,
          max_tokens: 1000,
        }),
        expect.objectContaining({ signal: undefined }),
      );
      expect(mockReportOpenAiRequest).toHaveBeenCalledWith(sentBody());
      expect(mockReportOpenAiResponse).toHaveBeenCalledWith(
        telemetryAttempt,
        completion,
      );
      expect(mockConverter.convertOpenAIResponseToLlm).toHaveBeenCalledWith(
        completion,
        context,
      );
    });

    /** Executes a request for `model`; `expected` reaches converter and SDK. （`model` 向けのリクエストを実行し、`expected` のモデル名が converter と SDK に届くことを検証する。） */
    async function expectModelUsed(model: string, expected: string) {
      const request = userRequest(model);
      const { llmResponse, result } = await executeOk(request);

      expect(result).toBe(llmResponse);
      expect(mockConverter.convertLlmRequestToOpenAI).toHaveBeenCalledWith(
        request,
        expect.objectContaining({ model: expected }),
      );
      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({ model: expected }),
        expect.any(Object),
      );
    }

    it('should use request.model when provided', async () => {
      // request.model takes precedence over contentGeneratorConfig.model
      // request.model は contentGeneratorConfig.model より優先される
      await expectModelUsed('override-model', 'override-model');
    });

    // 【補足】プロバイダーの getRequestContextOverrides() と設定値の優先関係、および
    // エンドポイント（DashScope かどうか）から自動決定される変換オプション（splitToolMedia、
    // toolResultContentFormat、useAudioDataUri）が converter のコンテキストへ正しく渡ることを表形式で確認する。
    it.each(
      titled<{
        overrides: object;
        config: Partial<ContentGeneratorConfig>;
        expected: object;
      }>({
        'should apply provider request context overrides': {
          overrides: { splitToolMedia: true },
          config: {},
          expected: { splitToolMedia: true },
        },
        'should let provider request context overrides take precedence over content generator config':
          {
            overrides: { splitToolMedia: false },
            config: { splitToolMedia: true },
            expected: { splitToolMedia: false },
          },
        // With neither source setting splitToolMedia it defaults to true, so
        // tool-returned images leave the spec-violating `role: "tool"`
        // message (#4876).
        //
        // 日本語
        // どちらの設定元も splitToolMedia を指定しない場合は既定で true になり、ツールが返した画像は
        // 仕様違反となる `role: "tool"` メッセージから分離される（#4876）。
        'should default splitToolMedia to true when neither provider override nor content generator config sets it (issue #4876)':
          {
            overrides: {},
            config: { splitToolMedia: undefined },
            expected: { splitToolMedia: true },
          },
        'should pass configured tool result content format to the converter': {
          overrides: {},
          config: { toolResultContentFormat: 'string' },
          expected: { toolResultContentFormat: 'string' },
        },
        'should let provider tool result content format overrides take precedence':
          {
            overrides: { toolResultContentFormat: 'string' },
            config: { toolResultContentFormat: 'parts' },
            expected: { toolResultContentFormat: 'string' },
          },
        'should auto-select Data URI audio encoding on DashScope-compatible endpoints':
          {
            overrides: {},
            config: {
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            },
            expected: { useAudioDataUri: true },
          },
        'should auto-select raw base64 audio encoding on non-DashScope OpenAI-compatible endpoints':
          {
            overrides: {},
            config: {
              baseUrl: 'https://api.openai.com/v1',
            },
            expected: { useAudioDataUri: false },
          },
        'should auto-select raw base64 audio encoding on local SGLang/vLLM endpoints':
          {
            overrides: {},
            config: {
              baseUrl: 'http://127.0.0.1:8000/v1',
            },
            expected: { useAudioDataUri: false },
          },
        'should let provider useAudioDataUri overrides take precedence over endpoint detection':
          {
            overrides: { useAudioDataUri: false },
            config: {
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            },
            expected: { useAudioDataUri: false },
          },
        'should let provider useAudioDataUri=true override non-DashScope endpoints':
          {
            overrides: { useAudioDataUri: true },
            config: {
              baseUrl: 'https://api.openai.com/v1',
            },
            expected: { useAudioDataUri: true },
          },
      }),
    )('%s', async (_title, { overrides, config, expected }) => {
      Object.assign(mockContentGeneratorConfig, config);
      mockProvider.getRequestContextOverrides = vi
        .fn()
        .mockReturnValue(overrides);
      const request = userRequest();

      await executeOk(request);

      expect(mockConverter.convertLlmRequestToOpenAI).toHaveBeenCalledWith(
        request,
        expect.objectContaining(expected),
      );
    });

    it('should fall back to configured model when request.model is empty', async () => {
      // An empty (falsy) model string falls back to contentGeneratorConfig.model
      // 空文字（falsy な値）のモデル名なら contentGeneratorConfig.model にフォールバックする
      await expectModelUsed('', 'test-model');
    });

    // 【補足】Gemini 形式の functionDeclarations が converter で OpenAI の tools へ変換され、
    // 既定の tool_choice 'auto' とともに送信ボディへ載ることを確認する。
    it('should handle tools in request', async () => {
      const request = userRequest('test-model', {
        tools: [
          {
            functionDeclarations: [
              {
                name: 'test-function',
                description: 'Test function',
                parameters: { type: Type.OBJECT, properties: {} },
              },
            ],
          },
        ],
      });
      const mockTools = [
        { type: 'function', function: { name: 'test-function' } },
      ] as OpenAI.Chat.ChatCompletionTool[];
      (mockConverter.convertLlmToolsToOpenAI as Mock).mockResolvedValue(
        mockTools,
      );
      const { llmResponse, result } = await executeOk(request);

      expect(result).toBe(llmResponse);
      expect(mockConverter.convertLlmRequestToOpenAI).toHaveBeenCalledWith(
        request,
        expect.objectContaining({ model: 'test-model' }),
      );
      expect(mockConverter.convertLlmToolsToOpenAI).toHaveBeenCalledWith(
        request.config!.tools,
        'auto',
        false,
      );
      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({ tools: mockTools }),
        expect.objectContaining({ signal: undefined }),
      );
    });

    // 【補足】ツールスキーマの「opening」（convertLlmToolsToOpenAI の第 3 引数）が、SDK クライアントの実際の
    // baseURL が DashScope かどうかで切り替わることを確認する（設定の baseUrl 未指定時はクライアント側の URL を見る）。
    it.each([
      { baseUrl: DASHSCOPE_URL, clientUrl: DASHSCOPE_URL, enabled: true },
      { baseUrl: undefined, clientUrl: DASHSCOPE_URL, enabled: true },
      { baseUrl: '', clientUrl: DEFAULT_OPENAI_BASE_URL, enabled: false },
    ])(
      'sets schema opening to $enabled for SDK endpoint $clientUrl (configured: $baseUrl)',
      async ({ baseUrl, clientUrl, enabled }) => {
        const request = userRequest('qwen4-max', {
          tools: [{ functionDeclarations: [{ name: 'test-function' }] }],
        });
        mockClient.baseURL = clientUrl;
        (mockConverter.convertLlmToolsToOpenAI as Mock).mockResolvedValue([]);

        await executeWith({ baseUrl }, request);

        expect(mockConverter.convertLlmToolsToOpenAI).toHaveBeenCalledWith(
          request.config!.tools,
          'auto',
          enabled,
        );
      },
    );

    it('should skip empty tools array in request', async () => {
      // tools: [] must NOT reach the API request
      // tools: [] は API リクエストに含めてはならない
      await executeOk(userRequest('test-model', { tools: [] }));

      expect(mockConverter.convertLlmToolsToOpenAI).not.toHaveBeenCalled();
      expect(sentBody().tools).toBeUndefined();
    });

    // Rows default to the DashScope endpoint and includeThoughts: true.
    // 各行は特に指定がなければ DashScope エンドポイントと includeThoughts: true を既定とする。
    // 【補足】強制ツール呼び出し（tool_choice: 'required'）と thinking の組み合わせの表形式テスト。
    // thinking が有効なときに tool_choice: 'required' を送ると多くのモデルが 400 を返すため、パイプラインは
    // thinking 有効時に tool_choice を外す。一方 thinkingMandatory（thinking 必須）モデルでは thinking を
    // 無効化する形（enable_thinking: false / reasoning_effort: 'none'）を送ってはならない。
    it.each(
      named<{
        baseUrl?: string;
        model: string;
        requestModel?: string;
        extraBody?: Record<string, unknown>;
        thinkingMandatory?: boolean;
        reasoning?: ContentGeneratorConfig['reasoning'];
        includeThoughts?: boolean;
        expectedThinking?: boolean;
        expectedToolChoice?: string;
        expectedReasoningEffort?: string;
      }>({
        'keep thinking for a thinkingMandatory model on Token Plan side queries':
          {
            baseUrl: TOKEN_PLAN_URL,
            model: 'qwen3.8-max-preview',
            extraBody: { enable_thinking: true },
            thinkingMandatory: true,
            includeThoughts: false,
            expectedThinking: true,
          },
        'apply thinkingMandatory to any qwen model on any DashScope endpoint': {
          model: 'qwen3.9-turbo',
          extraBody: { enable_thinking: true },
          thinkingMandatory: true,
          includeThoughts: false,
          expectedThinking: true,
        },
        'remove required tool selection when thinking is enabled on the wire': {
          model: 'qwen3.7-max',
          extraBody: { enable_thinking: true },
          expectedThinking: true,
        },
        'remove required tool selection when reasoning effort enables thinking':
          {
            model: 'qwen3.8-max',
            extraBody: { reasoning_effort: 'high' },
          },
        'remove required tool selection when thinking budget enables thinking':
          {
            model: 'qwen3.8-max',
            extraBody: { thinking_budget: 4096 },
          },
        'remove required tool selection when a string thinking budget enables thinking':
          {
            model: 'qwen3.8-max',
            extraBody: { thinking_budget: '4096' },
            reasoning: { effort: 'high' },
          },
        'preserve required tool selection when thinking is explicitly disabled alongside a budget':
          {
            model: 'qwen3-max',
            extraBody: { thinking_budget: 4096 },
            includeThoughts: false,
            expectedThinking: false,
            expectedToolChoice: 'required',
          },
        'preserve required tool selection when reasoning effort is none': {
          model: 'qwen3.8-max',
          extraBody: { reasoning_effort: 'none' },
          expectedToolChoice: 'required',
        },
        'preserve required tool selection for a non-qwen model with a user reasoning_effort':
          {
            baseUrl: TOKEN_PLAN_URL,
            model: 'glm-5.2',
            extraBody: { reasoning_effort: 'high' },
            expectedToolChoice: 'required',
          },
        ...Object.fromEntries(
          ['gpt-5-pro', 'gpt-6-astra'].map((model) => [
            `preserve required tool selection for name-derived mandatory ${model}`,
            {
              baseUrl: 'https://idealab.alibaba-inc.com/api/openai/v1',
              model,
              includeThoughts: false,
              expectedToolChoice: 'required',
            },
          ]),
        ),
        'preserve required tool selection when thinking is not enabled': {
          model: 'qwen3.7-max',
          expectedToolChoice: 'required',
        },
        'emit the tier-native disable shape under the config-level reasoning opt-out':
          {
            model: 'qwen3.8-max',
            extraBody: { reasoning_effort: 'high' },
            reasoning: false,
            expectedReasoningEffort: 'none',
            expectedToolChoice: 'required',
          },
        'emit the tier-native disable shape under the per-request thinking opt-out':
          {
            model: 'qwen3.8-max',
            extraBody: { reasoning_effort: 'high' },
            includeThoughts: false,
            expectedReasoningEffort: 'none',
            expectedToolChoice: 'required',
          },
        'never emit the disable even under the reasoning opt-out': {
          baseUrl: TOKEN_PLAN_URL,
          model: 'qwen3.8-max-preview',
          extraBody: { enable_thinking: true },
          thinkingMandatory: true,
          reasoning: false,
          includeThoughts: false,
          expectedThinking: true,
        },
        'still force-disable hybrid models that only declare extra_body.enable_thinking':
          {
            baseUrl: TOKEN_PLAN_URL,
            model: 'qwen3.7-max',
            extraBody: { enable_thinking: true },
            includeThoughts: false,
            expectedThinking: false,
            expectedToolChoice: 'required',
          },
        'allow automatic tool selection when mandatory thinking stays on': {
          baseUrl: TOKEN_PLAN_URL,
          model: 'qwen3.8-max-preview',
          extraBody: { enable_thinking: true },
          thinkingMandatory: true,
          expectedThinking: true,
        },
        'not inherit mandatory thinking through request.model overrides': {
          baseUrl: TOKEN_PLAN_URL,
          model: 'qwen3.8-max-preview',
          requestModel: 'qwen3.7-max',
          extraBody: { enable_thinking: true },
          thinkingMandatory: true,
          includeThoughts: false,
          expectedThinking: false,
          expectedToolChoice: 'required',
        },
        'drop a contradictory thinking disable for aliased mandatory models': {
          baseUrl: TOKEN_PLAN_URL,
          model: 'token-plan-model-alias',
          extraBody: { enable_thinking: false },
          thinkingMandatory: true,
          includeThoughts: false,
        },
        'preserve required tool selection when a null thinking budget means unset':
          {
            model: 'qwen3-max',
            extraBody: { thinking_budget: null },
            expectedToolChoice: 'required',
          },
        'strip the tier-native disable shape for thinkingMandatory models': {
          baseUrl: TOKEN_PLAN_URL,
          model: 'qwen3.8-max-preview',
          extraBody: { reasoning_effort: 'none' },
          thinkingMandatory: true,
          expectedReasoningEffort: undefined,
        },
      }),
    )('should $name', async (testCase) => {
      // Simulate the provider merging user extra_body last (see dashscope.ts).
      // プロバイダーがユーザーの extra_body を最後にマージする動作を再現する（dashscope.ts 参照）。
      providerAdds(testCase.extraBody ?? {});
      mockForcedTool();

      const apiCall = await executeWith(
        {
          baseUrl: testCase.baseUrl ?? DASHSCOPE_URL,
          model: testCase.model,
          extra_body: testCase.extraBody,
          thinkingMandatory: testCase.thinkingMandatory,
          reasoning: testCase.reasoning,
        } as Partial<ContentGeneratorConfig>,
        userRequest(
          testCase.requestModel ?? testCase.model,
          forcedToolConfig(testCase.includeThoughts ?? true),
        ),
        'side-query:permissions-classifier',
      );

      expect(apiCall.enable_thinking).toBe(testCase.expectedThinking);
      expect(apiCall.tool_choice).toBe(testCase.expectedToolChoice);
      if ('expectedReasoningEffort' in testCase) {
        expect(apiCall.reasoning_effort).toBe(testCase.expectedReasoningEffort);
      }
    });

    it('keeps forced tool selection for a non-qwen preset shape end to end', async () => {
      // The table above mocks buildRequest as a plain extra_body merge, so run
      // the real DashScope provider here: its family-gated drop keeps the glm
      // preset's enable_thinking, and the pipeline's clause is family-gated
      // too — on glm the field is an opaque no-op (GLM reads
      // thinking.enabled), so tool_choice=required must survive for its
      // forced-tool side queries.
      //
      // 日本語
      // 上の表は buildRequest を単純な extra_body のマージとしてモックしているので、ここでは本物の DashScope
      // プロバイダーを通す。プロバイダーのモデルファミリー限定の削除処理は glm プリセットの enable_thinking を残し、
      // パイプライン側の条件もファミリー限定である。glm ではこのフィールドは意味を持たない no-op
      // （GLM は thinking.enabled を読む）ので、強制ツールのサイドクエリでは tool_choice=required が残らなければならない。
      mockForcedTool();
      const apiCall = await executeWith(
        {
          baseUrl: TOKEN_PLAN_URL,
          model: 'glm-5.2',
          authType: AuthType.QWEN_OAUTH,
          extra_body: { enable_thinking: true, reasoning_effort: 'high' },
        },
        userRequest('glm-5.2', forcedToolConfig(true)),
        'side-query:combined-shape',
        DashScopeOpenAICompatibleProvider,
      );

      expectFields(apiCall, {
        enable_thinking: true,
        reasoning_effort: 'high',
        tool_choice: 'required',
      });
    });

    // 【補足】reasoning effort の 'max' ティアは段階式 DashScope ファミリーでは受け付けられないため、
    // 実プロバイダー経由で xhigh に丸められて送られることを確認する。
    it.each([
      'qwen3.8-max',
      'qwen-latest-series-invite-202610-m6',
      'qwen4-plus',
    ])(
      'never ships the max tier to the tiered DashScope family end to end (%s)',
      async (model) => {
        // `/effort max` persists the tier in config, so a raw pass-through 400s
        // on this and every later request of the session: through the real
        // provider, the wire body must carry the tier capped at xhigh.
        //
        // 日本語
        // `/effort max` はティアを設定に永続化するので、そのまま素通しするとこのリクエストもセッション内の
        // 以降のリクエストもすべて 400 になる。本物のプロバイダーを通した送信ボディでは、ティアが xhigh に
        // 制限されていなければならない。
        const apiCall = await executeWith(
          {
            baseUrl: DASHSCOPE_URL,
            model,
            authType: AuthType.QWEN_OAUTH,
            reasoning: { effort: 'max' },
          },
          userRequest(model, {
            thinkingConfig: { includeThoughts: true },
          }),
          'prompt-id',
          DashScopeOpenAICompatibleProvider,
        );

        // The tier ships alone — no competing nested knob.
        // ティアは単独で送られる — 競合するネストされたノブ（reasoning オブジェクト）は付かない。
        expectFields(apiCall, {
          reasoning_effort: 'xhigh',
          reasoning: undefined,
        });
      },
    );

    // 【補足】以下の qwen4 系テストは、thinking 無効時の出力上限（131072）に max_tokens /
    // max_completion_tokens がクランプ（上限で切り詰め）されること、thinking 有効時は 262144 のままであること、
    // 他の qwen4 ルートには適用されないことを確認する。
    it('clamps qwen4 non-thinking output to the 131072 range', async () => {
      // The auto budget is sized for thinking mode (262144, ceiling-exempt).
      // With thinking disabled the non-thinking cap is 131072, so a short
      // prompt must not ship the thinking-sized max_tokens (400 range error).
      //
      // 日本語
      // 自動の出力予算は thinking モード向けのサイズ（262144、上限チェック対象外）になっている。
      // thinking 無効時の上限は 131072 なので、短いプロンプトでも thinking 用サイズの max_tokens を
      // 送ってはならない（送ると範囲外として 400 エラーになる）。
      const apiCall = await executeWith(
        {
          baseUrl: DASHSCOPE_URL,
          model: 'qwen4-max',
          authType: AuthType.QWEN_OAUTH,
          samplingParams: undefined,
          reasoning: false,
        },
        userRequest('qwen4-max'),
        'prompt-id',
        DashScopeOpenAICompatibleProvider,
      );
      expectFields(apiCall, {
        reasoning_effort: 'none',
        max_tokens: 131072,
      });
    });

    it('keeps the qwen4 thinking-mode output budget above the non-thinking cap', async () => {
      const apiCall = await executeWith(
        {
          baseUrl: DASHSCOPE_URL,
          model: 'qwen4-max',
          authType: AuthType.QWEN_OAUTH,
          samplingParams: undefined,
          reasoning: { effort: 'high' },
        },
        userRequest('qwen4-max', { thinkingConfig: { includeThoughts: true } }),
        'prompt-id',
        DashScopeOpenAICompatibleProvider,
      );
      expectFields(apiCall, {
        reasoning_effort: 'high',
        max_tokens: 262144,
      });
    });

    it('clamps an explicit user max_tokens to the non-thinking cap when thinking is off', async () => {
      // samplingParams merge into the base request before the reasoning
      // shaping, so the clamp bounds an explicit user ceiling too — it only
      // shrinks the value, never raises it.
      //
      // 日本語
      // samplingParams は reasoning の整形より前にベースリクエストへマージされるので、このクランプは
      // ユーザーが明示した上限にも効く — 値を小さくするだけで、大きくすることはない。
      const apiCall = await executeWith(
        {
          baseUrl: DASHSCOPE_URL,
          model: 'qwen4-max',
          authType: AuthType.QWEN_OAUTH,
          samplingParams: { max_tokens: 200000 },
          reasoning: false,
        },
        userRequest('qwen4-max'),
        'prompt-id',
        DashScopeOpenAICompatibleProvider,
      );
      expectFields(apiCall, {
        reasoning_effort: 'none',
        max_tokens: 131072,
      });
    });

    it('clamps a provider output-budget key to the non-thinking cap when thinking is off', async () => {
      // The budget can travel under max_completion_tokens (samplingParams
      // escape hatch) instead of max_tokens; the non-thinking clamp must
      // bound that key too, not just max_tokens.
      //
      // 日本語
      // 出力予算は max_tokens ではなく max_completion_tokens（samplingParams の抜け道）で渡されることもある。
      // thinking 無効時のクランプは max_tokens だけでなくこのキーにも適用されなければならない。
      const apiCall = await executeWith(
        {
          baseUrl: DASHSCOPE_URL,
          model: 'qwen4-max',
          authType: AuthType.QWEN_OAUTH,
          samplingParams: { max_completion_tokens: 262144 },
          reasoning: false,
        },
        userRequest('qwen4-max'),
        'prompt-id',
        DashScopeOpenAICompatibleProvider,
      );
      expectFields(apiCall, {
        reasoning_effort: 'none',
        max_completion_tokens: 131072,
      });
    });

    it('keeps an explicit provider output-budget key below the non-thinking cap', async () => {
      const apiCall = await executeWith(
        {
          baseUrl: DASHSCOPE_URL,
          model: 'qwen4-max',
          authType: AuthType.QWEN_OAUTH,
          samplingParams: { max_completion_tokens: 50000 },
          reasoning: false,
        },
        userRequest('qwen4-max'),
        'prompt-id',
        DashScopeOpenAICompatibleProvider,
      );
      expectFields(apiCall, {
        reasoning_effort: 'none',
        max_completion_tokens: 50000,
      });
    });

    it('does not apply the qwen4-max non-thinking cap to other qwen4 routes', async () => {
      const apiCall = await executeWith(
        {
          baseUrl: DASHSCOPE_URL,
          model: 'qwen4-plus',
          authType: AuthType.QWEN_OAUTH,
          samplingParams: { max_completion_tokens: 200000 },
          reasoning: false,
        },
        userRequest('qwen4-plus'),
        'prompt-id',
        DashScopeOpenAICompatibleProvider,
      );
      expectFields(apiCall, {
        reasoning_effort: 'none',
        max_completion_tokens: 200000,
      });
    });

    it('never ships the max tier to a generic OpenAI-compatible endpoint end to end', async () => {
      // The same persisted-tier failure through the real default provider.
      // 同じ「永続化されたティア」による失敗を、本物のデフォルトプロバイダー経由で確認する。
      const apiCall = await executeWith(
        {
          baseUrl: 'https://llm.example.com/v1',
          model: 'gpt-5.4',
          // Exercise the configured-tier path without sampling overrides.
          // sampling の上書きなしで、設定済みティアの経路を通す。
          samplingParams: undefined,
          reasoning: { effort: 'max' },
        },
        userRequest('gpt-5.4', { thinkingConfig: { includeThoughts: true } }),
        'prompt-id',
        DefaultOpenAICompatibleProvider,
      );

      expectFields(apiCall, {
        reasoning_effort: 'xhigh',
        reasoning: undefined,
      });
    });

    // 【補足】モデル設定の capabilities.reasoning（モデルが対応する effort ティアや無効化フィールド）の例。
    const gpt55Capability = {
      model: 'gpt-5.5',
      capability: {
        thinking: true,
        efforts: ['low', 'high'],
        defaultEffort: 'high',
        disableField: 'reasoning_effort',
      },
    };
    // Rows default to model gpt-5.4, reasoning { effort: 'high' } and empty
    // samplingParams.
    //
    // 日本語
    // 各行は特に指定がなければ model gpt-5.4、reasoning { effort: 'high' }、空の samplingParams を既定とする。
    // 【補足】GPT 系モデルで、設定の reasoning、samplingParams、extra_body、モデルの capability が
    // どう優先・合成されて reasoning_effort / reasoning フィールドになるかを、本物の Default プロバイダー経由で検証する表。
    // null や空文字は「未設定のプレースホルダー」として扱われ、設定済み effort が使われる点に注意。
    it.each(
      named<{
        model?: string;
        configuredModel?: string;
        baseUrl?: string;
        reasoning?: ContentGeneratorConfig['reasoning'];
        samplingParams?: Record<string, unknown>;
        extraBody?: Record<string, unknown>;
        includeThoughts?: boolean;
        capability?: Record<string, unknown>;
        expected: Record<string, unknown>;
      }>({
        'capability with sampling null': {
          ...gpt55Capability,
          samplingParams: { reasoning_effort: null },
          expected: { reasoning_effort: 'high' },
        },
        'capability with sampling empty string': {
          ...gpt55Capability,
          samplingParams: { reasoning_effort: '' },
          expected: { reasoning_effort: 'high' },
        },
        'capability with extra-body null': {
          ...gpt55Capability,
          extraBody: { reasoning_effort: null },
          expected: { reasoning_effort: 'high' },
        },
        'capability with raw nested extra body': {
          ...gpt55Capability,
          extraBody: { reasoning: { effort: 'low' } },
          expected: { reasoning: { effort: 'low' } },
        },
        'configured GPT tiers ahead of the built-in fallback': {
          reasoning: { effort: 'max' },
          expected: { reasoning_effort: 'max' },
          capability: {
            thinking: true,
            efforts: ['medium', 'max'],
            defaultEffort: 'max',
            disableField: 'reasoning_effort',
          },
        },
        'configured effort with a token budget': {
          samplingParams: { max_completion_tokens: 1024 },
          expected: { reasoning_effort: 'high', max_completion_tokens: 1024 },
        },
        'over-ceiling effort with a token budget': {
          model: 'gpt-5.1',
          reasoning: { effort: 'max' },
          samplingParams: { max_completion_tokens: 1024 },
          expected: { reasoning_effort: 'high', max_completion_tokens: 1024 },
        },
        'configured effort with a null flat placeholder': {
          samplingParams: { reasoning_effort: null },
          expected: { reasoning_effort: 'high' },
        },
        'an empty-string flat placeholder': {
          samplingParams: { reasoning_effort: '' },
          expected: { reasoning_effort: 'high' },
        },
        'an extra-body empty string clearing a flat override': {
          samplingParams: { reasoning_effort: 'none' },
          extraBody: { reasoning_effort: '' },
          expected: { reasoning_effort: 'high' },
        },
        'an explicit nested null in sampling parameters': {
          samplingParams: { reasoning: null },
          expected: { reasoning: null },
        },
        'an explicit nested null in extra body': {
          samplingParams: { max_completion_tokens: 1024 },
          extraBody: { reasoning: null },
          expected: { reasoning: null, max_completion_tokens: 1024 },
        },
        'configured effort after an extra-body null replaces a flat override': {
          samplingParams: { reasoning_effort: 'none' },
          extraBody: { reasoning_effort: null },
          expected: { reasoning_effort: 'high' },
        },
        'a configured reasoning budget with an extra-body flat override': {
          reasoning: { effort: 'high', budget_tokens: 8192 },
          samplingParams: { max_completion_tokens: 1024 },
          extraBody: { reasoning_effort: 'low' },
          expected: {
            reasoning_effort: 'low',
            reasoning: { budget_tokens: 8192 },
            max_completion_tokens: 1024,
          },
        },
        'a non-mandatory GPT model on OpenRouter': {
          model: 'openai/gpt-5.4',
          baseUrl: OPENROUTER_URL,
          reasoning: false,
          expected: { reasoning: { enabled: false } },
        },
        'configured model fallback with a token budget': {
          model: '',
          configuredModel: 'gpt-5.4',
          samplingParams: { max_completion_tokens: 1024 },
          expected: { reasoning_effort: 'high', max_completion_tokens: 1024 },
        },
        'GPT-6 effort with a token budget': {
          model: 'gpt-6-astra',
          samplingParams: { max_completion_tokens: 1024 },
          expected: { reasoning_effort: 'high', max_completion_tokens: 1024 },
        },
        'GPT-6 mandatory thinking with a raw disable value': {
          model: 'gpt-6-astra',
          samplingParams: { reasoning_effort: 'none' },
          expected: {},
        },
        'GPT-6 mandatory thinking on OpenRouter': {
          model: 'openai/gpt-6-astra',
          baseUrl: OPENROUTER_URL,
          reasoning: false,
          expected: {},
        },
        'the wire model thinking rules over the configured GPT-6 model': {
          model: 'gpt-5.5',
          configuredModel: 'gpt-6-astra',
          includeThoughts: false,
          expected: { reasoning_effort: 'none' },
        },
        'an explicit flat override': {
          samplingParams: { reasoning_effort: 'low' },
          expected: { reasoning_effort: 'low' },
        },
        'an explicit nested override': {
          samplingParams: { reasoning: { effort: 'low' } },
          expected: { reasoning: { effort: 'low' } },
        },
        'no configured effort': { reasoning: undefined, expected: {} },
        'disabled thinking': {
          reasoning: false,
          samplingParams: { reasoning_effort: 'high' },
          expected: { reasoning_effort: 'none' },
        },
        'per-request disabled thinking': {
          model: 'gpt-5.5',
          includeThoughts: false,
          expected: { reasoning_effort: 'none' },
        },
        'mandatory GPT thinking': {
          model: 'gpt-5.3-codex',
          reasoning: false,
          expected: {},
        },
        'a non-GPT sampling request': {
          model: 'custom-model',
          expected: {},
        },
      }),
    )('sends $name through the real provider', async (testCase) => {
      const model = testCase.model ?? 'gpt-5.4';
      mockContentGeneratorConfig = {
        ...mockContentGeneratorConfig,
        baseUrl: testCase.baseUrl ?? mockContentGeneratorConfig.baseUrl,
        model: testCase.configuredModel ?? model,
        reasoning:
          'reasoning' in testCase ? testCase.reasoning : { effort: 'high' },
        samplingParams: testCase.samplingParams ?? {},
        extra_body: testCase.extraBody,
      } as ContentGeneratorConfig;
      if (testCase.capability) {
        mockCliConfig = {
          ...mockCliConfig,
          getResolvedModelConfig: vi.fn(() => ({
            capabilities: { reasoning: testCase.capability },
          })),
        } as unknown as Config;
      }
      pipelineOnProvider(DefaultOpenAICompatibleProvider);

      await executeOk(
        userRequest(model, {
          thinkingConfig: { includeThoughts: testCase.includeThoughts },
        }),
        'prompt-id',
      );

      const { expected } = testCase;
      const body = sentBody();
      expect(body).toMatchObject(expected);
      expect(body.reasoning).toEqual(
        'reasoning' in expected ? expected['reasoning'] : undefined,
      );
      expect(body.reasoning_effort).toEqual(
        'reasoning_effort' in expected
          ? expected['reasoning_effort']
          : undefined,
      );
    });

    it('never ships the escape-hatch disable shape to a thinkingMandatory model end to end', async () => {
      // The provider canonicalizes the documented extra_body
      // `enable_thinking: false` escape hatch into the tiered family's disable
      // shape (`reasoning_effort: 'none'`) even when no effort tier ships. The
      // thinkingMandatory strip must catch that shape too: on a
      // mandatory-thinking model it fails the request, like the boolean it
      // replaced.
      //
      // 日本語
      // プロバイダーは、ドキュメント化された extra_body の `enable_thinking: false` という抜け道を、
      // effort ティアが送られない場合でも段階式ファミリーの無効化の形（`reasoning_effort: 'none'`）へ正規化する。
      // thinkingMandatory 用の除去処理はこの形も捕捉しなければならない。thinking 必須モデルでは、
      // これが置き換えた boolean と同様に、リクエストを失敗させてしまうからである。
      mockForcedTool();
      const apiCall = await executeWith(
        {
          baseUrl: TOKEN_PLAN_URL,
          model: 'qwen3.8-max-preview',
          authType: AuthType.QWEN_OAUTH,
          thinkingMandatory: true,
          extra_body: { enable_thinking: false },
        },
        userRequest('qwen3.8-max-preview', forcedToolConfig(true)),
        'side-query:escape-hatch',
        DashScopeOpenAICompatibleProvider,
      );

      expectFields(apiCall, {
        enable_thinking: undefined,
        reasoning_effort: undefined,
        tool_choice: undefined,
      });
    });

    // 【補足】thinking 必須を知らないモデルに無効化の形を送り 400 を受けたら、「このモデルは thinking 必須」と
    // 学習して thinking 有効で 1 回だけ再試行し、以降のリクエストでは最初から有効で送る（create は計 3 回）ことを確認する。
    // 再試行で成功したのでエラーハンドラーは呼ばれない。
    it('learns required thinking from a provider error and retries once', async () => {
      pipelineWith({
        baseUrl: TOKEN_PLAN_URL,
        model: 'qwen3.8-max-preview',
        extra_body: { enable_thinking: true },
      });
      providerAdds({ enable_thinking: true });
      mockForcedTool();
      mockCompletion();
      createMock().mockRejectedValueOnce(requiredThinkingError());
      const request = userRequest(
        'qwen3.8-max-preview',
        forcedToolConfig(false),
      );

      await pipeline.execute(request, 'forked_query');
      await pipeline.execute(request, 'forked_query');

      const calls = createMock().mock.calls;
      expect(calls).toHaveLength(3);
      // The tier-native disable shape is reasoning_effort: 'none' (this family
      // reads no boolean knob), and the retry trigger must recognise it.
      //
      // 日本語
      // 段階式ファミリー本来の無効化の形は reasoning_effort: 'none'（このファミリーは boolean のノブを読まない）
      // であり、再試行のトリガーはこの形も認識しなければならない。
      expect(calls[0][0]).toMatchObject({
        reasoning_effort: 'none',
        tool_choice: 'required',
      });
      expect(calls[0][0].enable_thinking).toBeUndefined();
      for (const call of calls.slice(1)) {
        expectFields(call[0], {
          enable_thinking: true,
          tool_choice: undefined,
        });
      }
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
    });

    // 【補足】retryContext で singleAttempt: true（1 回だけの試行）が指定されている場合は、thinking 必須エラーでも
    // 再試行せずにそのままエラーを返し、SDK 側の再試行も maxRetries: 0 で無効化されることを確認する。
    it('returns a required-thinking error on a single attempt', async () => {
      const model = 'qwen3.8-max-preview';
      pipelineWith({
        baseUrl: TOKEN_PLAN_URL,
        model,
        extra_body: { enable_thinking: true },
      });
      providerAdds({ enable_thinking: true });
      mockCompletion();
      const error = requiredThinkingError();
      createMock().mockRejectedValueOnce(error);
      const context = {
        attempt: 1,
        retryTotalDelayMs: 0,
        requestSetupMs: 0,
        singleAttempt: true,
      };

      await expect(
        retryContext.run(context, () =>
          pipeline.execute(sideQuery(model), 'side-query:mod-model-complete'),
        ),
      ).rejects.toBe(error);
      expect(createMock()).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reasoning_effort: 'none' }),
        expect.objectContaining({ maxRetries: 0 }),
      );
    });

    // 【補足】以下の 3 件は、Qwen 以外のカスタムゲートウェイでの thinking 無効化を確認する。
    // ユーザーが extra_body で enable_thinking（または chat_template_kwargs.enable_thinking）を明示宣言していれば
    // サイドクエリでは false に反転させる（兄弟キーは保持）が、宣言されていなければ勝手に追加しない。
    it('flips explicit extra_body.enable_thinking to false on custom non-Qwen gateways when thoughts are disabled', async () => {
      const model = 'custom-reasoning-model';
      providerAdds({ enable_thinking: true });

      const apiCall = await executeWith(
        {
          baseUrl: 'https://custom-gateway.example.com/v1',
          model,
          extra_body: { enable_thinking: true },
        },
        sideQuery(model),
      );

      expect(apiCall.enable_thinking).toBe(false);
    });

    it('flips explicit chat_template_kwargs.enable_thinking to false on custom non-Qwen gateways while preserving sibling keys', async () => {
      const model = 'custom-reasoning-model';
      providerAdds({
        chat_template_kwargs: { enable_thinking: true, preserve_flag: 'yes' },
      });

      const apiCall = await executeWith(
        {
          baseUrl: 'https://custom-gateway.example.com/v1',
          model,
          extra_body: {
            chat_template_kwargs: {
              enable_thinking: true,
              preserve_flag: 'yes',
            },
          },
        },
        sideQuery(model),
      );

      expect(apiCall.chat_template_kwargs).toEqual({
        enable_thinking: false,
        preserve_flag: 'yes',
      });
    });

    it('does not invent enable_thinking on custom non-Qwen gateways that did not declare it', async () => {
      const model = 'custom-plain-model';

      const apiCall = await executeWith(
        {
          baseUrl: 'https://custom-gateway.example.com/v1',
          model,
        },
        sideQuery(model),
      );

      expect(apiCall.enable_thinking).toBeUndefined();
      expect(apiCall.chat_template_kwargs).toBeUndefined();
    });

    // 【補足】thinkingMandatory が設定されていれば、サイドクエリでも enable_thinking: true のまま送ることを確認する。
    it('keeps explicit extra_body.enable_thinking true when thinkingMandatory is set on a custom gateway', async () => {
      const model = 'custom-mandatory-model';
      providerAdds({ enable_thinking: true });

      const apiCall = await executeWith(
        {
          baseUrl: 'https://custom-gateway.example.com/v1',
          model,
          thinkingMandatory: true,
          extra_body: { enable_thinking: true },
        },
        sideQuery(model),
      );

      expect(apiCall.enable_thinking).toBe(true);
    });

    // 【補足】カスタムゲートウェイが反転後の enable_thinking: false を拒否した場合も、学習して true で再試行する。
    it('learns required thinking and retries when a custom gateway rejects the flipped enable_thinking: false', async () => {
      const model = 'custom-secretly-mandatory-model';
      pipelineWith({
        baseUrl: 'https://custom-gateway.example.com/v1',
        model,
        extra_body: { enable_thinking: true },
      });
      providerAdds({ enable_thinking: true });
      mockCompletion();
      createMock().mockRejectedValueOnce(
        requiredThinkingError('enable_thinking must be true for this model'),
      );

      await pipeline.execute(sideQuery(model), 'side-query:chat-compression');

      const calls = createMock().mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][0].enable_thinking).toBe(false);
      expect(calls[1][0].enable_thinking).toBe(true);
    });

    // 【補足】DeepSeek（thinking: { type: 'disabled' }）や OpenRouter（reasoning: { enabled: false }）のように
    // ゲートウェイ固有の無効化スイッチを送る場合は、矛盾する enable_thinking 系のフィールドを取り除くことを確認する。
    it('drops conflicting extra_body.enable_thinking when a gateway-native disable switch is already emitted', async () => {
      const model = 'deepseek-chat';
      providerAdds({
        enable_thinking: true,
        chat_template_kwargs: { enable_thinking: true },
      });

      const apiCall = await executeWith(
        {
          baseUrl: 'https://api.deepseek.com/v1',
          model,
          extra_body: {
            enable_thinking: true,
            chat_template_kwargs: { enable_thinking: true },
          },
        },
        sideQuery(model),
      );

      expect(apiCall.thinking).toEqual({ type: 'disabled' });
      expect(apiCall.enable_thinking).toBeUndefined();
      expect(apiCall.chat_template_kwargs).toBeUndefined();
    });

    it('drops conflicting chat_template_kwargs.enable_thinking on OpenRouter while keeping sibling keys', async () => {
      const model = 'anthropic/claude-sonnet-4';
      providerAdds({
        enable_thinking: true,
        chat_template_kwargs: { enable_thinking: true, keep_me: 1 },
      });

      const apiCall = await executeWith(
        {
          baseUrl: 'https://openrouter.ai/api/v1',
          model,
          extra_body: {
            enable_thinking: true,
            chat_template_kwargs: { enable_thinking: true, keep_me: 1 },
          },
        },
        sideQuery(model),
      );

      expect(apiCall.reasoning).toEqual({ enabled: false });
      expect(apiCall.enable_thinking).toBeUndefined();
      expect(apiCall.chat_template_kwargs).toEqual({ keep_me: 1 });
    });

    // 【補足】ストリーミング（executeStream）でも、thinking 必須エラーで学習・再試行が行われることを確認する。
    it('flips enable_thinking and retries on required-thinking error during executeStream', async () => {
      const model = 'custom-stream-mandatory-model';
      pipelineWith({
        baseUrl: 'https://custom-gateway.example.com/v1',
        model,
        extra_body: { enable_thinking: true },
      });
      providerAdds({ enable_thinking: true });
      convertChunksTo(finishOf([{ text: 'ok' }]));
      createMock()
        .mockRejectedValueOnce(
          requiredThinkingError('enable_thinking must be true for this model'),
        )
        .mockResolvedValueOnce(
          (async function* () {
            yield {
              id: 'chatcmpl-stream-1',
              object: 'chat.completion.chunk',
              created: 1,
              model,
              choices: [
                {
                  index: 0,
                  delta: { content: 'ok' },
                  finish_reason: 'stop',
                },
              ],
            };
          })(),
        );

      const stream = await pipeline.executeStream(
        sideQuery(model),
        'side-query:chat-compression',
      );
      const chunks = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
      }

      const calls = createMock().mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][0].enable_thinking).toBe(false);
      expect(calls[1][0].enable_thinking).toBe(true);
      expect(chunks.length).toBeGreaterThan(0);
    });

    // 【補足】Mod 用のモデル呼び出し（プロンプト ID 'side-query:mod-model-complete'）では、ユーザー設定の
    // samplingParams / extra_body に含まれる messages・tools・検索オプション・n・stream 等でリクエストの「封筒」
    // （envelope）が書き換えられないよう隔離し、出力予算も maxOutputTokens（8）以下に抑えることを確認する。
    it.each([
      ['max_tokens', 111, 8],
      ['max_completion_tokens', 111, 8],
      ['max_new_tokens', 4, 4],
    ])(
      'keeps the isolated Mod request envelope and bounds %s',
      async (outputField, configuredLimit, expectedLimit) => {
        const body = await retryContext.run(
          {
            attempt: 1,
            retryTotalDelayMs: 0,
            requestSetupMs: 0,
            singleAttempt: true,
          },
          () =>
            executeWith(
              {
                samplingParams: {
                  messages: [{ role: 'system', content: 'sampling override' }],
                  enable_search: true,
                  n: 2,
                },
                extra_body: {
                  model: 'different-model',
                  messages: [{ role: 'user', content: 'body override' }],
                  tools: [{ type: 'function' }],
                  functions: [{ name: 'legacy-function' }],
                  web_search_options: { search_context_size: 'low' },
                  search_options: { forced_search: true },
                  stream: true,
                  fixture_option: 'preserved',
                  [outputField]: configuredLimit,
                },
              },
              userRequest('requested-model', { maxOutputTokens: 8 }),
              'side-query:mod-model-complete',
              DefaultOpenAICompatibleProvider,
            ),
        );

        expectFields(body, {
          model: 'requested-model',
          messages: [{ role: 'user', content: 'Hello' }],
          tools: undefined,
          functions: undefined,
          enable_search: undefined,
          web_search_options: undefined,
          search_options: undefined,
          n: undefined,
          stream: false,
          fixture_option: 'preserved',
          max_tokens: undefined,
          [outputField]: expectedLimit,
        });
      },
    );

    // 【補足】通常のリクエストでは、設定された web_search_options がそのまま送られることを確認する（上の隔離との対比）。
    it('keeps configured hosted search options for ordinary requests', async () => {
      const search = { search_context_size: 'low' };
      const body = await executeWith(
        { extra_body: { web_search_options: search } },
        userRequest(),
        'normal-prompt',
        DefaultOpenAICompatibleProvider,
      );
      expect(body['web_search_options']).toEqual(search);
    });

    // 【補足】DashScope 以外のエンドポイントで、プロバイダー設定由来の thinking 無効化（enable_thinking: false）が
    // 「thinking 必須」エラーを招いた場合、再試行時にはその無効化だけを取り除き、無関係な chat_template_kwargs は
    // 残す（空になったら丸ごと削除する）ことを確認する。
    it.each([
      {
        name: 'preserving unrelated chat_template_kwargs',
        extraBody: {
          enable_thinking: false,
          chat_template_kwargs: {
            apply_chat_template: true,
            enable_thinking: false,
          },
        },
        initialChatTemplateKwargs: {
          apply_chat_template: true,
          enable_thinking: false,
        },
        retryChatTemplateKwargs: { apply_chat_template: true },
      },
      {
        name: 'removing empty chat_template_kwargs',
        extraBody: { chat_template_kwargs: { enable_thinking: false } },
        initialChatTemplateKwargs: { enable_thinking: false },
        retryChatTemplateKwargs: undefined,
      },
    ])(
      'retries without provider-configured thinking opt-outs on non-DashScope endpoints: $name',
      async ({
        extraBody,
        initialChatTemplateKwargs,
        retryChatTemplateKwargs,
      }) => {
        mockContentGeneratorConfig = {
          ...mockContentGeneratorConfig,
          baseUrl: 'https://llm.example.com/v1',
          model: 'Qwen3.6-27B',
          extra_body: extraBody,
        } as ContentGeneratorConfig;
        pipelineOnProvider(DefaultOpenAICompatibleProvider);
        mockCompletion();
        createMock().mockRejectedValueOnce(
          requiredThinkingError('enable_thinking must be true for this model'),
        );

        await pipeline.execute(sideQuery('Qwen3.6-27B'), 'forked_query');

        const calls = createMock().mock.calls;
        expect(calls).toHaveLength(2);
        expectFields(calls[0][0], {
          chat_template_kwargs: initialChatTemplateKwargs,
          enable_thinking: undefined,
        });
        expectFields(calls[1][0], {
          chat_template_kwargs: retryChatTemplateKwargs,
          enable_thinking: undefined,
        });
        expect(mockErrorHandler.handle).not.toHaveBeenCalled();
      },
    );

    /** Rejects create() with `errors` in turn: `request` fails on the last. （create() を `errors` で順に reject させ、最後のエラーで `request` が失敗することを検証する。） */
    async function expectRejectsAfter(
      request: GenerateContentParameters,
      calls: number,
      ...errors: Error[]
    ) {
      providerAdds({ enable_thinking: true });
      (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([
        { role: 'user', content: 'What is 2+2?' },
      ]);
      for (const error of errors) createMock().mockRejectedValueOnce(error);
      const last = errors.at(-1)!;

      await expect(pipeline.execute(request, 'forked_query')).rejects.toBe(
        last,
      );
      expect(createMock()).toHaveBeenCalledTimes(calls);
      expect(mockErrorHandler.handle).toHaveBeenCalledWith(
        last,
        expect.any(Object),
        request,
      );
    }

    // 【補足】再試行自体が失敗した場合は、その再試行時のエラーがエラーハンドラーに渡されることを確認する。
    it('handles the retry error when required-thinking retry fails', async () => {
      pipelineWith({
        baseUrl: TOKEN_PLAN_URL,
        model: 'qwen3.8-max-preview',
        extra_body: { enable_thinking: true },
      });
      await expectRejectsAfter(
        sideQuery('qwen3.8-max-preview'),
        2,
        requiredThinkingError(),
        new Error('retry failed'),
      );
    });

    // 【補足】中断シグナルが既に abort されていれば、thinking 必須エラーでも再試行しない（create は 1 回のみ）。
    it('does not retry required-thinking errors after abort', async () => {
      await expectRejectsAfter(
        userRequest('qwen3.8-max-preview', {
          abortSignal: AbortSignal.abort(),
          thinkingConfig: { includeThoughts: false },
        }),
        1,
        requiredThinkingError(),
      );
    });

    // 【補足】「thinking 必須」を示さない 400 エラーでは再試行しないことを確認する（誤検知の防止）。
    it.each([
      'Invalid request parameter.',
      'enable_thinking is not supported for this model',
    ])(
      'does not retry a non-required-thinking 400 error: %s',
      async (message) => {
        pipelineWith({ baseUrl: TOKEN_PLAN_URL, model: 'qwen3.8-max-preview' });
        (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([
          { role: 'user', content: 'Hello' },
        ]);
        const error = Object.assign(new Error(message), { status: 400 });
        createMock().mockRejectedValue(error);

        await expect(
          pipeline.execute(sideQuery('qwen3.8-max-preview'), 'forked_query'),
        ).rejects.toBe(error);
        expect(createMock()).toHaveBeenCalledTimes(1);
      },
    );

    // 【補足】reasoning_effort: 'none'（thinking 無効化）に対応するモデル（gpt-5.4）だけにそれを送り、
    // 対応しないモデル（gpt-5 や thinking 必須の gpt-6 系）では送らないことを確認する。
    it.each([
      ['gpt-5.4', 'none'],
      ['gpt-5', undefined],
      ['gpt-6-astra', undefined],
    ] as const)(
      'respects %s support for disabling thinking',
      async (model, expected) => {
        const apiCall = await executeWith(
          {
            samplingParams: { reasoning_effort: 'none' },
          } as Partial<ContentGeneratorConfig>,
          sideQuery(model),
          'side-query:permission-classifier',
        );
        expect(apiCall.reasoning_effort).toBe(expected);
      },
    );

    // Shared wiring for the capability cases below: an identity provider hook
    // so the assertions read the pipeline's own output, and a resolved model
    // config carrying whatever capability the case declares.
    //
    // 日本語
    // 以下の capability ケース用の共通の準備。プロバイダーのフックを恒等関数（何も変えない）にして
    // アサーションがパイプライン自身の出力を読むようにし、各ケースが宣言する capability を持つ
    // 解決済みモデル設定（getResolvedModelConfig の戻り値）を用意する。
    async function executeWithCapability(
      capability: unknown,
      configOverrides: Partial<ContentGeneratorConfig>,
      // Neutral id: the DeepSeek-V4 prefix now carries a built-in contract on
      // every host, which would mask the declared-capability path under test.
      // 日本語: 中立的な ID を使う。DeepSeek-V4 のプレフィックスは今やどのホストでも組み込みの契約を持つため、
      // それを使うとテスト対象の「宣言された capability」の経路が隠れてしまう。
      model = 'capability-probe',
    ): Promise<Record<string, unknown>> {
      mockCliConfig = {
        getResolvedModelConfig: vi
          .fn()
          .mockReturnValue({ capabilities: { reasoning: capability } }),
      } as unknown as Config;
      mockConfig = { ...mockConfig, cliConfig: mockCliConfig };
      pipelineWith({
        model,
        baseUrl: 'https://example.com/v1',
        ...configOverrides,
      });

      await executeOk(userRequest(model), 'main');
      return sentBody(-1);
    }

    /** A thinking capability with high/max tiers, disabled via `disableField`. （high/max ティアを持ち、`disableField` で無効化する thinking capability。） */
    const highMax = (disableField: string) => ({
      thinking: true,
      efforts: ['high', 'max'],
      defaultEffort: 'high',
      disableField,
    });

    /** Routes buildRequest through a `Provider` built on the current configs. （現在の設定で作った `Provider` に buildRequest を委譲する。） */
    const routeThrough = (
      Provider:
        | typeof DefaultOpenAICompatibleProvider
        | typeof DeepSeekOpenAICompatibleProvider,
    ) =>
      (mockProvider.buildRequest as Mock).mockImplementation((request) =>
        new Provider(mockContentGeneratorConfig, mockCliConfig).buildRequest(
          request,
          'test',
        ),
      );

    // 【補足】DeepSeek モデル向けの設定で determineProvider()（./index.ts）により実際のプロバイダーを選ばせ、
    // 実行後に SDK へ送られたボディ（ワイヤー）を返すヘルパー。settings で設定を、capability でモデル宣言を上書きする。
    async function deepSeekWire(
      settings: Partial<ContentGeneratorConfig>,
      capability?: unknown,
      requestModel?: string,
    ) {
      mockContentGeneratorConfig = {
        ...mockContentGeneratorConfig,
        model: 'deepseek-v4.1-flash-1017',
        baseUrl: 'https://api.deepseek.com/v1',
        authType: AuthType.USE_OPENAI,
        enableCacheControl: false,
        samplingParams: undefined,
        extra_body: undefined,
        reasoning: undefined,
        ...settings,
      };
      mockCliConfig = {
        ...mockCliConfig,
        getContentGeneratorConfig: () => mockContentGeneratorConfig,
        getResolvedModelConfig: vi
          .fn()
          .mockReturnValue(
            capability
              ? { capabilities: { reasoning: capability } }
              : undefined,
          ),
        getCliVersion: () => 'test',
      } as unknown as Config;
      const provider = determineProvider(
        mockContentGeneratorConfig,
        mockCliConfig,
      );
      vi.spyOn(provider, 'buildClient').mockReturnValue(mockClient);
      pipeline = new ContentGenerationPipeline({
        ...mockConfig,
        provider,
        cliConfig: mockCliConfig,
        contentGeneratorConfig: mockContentGeneratorConfig,
      });
      await executeOk(
        userRequest(requestModel ?? mockContentGeneratorConfig.model),
      );
      return sentBody(-1);
    }

    // 【補足】DeepSeek 公式・各種 Alibaba Cloud ホストで、組み込みの DeepSeek 用 reasoning 契約が働くことを確認する。
    // 設定の effort が low/high/max に正規化され（medium・xhigh は high へ）、thinking のオン/オフはホストに応じて
    // thinking: { type } か enable_thinking のどちらか一方だけで送られる。
    it.each([
      ['https://api.deepseek.com/v1', 'thinking'],
      [
        'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        'enable_thinking',
      ],
      [TOKEN_PLAN_URL, 'enable_thinking'],
      [DASHSCOPE_URL, 'enable_thinking'],
      ['https://model-proxy.alibaba-inc.com/v1', 'enable_thinking'],
      ['https://model-proxy.aliyun-inc.com/v1', 'enable_thinking'],
      ['https://model-proxy.alicloudapi.com/v1', 'enable_thinking'],
      [
        'https://gateway.cn-shanghai.pai-eas.aliyuncs.com/api/predict/demo/v1',
        'enable_thinking',
      ],
    ])(
      'sends built-in DeepSeek selection and defaults through %s',
      async (baseUrl, field) => {
        for (const [reasoning, effort] of [
          [undefined, 'high'],
          [{ effort: 'low' }, 'low'],
          [{ effort: 'high' }, 'high'],
          [{ effort: 'max' }, 'max'],
          [{ effort: 'medium' }, 'high'],
          [{ effort: 'xhigh' }, 'high'],
          [false, undefined],
        ] as const) {
          const wire = await deepSeekWire({
            baseUrl,
            reasoning,
            samplingParams: { max_tokens: 64 },
          });
          expect(wire.model).toBe('deepseek-v4.1-flash-1017');
          expect(wire.reasoning).toBeUndefined();
          expect(wire.reasoning_effort).toBe(effort);
          expect(wire.max_tokens).toBe(64);
          expect(wire[field]).toEqual(
            field === 'thinking'
              ? { type: reasoning === false ? 'disabled' : 'enabled' }
              : reasoning !== false,
          );
          expect(
            wire[field === 'thinking' ? 'enable_thinking' : 'thinking'],
          ).toBeUndefined();
        }
      },
    );

    // 【補足】ユーザーが samplingParams / extra_body に静的に書いた reasoning の上書き（ネスト形・フラット形・無効化）が、
    // 組み込みの DeepSeek 契約や旧来の capability 宣言があっても尊重されることを確認する。
    it.each([
      ['https://api.deepseek.com/v1', 'thinking'],
      [TOKEN_PLAN_URL, 'enable_thinking'],
      ['https://model-proxy.alibaba-inc.com/v1', 'enable_thinking'],
    ])(
      'preserves static overrides with built-in and legacy capabilities on %s',
      async (baseUrl, field) => {
        for (const capability of [
          undefined,
          {
            thinking: true,
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'high',
            disableField: field,
          },
        ]) {
          const nested = await deepSeekWire(
            {
              baseUrl,
              reasoning: { effort: 'low' },
              extra_body: { reasoning: { effort: 'max', budget_tokens: 8192 } },
            },
            capability,
          );
          expect(nested.reasoning_effort).toBe('max');
          expect(nested.reasoning).toEqual({ budget_tokens: 8192 });

          const flat = await deepSeekWire(
            {
              baseUrl,
              reasoning: { effort: 'high' },
              samplingParams: { reasoning_effort: 'low' },
              extra_body: { reasoning: { effort: 'max' } },
            },
            capability,
          );
          expect(flat.reasoning_effort).toBe('low');
          expect(flat.reasoning).toBeUndefined();

          for (const extra_body of [
            { reasoning_effort: 'none' },
            field === 'thinking'
              ? { thinking: { type: 'disabled' } }
              : { enable_thinking: false },
          ]) {
            const disabled = await deepSeekWire(
              { baseUrl, extra_body },
              capability,
            );
            expect(disabled.reasoning_effort).toBeUndefined();
            expect(disabled[field]).toEqual(
              field === 'thinking' ? { type: 'disabled' } : false,
            );
          }
        }
      },
    );

    it('preserves a declared static effort for a newly recognized MaaS alias', async () => {
      // The alias was not a known id before prefix recognition, so even on a
      // MaaS host the declaration governs: the built-in normalizer must not
      // flatten or re-tier the static nested effort.
      //
      // 日本語
      // このエイリアスはプレフィックス認識の導入前には既知の ID ではなかったので、MaaS ホスト上でも宣言が優先される。
      // 組み込みの正規化処理が、静的なネストされた effort を平坦化したりティアを付け直したりしてはならない。
      const wire = await deepSeekWire(
        {
          baseUrl:
            'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          samplingParams: { reasoning: { effort: 'medium' } },
        },
        {
          thinking: true,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          disableField: 'reasoning_effort',
        },
        'deepseek-v4.1-flash-custom',
      );
      expect(wire.reasoning).toEqual({ effort: 'medium' });
      expect(wire.reasoning_effort).toBeUndefined();
    });

    it('preserves a declared configured effort for a newly recognized MaaS alias', async () => {
      // A tier outside the declaration is dropped by the declared-capability
      // path (the pre-PR contract); the new built-in must not normalize it
      // into a declared tier and ship that instead.
      //
      // 日本語
      // 宣言外のティアは「宣言された capability」の経路で破棄される（この PR 以前からの契約）。
      // 新しい組み込み処理が、それを宣言済みティアに正規化して代わりに送ってはならない。
      const wire = await deepSeekWire(
        {
          baseUrl:
            'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          reasoning: { effort: 'xhigh' },
        },
        {
          thinking: true,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          disableField: 'reasoning_effort',
        },
        'deepseek-v4.1-flash-custom',
      );
      expect(wire.reasoning).toBeUndefined();
      expect(wire.reasoning_effort).toBeUndefined();
    });

    // 【補足】qwen4 ルートで reasoning: false のとき、モデル宣言（toggle-only か、宣言なしか）に応じて
    // そのモデルが実際に読む無効化ノブ（enable_thinking か reasoning_effort: 'none'）を使うことを確認する。
    it.each([
      [
        'a toggle-only declaration',
        {
          thinking: true,
          toggleOnly: true,
          disableField: 'enable_thinking',
        },
        false,
      ],
      ['no declaration', undefined, true],
    ] as const)(
      'disables a qwen4 route with %s using the knob it reads',
      async (_label, capability, tiered) => {
        const wire = await deepSeekWire(
          { baseUrl: DASHSCOPE_URL, reasoning: false },
          capability,
          'qwen4-plus',
        );
        if (tiered) {
          expect(wire.reasoning_effort).toBe('none');
          expect(wire.enable_thinking).toBeUndefined();
        } else {
          expect(wire.enable_thinking).toBe(false);
          expect(wire.reasoning_effort).toBeUndefined();
        }
      },
    );

    // 【補足】reasoning の判定には設定のモデルではなく、実際に送るリクエストのモデル名を使うことを確認する。
    // DeepSeek でないモデルに DeepSeek 用のノブが漏れないことも見る。
    it('uses the requested wire model for DeepSeek aliases and avoids leaking its knobs', async () => {
      const legacy = await deepSeekWire(
        {
          baseUrl: TOKEN_PLAN_URL,
          reasoning: { effort: 'xhigh' },
        },
        undefined,
        'deepseek-v4-pro',
      );
      expect(legacy.reasoning_effort).toBe('max');
      expect(legacy.enable_thinking).toBe(true);
      const other = await deepSeekWire(
        {
          baseUrl: TOKEN_PLAN_URL,
          reasoning: { effort: 'max' },
        },
        undefined,
        'other-model',
      );
      expect(other.thinking).toBeUndefined();
      expect(other.enable_thinking).toBeUndefined();
      expect(other.reasoning_effort).toBeUndefined();
      expect(other.reasoning).toEqual({ effort: 'xhigh' });
    });

    // 【補足】samplingParams / extra_body で model が上書きされた場合、上書き後の最終モデルで reasoning を推定する。
    it.each(['samplingParams', 'extra_body'] as const)(
      'resolves inferred reasoning after the %s model override',
      async (source) => {
        const otherModel = 'qwen2.5-coder-32b-instruct';
        const other = await deepSeekWire({
          baseUrl: DASHSCOPE_URL,
          [source]: { model: otherModel },
        });
        expect(other.model).toBe(otherModel);
        expect(other.reasoning_effort).toBeUndefined();
        expect(other.enable_thinking).toBeUndefined();
        expect(other.thinking).toBeUndefined();
        expect(other.reasoning).toBeUndefined();

        const deepSeek = await deepSeekWire({
          model: otherModel,
          baseUrl: DASHSCOPE_URL,
          [source]: { model: 'deepseek-v4.1-flash-1017' },
        });
        expect(deepSeek.model).toBe('deepseek-v4.1-flash-1017');
        expect(deepSeek.reasoning_effort).toBe('high');
        expect(deepSeek.enable_thinking).toBe(true);
        expect(deepSeek.reasoning).toBeUndefined();
      },
    );

    it.each([
      ['deepseek-v4.1-flash-1017', 'qwen2.5-coder-32b-instruct', 'high'],
      ['qwen2.5-coder-32b-instruct', 'deepseek-v4.1-flash-1017', undefined],
    ])(
      'uses extra_body model %s after sampling model %s for reasoning',
      async (finalModel, samplingModel, effort) => {
        const wire = await deepSeekWire({
          baseUrl: DASHSCOPE_URL,
          samplingParams: { model: samplingModel },
          extra_body: { model: finalModel },
        });
        expect(wire.model).toBe(finalModel);
        expect(wire.reasoning_effort).toBe(effort);
        expect(wire.enable_thinking).toBe(effort ? true : undefined);
        expect(wire.reasoning).toBeUndefined();
      },
    );

    it.each(['samplingParams', 'extra_body'] as const)(
      'respects the final model profile after a %s override',
      async (source) => {
        const wire = await deepSeekWire({
          baseUrl: DASHSCOPE_URL,
          [source]: { model: 'company-alias' },
          reasoningSnapshot: [
            {
              id: 'company-alias',
              authType: AuthType.USE_OPENAI,
              baseUrl: DASHSCOPE_URL,
              reasoning: {
                profile: 'openai-reasoning',
                efforts: ['low', 'medium', 'high'],
                defaultEffort: 'medium',
              },
            },
          ],
        });
        expect(wire.model).toBe('company-alias');
        expect(wire.reasoning).toEqual({ effort: 'medium' });
        expect(wire.reasoning_effort).toBeUndefined();
        expect(wire.enable_thinking).toBeUndefined();
        expect(wire.thinking).toBeUndefined();
      },
    );

    // 【補足】旧来の宣言に defaultEffort が無い場合、勝手に既定 effort を送らないことを確認する。
    it('keeps an unspecified legacy DeepSeek default off the wire', async () => {
      const wire = await deepSeekWire(
        {},
        {
          thinking: true,
          efforts: ['low', 'max'],
          disableField: 'thinking',
        },
      );
      expect(wire.reasoning_effort).toBeUndefined();
      expect(wire.reasoning).toBeUndefined();
    });

    it.each([
      'https://api.deepseek.com/v1',
      'https://model-proxy.alibaba-inc.com/v1',
    ])(
      'keeps explicit profiles ahead of built-in DeepSeek on %s',
      async (baseUrl) => {
        const wire = await deepSeekWire(
          {
            baseUrl,
            samplingParams: { reasoning: { effort: 'medium' } },
          },
          {
            profile: 'openai-reasoning',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        );
        expect(wire.reasoning).toEqual({ effort: 'medium' });
        expect(wire.reasoning_effort).toBeUndefined();
        expect(wire.thinking).toBeUndefined();
      },
    );

    it('honors legacy capability tier subsets after normalizing a DeepSeek alias', async () => {
      const wire = await deepSeekWire(
        { reasoning: { effort: 'xhigh' } },
        {
          thinking: true,
          efforts: ['low', 'max'],
          defaultEffort: 'max',
          disableField: 'thinking',
        },
      );
      expect(wire.reasoning_effort).toBe('max');
      expect(wire.reasoning).toBeUndefined();
    });

    // 【補足】解決済みモデル設定の capability（high/max、thinking フィールドで無効化）が適用され、宣言外の low は破棄されることを確認する。
    it.each([
      [{ effort: 'max' as const }, 'max', undefined],
      [{ effort: 'low' as const }, undefined, undefined],
      [false as const, undefined, { type: 'disabled' }],
    ])(
      'applies a resolved model reasoning capability for %j',
      async (reasoning, expectedEffort, expectedThinking) => {
        const apiCall = await executeWithCapability(highMax('thinking'), {
          reasoning,
        });
        expectFields(apiCall, {
          reasoning_effort: expectedEffort,
          thinking: expectedThinking,
          reasoning: undefined,
        });
      },
    );

    const std = 'alibabaStandard';
    // 【補足】プロバイダープリセット（moonshot / deepseek / alibabaStandard / token-plan / coding-plan）を
    // buildInstallPlan() で実際にインストールした形のモデル設定を使い、本物のプロバイダーフック経由で
    // 有効・無効・サイドクエリの各モードの reasoning ワイヤー形を検証する。列は
    // [プロバイダー ID, モデル, effort, 無効化フィールド, thinking 必須か]。
    it.each([
      ['moonshot', 'kimi-k3', 'max', undefined, true],
      ['moonshot', 'kimi-k2.7-code', undefined, undefined, true],
      ['moonshot', 'kimi-k2.7-code-highspeed', undefined, undefined, true],
      ['moonshot', 'kimi-k2.6', undefined, 'thinking', false],
      ['deepseek', 'deepseek-v4-pro', 'low', 'thinking', false],
      ['deepseek', 'deepseek-flash', 'low', 'thinking', false],
      [std, 'qwen3.8-max', 'low', 'reasoning_effort', false],
      [std, 'qwen3.8-max-0902', 'medium', 'reasoning_effort', false],
      [std, 'qwen3.8-flash', 'xhigh', 'reasoning_effort', false],
      [std, 'qwen3.7-plus', undefined, 'enable_thinking', false],
      [std, 'deepseek-v4-pro', 'high', 'enable_thinking', false],
      [std, 'deepseek-v4-pro', 'max', 'enable_thinking', false],
      [std, 'qwen3.8-max', 'max', 'reasoning_effort', false],
      [std, 'qwen3.8-flash', 'max', 'reasoning_effort', false],
      [std, 'deepseek-v4.1-flash', 'low', 'enable_thinking', false],
      [std, 'glm-5.2', undefined, 'enable_thinking', false],
      [std, 'glm-5.1', undefined, 'enable_thinking', false],
      [std, 'glm-5.3', undefined, undefined, true],
      [std, 'deepseek-v4-pro-0813', 'low', 'enable_thinking', false],
      [std, 'deepseek-v4-flash-0731', 'low', 'enable_thinking', false],
      [std, 'kimi-k3', 'low', undefined, true],
      [std, 'kimi-k2.7-code', undefined, undefined, true],
      [std, 'kimi-k2.6', undefined, 'enable_thinking', false],
      ['token-plan', 'qwen3.8-max', 'low', 'reasoning_effort', false],
      ['token-plan', 'qwen3.8-max', 'max', 'reasoning_effort', false],
      ['token-plan', 'qwen3.8-flash', 'low', 'reasoning_effort', false],
      ['token-plan', 'qwen3.8-flash', 'max', 'reasoning_effort', false],
      ['token-plan', 'deepseek-v4-pro-0813', 'low', 'enable_thinking', false],
      ['token-plan', 'deepseek-v4.1-flash', 'low', 'enable_thinking', false],
      ['token-plan', 'glm-5.2', undefined, 'enable_thinking', false],
      ['token-plan', 'glm-5.3', undefined, undefined, true],
      ['token-plan', 'MiniMax-M2.5', undefined, undefined, true],
      ['coding-plan', 'qwen3.5-plus', undefined, 'enable_thinking', false],
      ['coding-plan', 'kimi-k2.5', undefined, 'enable_thinking', false],
    ] as const)(
      'sends installed %s / %s reasoning through the real provider hook',
      async (providerId, model, effort, disableField, mandatory) => {
        const preset = findProviderById(providerId)!;
        const baseUrl = resolveBaseUrl(preset);
        const installed = buildInstallPlan(preset, {
          baseUrl,
          apiKey: 'test-key',
          modelIds: [model],
        }).modelProviders![0].models[0];
        expect(installed.capabilities?.reasoning).toBeDefined();

        for (const [mode, partial] of (
          ['enabled', 'disabled', 'side-query'] as const
        ).flatMap((mode) => [
          [mode, false] as const,
          ...(effort ? [[mode, true] as const] : []),
        ])) {
          mockContentGeneratorConfig = {
            ...mockContentGeneratorConfig,
            ...installed.generationConfig,
            authType: AuthType.USE_OPENAI,
            model,
            baseUrl,
            enableCacheControl: false,
            reasoning:
              mode === 'disabled' ? false : effort ? { effort } : undefined,
          };
          mockCliConfig = {
            ...mockCliConfig,
            getResolvedModelConfig: vi.fn().mockReturnValue(
              partial
                ? {
                    ...installed,
                    capabilities: { reasoning: { defaultEffort: effort } },
                  }
                : installed,
            ),
            getContentGeneratorConfig: () => mockContentGeneratorConfig,
            getCliVersion: () => 'test',
          } as unknown as Config;
          pipelineOnProvider(
            providerId === 'moonshot'
              ? DefaultOpenAICompatibleProvider
              : providerId === 'deepseek'
                ? DeepSeekOpenAICompatibleProvider
                : DashScopeOpenAICompatibleProvider,
          );
          await executeOk(
            userRequest(
              model,
              mode === 'side-query'
                ? { thinkingConfig: { includeThoughts: false } }
                : undefined,
            ),
            'preset-test',
          );
          const wire = sentBody(-1);
          expect(wire.reasoning).toBeUndefined();
          if (partial && mandatory && mode === 'side-query')
            expect(wire.reasoning_effort).toBeUndefined();
          if (mode === 'enabled') {
            expect(wire.reasoning_effort).toBe(effort);
            if (providerId === std && model === 'deepseek-v4-pro') {
              expect(wire.enable_thinking).toBeUndefined();
              expect(wire.thinking).toBeUndefined();
            }
          } else if (!mandatory) {
            expectFields(wire, {
              reasoning_effort:
                disableField === 'reasoning_effort' ? 'none' : undefined,
              enable_thinking:
                disableField === 'enable_thinking' ? false : undefined,
              thinking:
                disableField === 'thinking' ? { type: 'disabled' } : undefined,
            });
          } else {
            expect(wire.reasoning_effort).not.toBe('none');
            expect(wire.enable_thinking).not.toBe(false);
            expect(wire.thinking?.type).not.toBe('disabled');
          }
          if (
            providerId === 'moonshot' ||
            disableField === 'reasoning_effort'
          ) {
            expect(wire.enable_thinking).toBeUndefined();
          }
        }
      },
    );

    // 【補足】未知のエイリアスでも、capability の profile（ワイヤー形式の種類）を宣言すれば、
    // その profile に応じた既定の有効化の形と無効化の形が送られることを確認する。
    it.each([
      [
        'openai-effort',
        { reasoning_effort: 'medium' },
        { reasoning_effort: 'none' },
      ],
      [
        'openai-reasoning',
        { reasoning: { effort: 'medium' } },
        { reasoning: { enabled: false } },
      ],
      [
        'deepseek-openai',
        { thinking: { type: 'enabled' }, reasoning_effort: 'medium' },
        { thinking: { type: 'disabled' } },
      ],
      [
        'dashscope-effort',
        { reasoning_effort: 'medium' },
        { reasoning_effort: 'none' },
      ],
      [
        'dashscope-thinking',
        { enable_thinking: true },
        { enable_thinking: false },
      ],
      [
        'qwen-chat-template',
        { chat_template_kwargs: { enable_thinking: true } },
        { chat_template_kwargs: { enable_thinking: false } },
      ],
    ])(
      'uses declared %s defaults and disable wire for an unknown alias',
      async (profile, enabled, disabled) => {
        routeThrough(DefaultOpenAICompatibleProvider);
        const capability = {
          profile,
          ...(profile === 'dashscope-thinking' ||
          profile === 'qwen-chat-template'
            ? {}
            : { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }),
        };
        for (const [reasoning, expected] of [
          [undefined, enabled],
          [false, disabled],
        ] as const) {
          const wire = await executeWithCapability(
            capability,
            { reasoning },
            'company-alias',
          );
          const actual = Object.fromEntries(
            Object.entries(wire).filter(([key]) =>
              [
                'reasoning',
                'reasoning_effort',
                'thinking',
                'enable_thinking',
                'chat_template_kwargs',
              ].includes(key),
            ),
          );
          expect(actual).toEqual(expected);
        }
      },
    );

    // 【補足】thinking 無効のリクエストで、chat_template_kwargs の他のキーは残しつつ、矛盾する
    // thinking_budget や enable_thinking は取り除くことを確認する。
    it('preserves template siblings and clears incompatible budget on declared off requests', async () => {
      routeThrough(DefaultOpenAICompatibleProvider);
      const template = await executeWithCapability(
        { profile: 'qwen-chat-template' },
        {
          reasoning: false,
          extra_body: {
            enable_thinking: true,
            chat_template_kwargs: { foo: 1 },
          },
        },
        'company-alias',
      );
      expectFields(template, {
        chat_template_kwargs: { foo: 1, enable_thinking: false },
        enable_thinking: undefined,
      });
      const effort = await executeWithCapability(
        { defaultEffort: 'medium' },
        {
          baseUrl: DASHSCOPE_URL,
          reasoning: false,
          extra_body: { thinking_budget: 4096, enable_thinking: true },
        },
        'qwen3.8-max',
      );
      expectFields(effort, {
        reasoning_effort: 'none',
        thinking_budget: undefined,
        enable_thinking: undefined,
      });
    });

    // 【補足】QWEN_SUBSCRIPTION 認証では effort を thinking_budget（思考トークン予算）の段階表に変換して送る。
    // qwen4 と qwen3.8 で異なる表が使われることを次のテストと合わせて確認する。
    it('maps qwen4 subscription effort to the qwen4 thinking_budget ladder', async () => {
      const wire = await executeWithCapability(
        {
          thinking: true,
          efforts: ['low', 'high', 'xhigh'],
          defaultEffort: 'high',
          disableField: 'reasoning_effort',
        },
        {
          authType: AuthType.QWEN_SUBSCRIPTION,
          reasoning: { effort: 'xhigh' },
        },
        'qwen4-max',
      );
      expectFields(wire, {
        enable_thinking: true,
        thinking_budget: 262144,
        reasoning_effort: undefined,
      });
    });

    it('keeps the qwen3.8 subscription budget table for qwen3.8-max', async () => {
      const wire = await executeWithCapability(
        {
          thinking: true,
          efforts: ['low', 'medium', 'xhigh'],
          defaultEffort: 'xhigh',
          disableField: 'reasoning_effort',
        },
        {
          authType: AuthType.QWEN_SUBSCRIPTION,
          reasoning: { effort: 'xhigh' },
        },
        'qwen3.8-max',
      );
      expectFields(wire, {
        enable_thinking: true,
        thinking_budget: 32768,
      });
    });

    it('clamps qwen4 subscription non-thinking output to the 131072 range', async () => {
      // The subscription gateway is not DashScope-detected, yet its disable
      // shape (enable_thinking:false) ships through the same pipeline path.
      // The real provider sizes the thinking-mode auto budget (262144); the
      // clamp must still bound it to the non-thinking cap or the gateway
      // rejects the max_tokens range (400).
      //
      // 日本語
      // サブスクリプション用ゲートウェイは DashScope として検出されないが、その無効化の形
      // （enable_thinking:false）も同じパイプラインの経路で送られる。本物のプロバイダーは thinking モード用の
      // 自動予算（262144）を設定するので、クランプでそれを非 thinking の上限に抑えないと、
      // ゲートウェイが max_tokens の範囲外として拒否する（400）。
      const apiCall = await executeWith(
        {
          baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
          model: 'qwen4-max',
          authType: AuthType.QWEN_SUBSCRIPTION,
          samplingParams: undefined,
          reasoning: false,
        },
        userRequest('qwen4-max'),
        'prompt-id',
        DefaultOpenAICompatibleProvider,
      );
      expectFields(apiCall, {
        enable_thinking: false,
        max_tokens: 131072,
      });
    });

    it('clamps legacy tiers onto the declared qwen4 ladder instead of dropping them', async () => {
      // The presets declare efforts:['low','high','xhigh'] without a profile.
      // A persisted `max`/`medium` must ship as xhigh/high per the documented
      // contract, not vanish into the server default (high).
      //
      // 日本語
      // プリセットは profile なしで efforts:['low','high','xhigh'] を宣言している。永続化された `max`/`medium` は
      // ドキュメント化された契約どおり xhigh/high として送られなければならず、サーバーの既定（high）に消えてはならない。
      const capability = {
        thinking: true,
        efforts: ['low', 'high', 'xhigh'],
        defaultEffort: 'high',
        disableField: 'reasoning_effort',
      };
      const maxWire = await executeWithCapability(
        capability,
        { reasoning: { effort: 'max' } },
        'qwen4-max',
      );
      expectFields(maxWire, { reasoning_effort: 'xhigh' });
      const mediumWire = await executeWithCapability(
        capability,
        { reasoning: { effort: 'medium' } },
        'qwen4-max',
      );
      expectFields(mediumWire, { reasoning_effort: 'high' });
    });

    it('keeps the drop-to-server-default semantics for non-qwen4 declarations', async () => {
      // Profile-less legacy declarations are not re-tiered; an unsupported
      // tier stays dropped outside the qwen4 generation.
      //
      // 日本語
      // profile のない旧来の宣言ではティアの付け直しはしない。qwen4 世代以外では、非対応のティアは破棄されたままになる。
      const wire = await executeWithCapability(
        {
          thinking: true,
          efforts: ['low', 'high', 'xhigh'],
          defaultEffort: 'high',
          disableField: 'reasoning_effort',
        },
        { reasoning: { effort: 'max' } },
        'capability-probe',
      );
      expectFields(wire, { reasoning_effort: undefined });
    });

    // 【補足】ここから先（〜3250 行付近）は、DeepSeek・Kimi・OpenRouter などのモデル/ホストごとに、
    // profile 宣言・明示的な上書き（null や空文字を含む）・設定既定値の優先順位を細かく検証する表形式テストが続く。
    it.each(
      [
        'deepseek-v4-pro',
        'deepseek-reasoner',
        'deepseek-v4-flash-vision-exp',
      ].flatMap((model) =>
        ['samplingParams', 'extra_body'].map((source) => [model, source]),
      ),
    )(
      'keeps native DeepSeek %s %s reasoning projection with a profile',
      async (model, source) => {
        routeThrough(DeepSeekOpenAICompatibleProvider);
        const wire = await executeWithCapability(
          {
            profile: 'deepseek-openai',
            efforts: ['high', 'max'],
            defaultEffort: 'high',
          },
          {
            baseUrl: 'https://api.deepseek.com/v1',
            [source]: { reasoning: { effort: 'max', budget_tokens: 8192 } },
          },
          model,
        );
        expectFields(wire, {
          reasoning_effort: 'max',
          reasoning: { budget_tokens: 8192 },
        });
      },
    );

    it('preserves another explicit profile for an unlisted official model', async () => {
      routeThrough(DeepSeekOpenAICompatibleProvider);
      const wire = await executeWithCapability(
        {
          profile: 'openai-reasoning',
          efforts: ['high', 'max'],
          defaultEffort: 'high',
        },
        {
          baseUrl: 'https://api.deepseek.com/v1',
          samplingParams: { reasoning: { effort: 'max' } },
        },
        'deepseek-reasoner',
      );
      expectFields(wire, {
        reasoning: { effort: 'max' },
        reasoning_effort: undefined,
      });
    });

    it.each([
      ['https://api.deepseek.com/v1', 'openai-effort', 'reasoning_content', ''],
      [
        'https://api.cerebras.ai/v1',
        'deepseek-openai',
        'reasoning_content',
        undefined,
      ],
      [
        'https://api.mistral.ai/v1',
        'deepseek-openai',
        'reasoning_content',
        undefined,
      ],
      [
        'https://api.fireworks.ai/inference/v1',
        'qwen-chat-template',
        'reasoning',
        undefined,
      ],
      [
        'https://api.xiaomimimo.com/v1',
        'openai-effort',
        'reasoning_content',
        '',
      ],
    ] as const)(
      'preserves native history constraints on %s with %s',
      (baseUrl, profile, field, expected) => {
        const config = {
          ...mockContentGeneratorConfig,
          authType: AuthType.USE_OPENAI,
          model: 'alias',
          baseUrl,
        };
        const cli = {
          ...mockCliConfig,
          getResolvedModelConfig: vi.fn().mockReturnValue({
            capabilities: {
              reasoning: {
                profile,
                ...(profile === 'qwen-chat-template'
                  ? {}
                  : {
                      efforts: ['low', 'medium', 'high'],
                      defaultEffort: 'medium',
                    }),
              },
            },
          }),
        };
        const provider = determineProvider(config, cli as unknown as Config);
        const result = provider.buildRequest(
          {
            model: 'alias',
            messages: [
              {
                role: 'assistant',
                content: 'answer',
                ...(expected === undefined
                  ? { reasoning_content: 'trace' }
                  : {}),
              },
            ],
          } as OpenAI.Chat.ChatCompletionCreateParams,
          'test',
        );
        if (expected === undefined)
          expect(result.messages[0]).not.toHaveProperty(field);
        else expect(result.messages[0]).toHaveProperty(field, expected);
      },
    );

    it('keeps explicit sampling reasoning above a configured default', async () => {
      const capability = {
        profile: 'openai-effort',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      };
      const wire = await executeWithCapability(
        capability,
        { samplingParams: { reasoning: { effort: 'minimal' } } },
        'company-alias',
      );
      expect(wire['reasoning']).toEqual({ effort: 'minimal' });
      const budget = await executeWithCapability(
        capability,
        {
          samplingParams: undefined,
          reasoning: { effort: 'high', budget_tokens: 8192 },
        },
        'company-alias',
      );
      expect(budget).toMatchObject({
        reasoning_effort: 'high',
        reasoning: { budget_tokens: 8192 },
      });
    });

    it('uses nested reasoning for inferred Kimi K3 on OpenRouter', async () => {
      const wire = await executeWithCapability(
        undefined,
        { baseUrl: OPENROUTER_URL },
        'kimi-k3',
      );
      expectFields(wire, {
        reasoning: { effort: 'max' },
        reasoning_effort: undefined,
      });
    });

    it.each(['samplingParams', 'extra_body'] as const)(
      'does not mix an explicit OpenRouter %s effort with a nested default',
      async (source) => {
        routeThrough(DefaultOpenAICompatibleProvider);
        const wire = await executeWithCapability(
          undefined,
          {
            baseUrl: OPENROUTER_URL,
            [source]: { reasoning_effort: 'low' },
          },
          'kimi-k3',
        );
        expectFields(wire, {
          reasoning: undefined,
          reasoning_effort: 'low',
        });
      },
    );

    it('does not mix extra_body effort with a default when samplingParams is unset', async () => {
      routeThrough(DefaultOpenAICompatibleProvider);
      const wire = await executeWithCapability(
        undefined,
        {
          baseUrl: OPENROUTER_URL,
          samplingParams: undefined,
          extra_body: { reasoning_effort: 'low' },
        },
        'kimi-k3',
      );
      expectFields(wire, {
        reasoning: undefined,
        reasoning_effort: 'low',
      });
    });

    it('keeps flat precedence over an explicit OpenRouter nested effort', async () => {
      routeThrough(DefaultOpenAICompatibleProvider);
      const wire = await executeWithCapability(
        undefined,
        {
          baseUrl: OPENROUTER_URL,
          reasoning: { effort: 'high' },
          samplingParams: undefined,
          extra_body: { reasoning_effort: 'low' },
        },
        'openai/gpt-5.4',
      );
      expectFields(wire, {
        reasoning: undefined,
        reasoning_effort: 'low',
      });
    });

    it.each(
      (['samplingParams', 'extra_body'] as const).flatMap((source) =>
        [undefined, true].map(
          (thinkingMandatory) => [source, thinkingMandatory] as const,
        ),
      ),
    )(
      'keeps inferred DeepSeek thinking beside an OpenRouter %s effort when mandatory=%s',
      async (source, thinkingMandatory) => {
        routeThrough(DefaultOpenAICompatibleProvider);
        const wire = await executeWithCapability(
          undefined,
          {
            baseUrl: OPENROUTER_URL,
            thinkingMandatory,
            ...(source === 'extra_body'
              ? { samplingParams: { reasoning_effort: 'high' } }
              : {}),
            [source]: { reasoning_effort: 'low' },
          },
          'deepseek-v4.1-flash',
        );
        const disableField = getBuiltinDeepSeekReasoning(
          mockContentGeneratorConfig,
        )?.disableField;
        expect(disableField).toBe('enable_thinking');
        expect(wire[disableField!]).toBe(true);
        expectFields(wire, {
          reasoning: undefined,
          reasoning_effort: 'low',
        });
      },
    );

    it.each(
      (['samplingParams', 'extra_body'] as const).flatMap((source) =>
        [null, ''].map((placeholder) => [source, placeholder] as const),
      ),
    )(
      'treats an OpenRouter %s flat %j placeholder as unset for inferred K3',
      async (source, placeholder) => {
        routeThrough(DefaultOpenAICompatibleProvider);
        const wire = await executeWithCapability(
          undefined,
          {
            baseUrl: OPENROUTER_URL,
            ...(source === 'extra_body' ? { samplingParams: undefined } : {}),
            [source]: { reasoning_effort: placeholder },
          },
          'kimi-k3',
        );
        expectFields(wire, {
          reasoning: { effort: 'max' },
          reasoning_effort: undefined,
        });
      },
    );

    it.each(['samplingParams', 'extra_body'] as const)(
      'does not mix a partial declaration with explicit OpenRouter %s effort',
      async (source) => {
        routeThrough(DefaultOpenAICompatibleProvider);
        const wire = await executeWithCapability(
          { defaultEffort: 'high' },
          {
            baseUrl: OPENROUTER_URL,
            ...(source === 'extra_body' ? { samplingParams: undefined } : {}),
            [source]: { reasoning_effort: 'low' },
          },
          'kimi-k3',
        );
        expectFields(wire, {
          reasoning: undefined,
          reasoning_effort: 'low',
        });
      },
    );

    it.each([null, ''] as const)(
      'uses the inferred K3 default when extra_body %j replaces sampling effort',
      async (placeholder) => {
        routeThrough(DefaultOpenAICompatibleProvider);
        const wire = await executeWithCapability(
          undefined,
          {
            baseUrl: OPENROUTER_URL,
            samplingParams: { reasoning_effort: 'low' },
            extra_body: { reasoning_effort: placeholder },
          },
          'kimi-k3',
        );
        expectFields(wire, {
          reasoning: { effort: 'max' },
          reasoning_effort: undefined,
        });
      },
    );

    it.each([null, ''] as const)(
      'keeps final extra_body effort when a sampling %j placeholder is shadowed',
      async (placeholder) => {
        routeThrough(DefaultOpenAICompatibleProvider);
        const wire = await executeWithCapability(
          undefined,
          {
            baseUrl: OPENROUTER_URL,
            samplingParams: { reasoning_effort: placeholder },
            extra_body: { reasoning_effort: 'low' },
          },
          'kimi-k3',
        );
        expectFields(wire, {
          reasoning: undefined,
          reasoning_effort: 'low',
        });
      },
    );

    it.each([null, ''] as const)(
      'cleans a declared OpenRouter profile placeholder %j',
      async (placeholder) => {
        routeThrough(DefaultOpenAICompatibleProvider);
        const wire = await executeWithCapability(
          {
            profile: 'openai-reasoning',
            efforts: ['low', 'high'],
            defaultEffort: 'high',
          },
          {
            baseUrl: OPENROUTER_URL,
            samplingParams: { reasoning_effort: placeholder },
            extra_body: undefined,
          },
          'kimi-k3',
        );
        expectFields(wire, {
          reasoning: { effort: 'high' },
          reasoning_effort: undefined,
        });
      },
    );

    it.each([
      [
        'deepseek-openai',
        {
          thinking: { type: 'enabled' },
          reasoning_effort: 'low',
          reasoning: undefined,
        },
      ],
      [
        'openai-reasoning',
        {
          reasoning: { effort: 'high' },
          reasoning_effort: 'low',
          thinking: undefined,
        },
      ],
    ] as const)(
      'preserves a declared OpenRouter %s default beside an explicit flat tier',
      async (profile, expected) => {
        routeThrough(DefaultOpenAICompatibleProvider);
        const wire = await executeWithCapability(
          {
            profile,
            efforts: ['low', 'high'],
            defaultEffort: 'high',
          },
          {
            baseUrl: OPENROUTER_URL,
            samplingParams: undefined,
            extra_body: { reasoning_effort: 'low' },
          },
          'company-alias',
        );
        expectFields(wire, expected);
      },
    );

    it('honors reasoning off for a derived-profile custom Kimi K3', async () => {
      routeThrough(DefaultOpenAICompatibleProvider);
      const wire = await executeWithCapability(
        {
          efforts: ['low', 'high', 'max'],
          defaultEffort: 'low',
        },
        { reasoning: false },
        'kimi-k3.1-pro',
      );
      expectFields(wire, {
        reasoning_effort: 'none',
        reasoning: undefined,
      });
    });

    it.each([
      ['qwen3.8-max', DASHSCOPE_URL],
      ['openai/gpt-5.4', OPENROUTER_URL],
    ])(
      'resolves %s default before shaping its request',
      async (model, baseUrl) => {
        const openRouter = model.startsWith('openai/');
        const wire = await executeWithCapability(
          { defaultEffort: 'medium' },
          {
            baseUrl,
            extra_body: openRouter ? undefined : { reasoning_effort: null },
          },
          model,
        );
        if (openRouter) expect(wire['reasoning']).toEqual({ effort: 'medium' });
        else {
          expectFields(wire, {
            reasoning_effort: 'medium',
            reasoning: undefined,
          });
        }
      },
    );

    it.each([
      ['enable_thinking', false, undefined, undefined],
      ['reasoning_effort', undefined, 'none', undefined],
    ] as const)(
      'emits the declared %s disable field when reasoning is off',
      async (disableField, enableThinking, reasoningEffort, thinking) => {
        const apiCall = await executeWithCapability(highMax(disableField), {
          reasoning: false,
        });
        expectFields(apiCall, {
          enable_thinking: enableThinking,
          reasoning_effort: reasoningEffort,
          thinking,
        });
      },
    );

    it.each([
      ['enable_thinking', { enable_thinking: false }],
      ['thinking', { thinking: { type: 'disabled' } }],
    ] as const)(
      'preserves the configured GPT %s disable ownership',
      async (disableField, expected) => {
        const apiCall = await executeWithCapability(
          { thinking: true, efforts: ['medium'], disableField },
          { reasoning: false },
          'gpt-5.5',
        );
        expect(apiCall).toMatchObject(expected);
        expect(apiCall['reasoning_effort']).toBeUndefined();
      },
    );

    it('omits empty generated reasoning when model settings turn thinking on', async () => {
      const reasoning = resolveModelPreferenceReasoning(
        undefined,
        { enabled: true },
        undefined,
        true,
      );
      const apiCall = await executeWithCapability(
        { thinking: true, toggleOnly: true, disableField: 'enable_thinking' },
        { reasoning, samplingParams: undefined },
      );
      expect(apiCall).not.toHaveProperty('reasoning');
    });

    it('keeps an explicit thinking preference on for a default-off profile', async () => {
      const reasoning = resolveModelPreferenceReasoning(
        false,
        { enabled: true },
        undefined,
        true,
      );
      const apiCall = await executeWithCapability(
        { profile: 'qwen-chat-template' },
        { reasoning, samplingParams: undefined },
        'gpt-5.1',
      );
      expect(apiCall['chat_template_kwargs']).toEqual({
        enable_thinking: true,
      });
      expect(apiCall).not.toHaveProperty('reasoning');
    });

    it('emits no disable shape for a capability that forbids disabling', async () => {
      const apiCall = await executeWithCapability(
        { ...highMax('thinking'), canDisable: false },
        { reasoning: false },
      );
      expectFields(apiCall, {
        thinking: undefined,
        reasoning_effort: undefined,
        enable_thinking: undefined,
      });
    });

    it('ignores a capability that omits the disable field', async () => {
      // `disableField` is the one capability member with no fallback, so an
      // entry without it is refused wholesale: the configured tier reaches the
      // provider hook as it would with no capability at all.
      //
      // 日本語
      // `disableField` はフォールバックを持たない唯一の capability メンバーなので、それを欠くエントリは丸ごと拒否される。
      // 設定済みティアは、capability がまったく無い場合と同じようにプロバイダーフックへ届く。
      const apiCall = await executeWithCapability(
        { thinking: true, efforts: ['high', 'max'] },
        { reasoning: { effort: 'low' }, samplingParams: undefined },
        'qwen3.9-plus',
      );
      expectFields(apiCall, {
        reasoning: { effort: 'low' },
        reasoning_effort: undefined,
      });
    });

    it('does not let an unparsable canDisable suppress the disable shape', async () => {
      const apiCall = await executeWithCapability(
        { thinking: true, toggleOnly: true, canDisable: false },
        { reasoning: false, samplingParams: undefined },
        'qwen3.9-plus',
      );
      expect(apiCall['chat_template_kwargs']).toEqual({
        enable_thinking: false,
      });
    });

    it('leaves nested reasoning for provider-owned wire paths', async () => {
      // `samplingParams` is the user's own wire shape and ships verbatim (the
      // contract `clampConfiguredReasoningEffort` keeps), so a tier the
      // capability does not list must still reach the provider hook that
      // translates it instead of being deleted here.
      //
      // 日本語
      // `samplingParams` はユーザー自身のワイヤー形式であり、そのまま送られる（`clampConfiguredReasoningEffort` が
      // 守る契約）。そのため capability に載っていないティアでも、ここで削除せず、それを変換する
      // プロバイダーフックまで届かなければならない。
      const capability = highMax('thinking');
      const apiCall = await executeWithCapability(capability, {
        samplingParams: {
          reasoning: { effort: 'xhigh' },
        } as ContentGeneratorConfig['samplingParams'],
      });
      expectFields(apiCall, {
        reasoning: { effort: 'xhigh' },
        reasoning_effort: undefined,
      });

      const openRouterCall = await executeWithCapability(capability, {
        baseUrl: OPENROUTER_URL,
        reasoning: { effort: 'high' },
        samplingParams: undefined,
      });
      expectFields(openRouterCall, {
        reasoning: { effort: 'high' },
        reasoning_effort: undefined,
      });
    });

    const DEEPSEEK_URL = 'https://api.deepseek.com/v1';
    const OPENAI_URL = 'https://api.openai.com/v1';
    const SELF_HOSTED_URL = 'https://llm.example.com/v1';
    const qwen27b = 'qwen/qwen3.8-27b';
    // [title, config overrides, request, expected wire fields (undefined:
    // absent), prompt id, fields the provider hook adds (simulating
    // extra_body injection)]
    //
    // 日本語
    // [タイトル, 設定の上書き, リクエスト, 期待するワイヤーフィールド（undefined は「存在しない」）,
    // プロンプト ID, プロバイダーフックが追加するフィールド（extra_body の注入を模擬）]
    // 【補足】サイドクエリ（thinking 無効）で、各ホスト・モデルファミリーに合った無効化の形だけが送られ、
    // 他のルートには漏れないことを確認する表。
    it.each<
      [
        string,
        Partial<ContentGeneratorConfig>,
        GenerateContentParameters,
        Record<string, unknown>,
        string?,
        Record<string, unknown>?,
      ]
    >([
      // The provider injects enable_thinking: true via extra_body (e.g. the
      // setup wizard's `enableThinking: true`, see provider-config.ts) but the
      // request disables thinking. The gate needs the DashScope hostname AND
      // a qwen model, so the field never leaks to other routings (off-DashScope,
      // or GLM/DeepSeek on the same hostname).
      //
      // 日本語
      // プロバイダーは extra_body 経由で enable_thinking: true を注入する（例: セットアップウィザードの
      // `enableThinking: true`。provider-config.ts 参照）が、リクエストは thinking を無効にしている。
      // このゲートは DashScope のホスト名かつ qwen モデルであることを要件とするので、このフィールドが他のルート
      // （DashScope 以外、あるいは同じホスト上の GLM/DeepSeek）に漏れることはない。
      [
        'should override enable_thinking when thinkingConfig disables it',
        { baseUrl: DASHSCOPE_URL, model: 'qwen3.5-flash' },
        sideQuery('qwen3.5-flash'),
        { enable_thinking: false },
        undefined,
        { enable_thinking: true },
      ],
      [
        'should strip reasoning key from extra_body when thinking is disabled',
        {},
        sideQuery(),
        { reasoning: undefined },
        undefined,
        { reasoning: { effort: 'high' } },
      ],
      // A normal request (no thinkingConfig) keeps the injected enable_thinking.
      // 通常のリクエスト（thinkingConfig なし）では、注入された enable_thinking を残す。
      [
        'should preserve enable_thinking when thinking is not explicitly disabled',
        {},
        userRequest(),
        { enable_thinking: true },
        'main',
        { enable_thinking: true },
      ],
      // DeepSeek V4+ defaults thinking.type to 'enabled': dropping only the
      // effort knob keeps thinking on, leaking latency/cost into side queries.
      //
      // 日本語
      // DeepSeek V4 以降は thinking.type の既定が 'enabled' なので、effort のノブを外すだけでは thinking が有効のままになり、
      // サイドクエリに余計な遅延とコストが生じる。
      [
        'emits thinking:disabled on DeepSeek hostname when includeThoughts is false',
        { baseUrl: DEEPSEEK_URL, model: 'deepseek-v4-pro' },
        sideQuery(),
        { thinking: { type: 'disabled' }, reasoning_effort: undefined },
      ],
      // The config-level opt-out must disable DeepSeek thinking too.
      // 設定レベルのオプトアウトでも DeepSeek の thinking を無効にしなければならない。
      [
        'emits thinking:disabled on DeepSeek hostname when reasoning is configured to false',
        { baseUrl: DEEPSEEK_URL, model: 'deepseek-v4-pro', reasoning: false },
        userRequest(),
        { thinking: { type: 'disabled' }, reasoning_effort: undefined },
        'main',
      ],
      // DeepSeek-specific shape: strict OpenAI-compat backends could 400 on
      // the unknown key.
      //
      // 日本語
      // DeepSeek 固有の形。厳密な OpenAI 互換バックエンドは未知のキーで 400 を返しうる。
      [
        'does NOT emit thinking:disabled on a non-DeepSeek hostname',
        { baseUrl: OPENAI_URL, model: 'gpt-5' },
        sideQuery(),
        { thinking: undefined },
      ],
      // As with reasoning_effort (round 7): model-name detection covers
      // self-hosted DeepSeek for content flattening, but sglang/vllm may not
      // accept the V4 thinking param, so this gate is hostname-only.
      //
      // 日本語
      // reasoning_effort の場合（レビュー第 7 ラウンド）と同様、モデル名による検出はコンテンツ平坦化のために
      // セルフホストの DeepSeek もカバーするが、sglang/vllm は V4 の thinking パラメータを受け付けない可能性があるため、
      // このゲートはホスト名だけで判定する。
      [
        'does NOT emit thinking:disabled on self-hosted DeepSeek (model-name fallback only)',
        {
          baseUrl: 'https://my-sglang.example.com:8000/v1',
          model: 'deepseek-v4-pro',
        },
        sideQuery(),
        { thinking: undefined },
      ],
      // #9757: OpenRouter's native thinking switch is the provider-level
      // `reasoning` parameter. The disable path emitted only shapes OpenRouter
      // ignores (chat_template_kwargs) and stripped `reasoning`, so the
      // AUTO-mode classifier's stage-1 side query (256-token budget, forced
      // respond_in_schema, includeThoughts: false) spent its budget
      // reasoning, never called the tool, and fail-closed with "Classifier
      // stage 1 unavailable".
      //
      // 日本語
      // #9757: OpenRouter のネイティブな thinking スイッチはプロバイダーレベルの `reasoning` パラメータである。
      // 以前の無効化処理は OpenRouter が無視する形（chat_template_kwargs）しか送らず、`reasoning` を取り除いていたため、
      // AUTO モードの分類器のステージ 1 サイドクエリ（256 トークン予算、respond_in_schema 強制、includeThoughts: false）が
      // 予算を推論に使い切ってツールを呼べず、"Classifier stage 1 unavailable" で安全側に失敗（fail-closed）していた。
      [
        'emits reasoning.enabled=false on OpenRouter hostname when includeThoughts is false',
        { baseUrl: OPENROUTER_URL, model: qwen27b },
        sideQuery(qwen27b),
        { reasoning: { enabled: false } },
        'side-query:permission-classifier',
      ],
      [
        'does NOT emit reasoning.enabled=false on OpenRouter when thinking is enabled',
        { baseUrl: OPENROUTER_URL, model: qwen27b },
        userRequest(qwen27b),
        { reasoning: undefined },
        'main',
      ],
      // The config-level opt-out lands the native shape too, as on DeepSeek.
      // 設定レベルのオプトアウトでも、DeepSeek と同様にネイティブな形が送られる。
      [
        'emits reasoning.enabled=false on OpenRouter hostname when reasoning is configured to false',
        { baseUrl: OPENROUTER_URL, model: qwen27b, reasoning: false },
        userRequest(qwen27b),
        { reasoning: { enabled: false } },
        'main',
      ],
      // `reasoning` is a gateway parameter routed to any model supporting it,
      // not a qwen wire field: a family gate would leave other thinking
      // models on OpenRouter broken the same way.
      //
      // 日本語
      // `reasoning` は qwen 用のワイヤーフィールドではなく、対応するあらゆるモデルにルーティングされるゲートウェイの
      // パラメータである。モデルファミリーで制限すると、OpenRouter 上の他の thinking モデルが同じ形で壊れたままになる。
      [
        'emits reasoning.enabled=false on OpenRouter for non-qwen models too',
        { baseUrl: OPENROUTER_URL, model: 'deepseek/deepseek-r1' },
        sideQuery('deepseek/deepseek-r1'),
        { reasoning: { enabled: false } },
        'side-query:permission-classifier',
      ],
      // thinkingMandatory models 400 on a disable shape; the exemption must
      // hold on OpenRouter too.
      //
      // 日本語
      // thinkingMandatory のモデルは無効化の形を受け取ると 400 になる。この例外扱いは OpenRouter でも維持されなければならない。
      [
        'does NOT emit reasoning.enabled=false for thinking-mandatory models on OpenRouter',
        { baseUrl: OPENROUTER_URL, model: qwen27b, thinkingMandatory: true },
        sideQuery(qwen27b),
        { reasoning: undefined },
      ],
      // OpenRouter-specific: vLLM/SGLang/strict-compat gateways must not get
      // the extra `reasoning` field.
      //
      // 日本語
      // OpenRouter 固有: vLLM/SGLang/厳密な互換ゲートウェイには余分な `reasoning` フィールドを送ってはならない。
      [
        'does NOT emit reasoning on a non-OpenRouter OpenAI-compatible endpoint',
        {
          baseUrl: 'https://my-vllm.example.com:8000/v1',
          model: 'qwen/qwen3-32b',
        },
        sideQuery('qwen/qwen3-32b'),
        { reasoning: undefined },
      ],
      // Exact hostname match (openrouter.ai or *.openrouter.ai): a substring
      // check would false-positive on hostile hosts.
      //
      // 日本語
      // ホスト名の完全一致（openrouter.ai または *.openrouter.ai）。部分文字列での判定だと、悪意あるホストで誤検知しうる。
      [
        'does NOT treat lookalike hostnames as OpenRouter',
        { baseUrl: 'https://openrouter.ai.evil.com/v1', model: qwen27b },
        sideQuery(qwen27b),
        { reasoning: undefined },
      ],
      // api.openai.com has its own reasoning shapes and rejects unknown fields.
      // api.openai.com には独自の reasoning の形があり、未知のフィールドを拒否する。
      [
        'does NOT emit reasoning on the official OpenAI endpoint when includeThoughts is false',
        { baseUrl: OPENAI_URL, model: 'gpt-5' },
        sideQuery('gpt-5'),
        { reasoning: undefined },
      ],
      // #4501: qwen3 hybrids (e.g. qwen3.5-flash) default to thinking on and
      // providers never auto-inject `enable_thinking`, so the old guarded
      // `'enable_thinking' in typed` check never fired and side queries burned
      // reasoning tokens (24-95x output bloat). The provider here passes the
      // request through, as when no `extra_body.enable_thinking` is set.
      //
      // 日本語
      // #4501: qwen3 のハイブリッドモデル（例: qwen3.5-flash）は既定で thinking が有効であり、プロバイダーが
      // `enable_thinking` を自動注入することはない。そのため、以前の `'enable_thinking' in typed` という条件付きの
      // チェックは一度も発火せず、サイドクエリが推論トークンを消費していた（出力が 24〜95 倍に膨張）。
      // ここでのプロバイダーは、`extra_body.enable_thinking` が未設定のときと同様にリクエストを素通しする。
      [
        'emits enable_thinking:false on DashScope hostname when includeThoughts is false',
        { baseUrl: DASHSCOPE_URL, model: 'qwen3.5-flash' },
        sideQuery('qwen3.5-flash'),
        { enable_thinking: false },
      ],
      // The config-level opt-out, mirroring the DeepSeek pair.
      // 設定レベルのオプトアウト。DeepSeek の組と対になるケース。
      [
        'emits enable_thinking:false on DashScope hostname when reasoning is configured to false',
        { baseUrl: DASHSCOPE_URL, model: 'qwen3.5-flash', reasoning: false },
        userRequest('qwen3.5-flash'),
        { enable_thinking: false },
        'main',
      ],
      // QWEN_OAUTH, the first-run default, ships `model: 'coder-model'`
      // (DEFAULT_QWEN_MODEL, aliased to Qwen 3.6 Plus hybrid). It does not
      // start with `qwen`, so the gate must special-case it or #4501 stays
      // live on the default flow.
      //
      // 日本語
      // 初回起動時の既定である QWEN_OAUTH は `model: 'coder-model'`（DEFAULT_QWEN_MODEL。Qwen 3.6 Plus ハイブリッドの
      // エイリアス）を送る。これは `qwen` で始まらないので、ゲートで特別扱いしないと既定のフローで #4501 が再発する。
      [
        'emits enable_thinking:false on QWEN_OAUTH with the default coder-model',
        {
          authType: AuthType.QWEN_OAUTH,
          baseUrl: 'https://some-oauth-issued-endpoint.example/v1',
          model: 'coder-model',
        },
        sideQuery('coder-model'),
        { enable_thinking: false },
      ],
      // Internal Alibaba domains proxy DashScope-compatible APIs and count as
      // DashScope by design (provider/dashscope.ts:75-78); pinned so tighter
      // hostname rules cannot silently drop internal users.
      //
      // 日本語
      // Alibaba 社内ドメインは DashScope 互換 API をプロキシしており、設計上 DashScope として扱われる
      // （provider/dashscope.ts:75-78）。より厳しいホスト名ルールで社内ユーザーが黙って外れないよう固定しておく。
      [
        'emits enable_thinking:false on internal alibaba-inc.com hostname',
        {
          baseUrl: 'https://gateway.alibaba-inc.com/v1',
          model: 'qwen3.5-flash',
        },
        sideQuery('qwen3.5-flash'),
        { enable_thinking: false },
      ],
      // A qwen-specific extension: on a strict OpenAI-compatible backend it
      // could 400 and pollutes logs (the DeepSeek negative's mirror).
      //
      // 日本語
      // qwen 固有の拡張。厳密な OpenAI 互換バックエンドでは 400 になりうるし、ログも汚す（DeepSeek の否定ケースと対）。
      [
        'does NOT emit enable_thinking on a non-DashScope hostname',
        { baseUrl: OPENAI_URL, model: 'gpt-5' },
        sideQuery(),
        { enable_thinking: undefined },
      ],
      // Self-hosted servers render the chat template server-side and read the
      // switch from `chat_template_kwargs`, ignoring a top-level
      // `enable_thinking`; a preset-injected top-level `enable_thinking: true`
      // must be stripped so it cannot contradict the opt-out.
      //
      // 日本語
      // セルフホストのサーバーはチャットテンプレートをサーバー側で適用し、トップレベルの `enable_thinking` は無視して
      // `chat_template_kwargs` からスイッチを読む。プリセットが注入したトップレベルの `enable_thinking: true` は、
      // オプトアウトと矛盾しないよう取り除かなければならない。
      [
        'disables qwen thinking via chat_template_kwargs on a non-DashScope endpoint (vLLM/SGLang)',
        { baseUrl: SELF_HOSTED_URL, model: 'Qwen3.6-27B' },
        sideQuery('Qwen3.6-27B'),
        {
          chat_template_kwargs: { enable_thinking: false },
          enable_thinking: undefined,
        },
        undefined,
        { enable_thinking: true },
      ],
      // A user can point the QWEN_OAUTH default at a self-hosted endpoint:
      // the `model === 'coder-model'` arm must reach this path too.
      //
      // 日本語
      // ユーザーは QWEN_OAUTH の既定をセルフホストのエンドポイントに向けることもできる。
      // `model === 'coder-model'` の分岐はこの経路にも届かなければならない。
      [
        'disables coder-model thinking via chat_template_kwargs on a non-DashScope endpoint',
        { baseUrl: SELF_HOSTED_URL, model: 'coder-model' },
        sideQuery('coder-model'),
        {
          chat_template_kwargs: { enable_thinking: false },
          enable_thinking: undefined,
        },
      ],
      // Existing kwargs are spread before `enable_thinking: false` is added;
      // a refactor must not drop user-configured kwargs.
      //
      // 日本語
      // 既存の kwargs を展開（spread）してから `enable_thinking: false` を追加している。
      // リファクタリングでユーザー設定の kwargs を落としてはならない。
      [
        'merges enable_thinking into pre-existing chat_template_kwargs on a non-DashScope endpoint',
        { baseUrl: SELF_HOSTED_URL, model: 'Qwen3.6-27B' },
        sideQuery('Qwen3.6-27B'),
        {
          chat_template_kwargs: {
            apply_chat_template: true,
            enable_thinking: false,
          },
        },
        undefined,
        { chat_template_kwargs: { apply_chat_template: true } },
      ],
      // The hostname routes several families: GLM reads
      // `extra_body.thinking.enabled`, DeepSeek-on-DashScope
      // `thinking: { type: 'disabled' }`, so `enable_thinking` is a no-op at
      // best and an upstream rejection at worst.
      //
      // 日本語
      // このホスト名は複数のモデルファミリーにルーティングする。GLM は `extra_body.thinking.enabled` を、
      // DashScope 上の DeepSeek は `thinking: { type: 'disabled' }` を読むので、`enable_thinking` は良くて no-op、
      // 悪ければ上流で拒否される。
      [
        'does NOT emit enable_thinking on a non-qwen model routed through DashScope',
        { baseUrl: DASHSCOPE_URL, model: 'glm-5' },
        sideQuery('glm-5'),
        { enable_thinking: undefined },
      ],
      // buildRequest ships `context.model` (request.model || config.model),
      // so a qwen config with a non-qwen request model gates on the request
      // model — else the field leaks to the routing actually on the wire.
      //
      // 日本語
      // buildRequest は `context.model`（request.model || config.model）を送るので、qwen の設定で qwen 以外の
      // リクエストモデルを使う場合はリクエストモデルで判定する — さもないと、実際に送られるルートにフィールドが漏れる。
      [
        'gates on the wire model, not config: qwen config + non-qwen request.model does NOT emit',
        { baseUrl: DASHSCOPE_URL, model: 'qwen3.5-flash' },
        sideQuery('glm-5'),
        { enable_thinking: undefined },
      ],
      // The mirror: a qwen wire model must still get the disable (#4501).
      // その逆: 送信モデルが qwen なら、やはり無効化を送らなければならない（#4501）。
      [
        'gates on the wire model, not config: non-qwen config + qwen request.model emits false',
        { baseUrl: DASHSCOPE_URL, model: 'glm-5' },
        sideQuery('qwen3.5-flash'),
        { enable_thinking: false },
      ],
    ])('%s', async (_title, config, request, expected, promptId, adds) => {
      if (adds) providerAdds(adds);
      expectFields(
        await executeWith(config, request, promptId ?? 'forked_query'),
        expected,
      );
    });

    it('emits enable_thinking:false when baseUrl is unset (DashScope default)', async () => {
      // `isDashScopeProvider` returns true for `!baseUrl` (dashscope.ts:49), the
      // path a fresh install without the setup wizard hits. Every other
      // positive case sets baseUrl, so this pins the implicit default.
      //
      // 日本語
      // `isDashScopeProvider` は `!baseUrl` のとき true を返す（dashscope.ts:49）。セットアップウィザードを
      // 使わない新規インストールがこの経路を通る。他の肯定ケースはすべて baseUrl を設定しているので、
      // このテストで暗黙の既定を固定する。
      pipelineWith({ model: 'qwen3.5-flash' });
      delete (mockContentGeneratorConfig as { baseUrl?: string }).baseUrl;

      await executeOk(sideQuery('qwen3.5-flash'), 'forked_query');

      expect(sentBody().enable_thinking).toBe(false);
    });

    // 【補足】SDK 呼び出しの失敗がエラーハンドラー（errorHandler.handle）に渡り、呼び出し元へ伝播することを確認する。
    it('should handle errors and log them', async () => {
      const request = userRequest();
      const testError = new Error('API Error');
      failCreate(testError);

      await expect(pipeline.execute(request, 'test-prompt-id')).rejects.toThrow(
        'API Error',
      );
      expect(mockErrorHandler.handle).toHaveBeenCalledWith(
        testError,
        expect.any(Object),
        request,
      );
    });

    // 【補足】エラーメッセージ中のプロキシ認証情報（user@host の user 部分）を、エラーハンドラーやログに届く前に
    // <redacted> へ置き換えることを確認する（認証情報の漏洩防止）。
    it('should redact proxy credentials before request errors reach the error handler', async () => {
      const request = userRequest();
      const testError = new Error(PROXY_ERROR);
      failCreate(testError);

      await expectRedacted(
        pipeline.execute(request, 'test-prompt-id'),
        request,
        testError,
        PROXY_ERROR_REDACTED,
        'token@',
      );
    });

    it('should pass abort signal to OpenAI client when provided', async () => {
      const abortController = new AbortController();

      await executeOk(abortable(abortController.signal), 'test-id', []);

      // The pipeline wraps the caller's signal in a per-request child to
      // isolate OpenAI SDK listener leaks: the SDK gets the child.
      //
      // 日本語
      // パイプラインは呼び出し元のシグナルをリクエストごとの子シグナルで包み、OpenAI SDK のイベントリスナーの
      // リークを隔離する。SDK が受け取るのはその子シグナルである。
      expect(sentSignal()).toBeInstanceOf(AbortSignal);
      expect(sentSignal()).not.toBe(abortController.signal);
    });

    // 【補足】親シグナル（呼び出し元の AbortController）を abort すると、SDK に渡した子シグナルも abort されることを確認する。
    it('should propagate parent abort to SDK child signal', async () => {
      const abortController = new AbortController();
      (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
      createMock().mockImplementation(() => {
        abortController.abort();
        return { choices: [{ message: { content: 'ok' } }] };
      });
      (mockConverter.convertOpenAIResponseToLlm as Mock).mockReturnValue(
        new GenerateContentResponse(),
      );

      await pipeline.execute(abortable(abortController.signal), 'test-id');
      expect(sentSignal().aborted).toBe(true);
    });
  });

  // 【補足】OpenRouter 利用時、どの実プロバイダーにルーティングされたか（レスポンスボディの provider）と
  // 生成 ID（X-Generation-Id ヘッダー）をテレメトリのスパン属性に記録することを確認する。
  // SDK の withResponse() は HTTP レスポンス（ヘッダー）も取得するためのメソッド。
  describe('OpenRouter routing attributes (non-streaming)', () => {
    /** Serves `completion` from an OpenRouter-configured pipeline. （OpenRouter 用に設定したパイプラインから `completion` を返す。） */
    const completeFromOpenRouter = async (
      completion: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) => {
      pipelineWith({ baseUrl: OPENROUTER_URL });
      (mockConverter.convertOpenAIResponseToLlm as Mock).mockReturnValue(
        new GenerateContentResponse(),
      );
      createMock().mockImplementation(() =>
        Object.assign(Promise.resolve(completion), {
          withResponse: () =>
            Promise.resolve({
              data: completion,
              response: httpResponse(headers),
            }),
        }),
      );
      await pipeline.execute(userRequest(), 'test-id');
    };

    it('records the X-Generation-Id response header', async () => {
      await completeFromOpenRouter(
        { id: 'r', choices: [{ message: { content: 'ok' } }] },
        { 'x-generation-id': 'gen-abc123' },
      );

      expect(mockSpanAttributes.get('openrouter.generation_id')).toBe(
        'gen-abc123',
      );
    });

    it('records the provider from the response body', async () => {
      await completeFromOpenRouter({
        id: 'r',
        choices: [{ message: { content: 'ok' } }],
        provider: 'DigitalOcean',
      });

      expect(mockSpanAttributes.get('openrouter.provider')).toBe(
        'DigitalOcean',
      );
    });

    it('still reads the body when withResponse is unavailable', async () => {
      pipelineWith({ baseUrl: OPENROUTER_URL });
      (mockConverter.convertOpenAIResponseToLlm as Mock).mockReturnValue(
        new GenerateContentResponse(),
      );
      createMock().mockResolvedValue({
        id: 'r',
        choices: [{ message: { content: 'ok' } }],
        provider: 'SiliconFlow',
      });

      await pipeline.execute(userRequest(), 'test-id');

      expect(mockSpanAttributes.get('openrouter.provider')).toBe('SiliconFlow');
      expect(mockSpanAttributes.has('openrouter.generation_id')).toBe(false);
    });

    it('records nothing for a non-OpenRouter endpoint', async () => {
      (mockConverter.convertOpenAIResponseToLlm as Mock).mockReturnValue(
        new GenerateContentResponse(),
      );
      createMock().mockImplementation(() =>
        Object.assign(
          Promise.resolve({
            id: 'r',
            choices: [{ message: { content: 'ok' } }],
            provider: 'DigitalOcean',
          }),
          {
            withResponse: () =>
              Promise.resolve({
                data: {
                  id: 'r',
                  choices: [{ message: { content: 'ok' } }],
                  provider: 'DigitalOcean',
                },
                response: httpResponse({ 'x-generation-id': 'gen-abc123' }),
              }),
          },
        ),
      );

      await pipeline.execute(userRequest(), 'test-id');

      expect(mockSpanAttributes.size).toBe(0);
    });

    it('records nothing when the exchange is disabled for telemetry', async () => {
      // `reportOpenAiRequest` returns undefined whenever telemetry is off, so
      // an OpenRouter response still reaches the capture with no controller.
      //
      // 日本語
      // テレメトリが無効のとき `reportOpenAiRequest` は常に undefined を返すので、OpenRouter のレスポンスは
      // コントローラーなしでキャプチャ処理に届く（そのときは何も記録しないことを確認する）。
      mockReportOpenAiRequest.mockReturnValue(undefined);
      createMock().mockImplementation(() =>
        Object.assign(
          Promise.resolve({
            id: 'r',
            choices: [{ message: { content: 'ok' } }],
            provider: 'DigitalOcean',
          }),
          {
            withResponse: () =>
              Promise.resolve({
                data: {
                  id: 'r',
                  choices: [{ message: { content: 'ok' } }],
                  provider: 'DigitalOcean',
                },
                response: httpResponse({ 'x-generation-id': 'gen-abc123' }),
              }),
          },
        ),
      );
      pipelineWith({ baseUrl: OPENROUTER_URL });
      (mockConverter.convertOpenAIResponseToLlm as Mock).mockReturnValue(
        new GenerateContentResponse(),
      );

      const response = await pipeline.execute(userRequest(), 'test-id');

      expect(response).toBeDefined();
      expect(mockSpanAttributes.size).toBe(0);
    });
  });

  // 【補足】ストリーミング実行 executeStream() のテスト群。主な検証対象:
  //   - SSE（Server-Sent Events）ストリームの各チャンクを converter で変換し、空のレスポンスは捨てて yield すること
  //   - 思考タグ（<think> 等）がモデルの出力本文に漏れる「プロトコルタグ漏洩（PROTOCOL_TAG_LEAK）」の検出と除去
  //   - finish チャンクを末尾の usage チャンクまで「保留（park）」して結合し、エラー時にどう flush/保留するか
  //   - SSE でない応答（HTML や JSON）を NonSSEResponseError として検出すること
  //   - 中断シグナルの伝播と、ストリーム消費完了・途中終了時の子シグナルの abort
  describe('executeStream', () => {
    /** An APIPromise for `stream` whose withResponse() returns `withResponse()`. （`stream` を解決値とし、withResponse() が `withResponse()` の結果を返す APIPromise（OpenAI SDK の戻り値の形）。） */
    const apiPromise = (
      stream: unknown,
      withResponse: () => Promise<unknown>,
    ) => Object.assign(Promise.resolve(stream), { withResponse });

    /** Serves `stream` via an APIPromise whose withResponse() reports `response`. （withResponse() が `response` を報告する APIPromise 経由で `stream` を返すようにする。） */
    function serveWithResponse(
      response: Response,
      request_id: string | null,
      stream = streamOf(),
    ) {
      (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
      createMock().mockReturnValue(
        apiPromise(stream, () =>
          Promise.resolve({ data: stream, response, request_id }),
        ),
      );
    }

    const bodyOf = (text: string) =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });

    /** Serves a `headers` response and resolves with executeStream's rejection. （`headers` を持つ HTTP レスポンスを返すようにし、executeStream の reject 理由を返す。） */
    async function nonSSEError(
      headers: Record<string, string>,
      body: ReadableStream | null = null,
      requestId: string | null = null,
    ) {
      serveWithResponse(httpResponse(headers, body), requestId);
      return (await pipeline
        .executeStream(userRequest(), 'test-id')
        .catch((e: unknown) => e)) as NonSSEResponseError;
    }

    /** Streams `chunks`; resolves with what was yielded and the ending error. （`chunks` をストリーミングし、yield されたものと終了時のエラーを返す。） */
    const settled = async (...chunks: unknown[]) =>
      settle(await streamFrom(streamOf(...chunks)));

    /** Context fields for a `</think>` closing-tag candidate still pending. （`</think>` 閉じタグの候補がまだ保留中であることを表すコンテキストのフィールド。） */
    const pendingCloseTag = () => ({
      pendingThinkingTagCandidate: {
        text: '</think>',
        closingTagName: 'think',
      },
    });

    /** Context fields for a whitespace-only candidate holding `parts`. （空白だけのタグ候補が `parts` を保持していることを表すコンテキストのフィールド。） */
    const heldParts =
      (...parts: Part[]) =>
      () => ({
        pendingThinkingTagCandidate: { text: ' ' },
        pendingUntrustedResponseParts: parts,
      });

    /**
     * Converts each chunk by id to `responses[id]` (else `rest`), first
     * recording `sanitized[id]` on the context as the converter does when it
     * strips a protocol tag.
     *
     * 日本語
     * 各チャンクを id によって `responses[id]`（無ければ `rest`）に変換する。その前に、converter が
     * プロトコルタグを除去したときと同じように、`sanitized[id]` をコンテキストに記録する。
     */
    function convertById(
      responses: Record<string, GenerateContentResponse>,
      rest: GenerateContentResponse,
      sanitized: Record<string, { tagName: string; toolCallCount: number }>,
    ) {
      (mockConverter.convertOpenAIChunkToLlm as Mock).mockImplementation(
        (chunk, context) => {
          if (sanitized[chunk.id]) {
            context.protocolTagSanitized = sanitized[chunk.id];
          }
          return responses[chunk.id] ?? rest;
        },
      );
    }

    /**
     * Streams `first` as content, then a read_file tool-call finish, then a
     * transport failure the consumer must see.
     *
     * 日本語
     * `first` を本文としてストリーミングし、次に read_file のツール呼び出しの finish、最後に
     * 利用者（consumer）が受け取るべき通信エラーを流す。
     */
    async function failAfterToolCall(
      first: Part,
      request?: PromptCacheSharingParameters,
    ) {
      const firstResponse = responseOf([first]);
      const finish = finishOf([fnCall('read_file')]);
      convertChunksTo(firstResponse, finish);
      const streamError = new Error('stream failed after finish');
      const { items, error } = await settle(
        await streamFrom(
          streamOf(
            chunkOf({ content: first.text }),
            chunkOf({}, 'tool_calls'),
            streamError,
          ),
          request,
        ),
      );
      expect(error).toBe(streamError);
      return { items, first: firstResponse, finish };
    }

    /**
     * Streams an answer and its `stop` finish, then `error`; checks both
     * responses arrive (the parked finish flushed ahead of the error).
     *
     * 日本語
     * 回答とその `stop` の finish を流し、その後 `error` を流す。両方のレスポンスが届くこと
     * （保留されていた finish がエラーより先に flush されること）を確認する。
     */
    async function parkedFinishBefore(error: Error) {
      const content = responseOf([{ text: 'a complete answer' }]);
      convertChunksTo(content, finishOf());
      const iterator = (
        await streamFrom(
          streamOf(
            chunkOf({ content: 'a complete answer' }),
            chunkOf({ content: '' }, 'stop'),
            error,
          ),
        )
      )[Symbol.asyncIterator]();
      expect(await nextValue(iterator)).toBe(content);
      expect((await nextValue(iterator)).candidates?.[0]?.finishReason).toBe(
        FinishReason.STOP,
      );
      return iterator;
    }

    // 【補足】ジェネレーターの throw() で、利用者側から例外を投げ込むケースを再現するためのヘルパー。
    const CONSUMER_THREW = 'consumer threw into the generator';
    const throwInto = (gen: AsyncGenerator<GenerateContentResponse>) =>
      gen.throw!(new Error(CONSUMER_THREW));

    // 【補足】ストリーム作成時（withResponse() の段階）に thinking 必須エラーが返った場合も、学習して再試行し、
    // テレメトリには両方の試行のリクエストが報告されることを確認する。
    it('retries stream creation when the provider requires thinking', async () => {
      pipelineWith({
        baseUrl: TOKEN_PLAN_URL,
        model: 'qwen3.8-max-preview',
        extra_body: { enable_thinking: true },
      });
      providerAdds({ enable_thinking: true });
      (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
      const stream = streamOf(); // empty: this covers stream creation only （空: このテストはストリーム作成だけを対象にする）
      createMock()
        .mockReturnValueOnce(
          apiPromise(stream, () => Promise.reject(requiredThinkingError())),
        )
        .mockReturnValueOnce(
          apiPromise(stream, () =>
            Promise.resolve({
              data: stream,
              response: new Response(null, {
                headers: { 'content-type': 'text/event-stream' },
              }),
              request_id: 'retry-success',
            }),
          ),
        );

      await collect(
        await pipeline.executeStream(
          sideQuery('qwen3.8-max-preview'),
          'forked_query',
        ),
      );

      const calls = createMock().mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][0].reasoning_effort).toBe('none');
      expect(calls[0][0].enable_thinking).toBeUndefined();
      expect(calls[1][0].enable_thinking).toBe(true);
      expect(mockReportOpenAiRequest).toHaveBeenNthCalledWith(1, calls[0][0]);
      expect(mockReportOpenAiRequest).toHaveBeenNthCalledWith(2, calls[1][0]);
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
    });

    // 【補足】ストリーミングの正常系。チャンクごとに変換結果が yield され、SDK には stream: true で送られることを確認する。
    it('should successfully execute streaming request', async () => {
      const chunks = [
        chunkOf({ content: 'Hello' }),
        chunkOf({ content: ' response' }, 'stop'),
      ];
      const responses = [
        responseOf([{ text: 'Hello' }]),
        responseOf([{ text: ' response' }]),
      ];
      convertChunksTo(...responses);
      mockProvider.getResponseParsingOptions = vi.fn().mockReturnValue({
        contentOnlyThinkingTagLeaks: true,
      });
      const telemetryAttempt = {};
      mockReportOpenAiRequest.mockReturnValueOnce(telemetryAttempt);

      const results = await streamed(...chunks);

      expect(results).toHaveLength(2);
      expect(results[0]).toBe(responses[0]);
      expect(results[1]).toBe(responses[1]);
      expect(mockProvider.getResponseParsingOptions).toHaveBeenCalledWith(
        'test-model',
      );
      const [[, firstChunkContext], [, secondChunkContext]] = (
        mockConverter.convertOpenAIChunkToLlm as Mock
      ).mock.calls;
      expect(firstChunkContext).toEqual(
        expect.objectContaining({
          model: 'test-model',
          modalities: {},
          toolCallParser: expect.any(StreamingToolCallParser),
          responseParsingOptions: { contentOnlyThinkingTagLeaks: true },
        }),
      );
      expect(secondChunkContext.toolCallParser).toBe(
        firstChunkContext.toolCallParser,
      );
      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({
          stream: true,
          stream_options: { include_usage: true },
        }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(mockReportOpenAiRequest).toHaveBeenCalledWith(sentBody());
      for (const [i, chunk] of chunks.entries()) {
        expect(mockReportOpenAiChunk).toHaveBeenNthCalledWith(
          i + 1,
          telemetryAttempt,
          chunk,
        );
      }
    });

    // 【補足】parts も candidates も無い空のレスポンスは利用者に yield されないことを確認する。
    it('should filter empty responses', async () => {
      const valid = responseOf([{ text: 'Hello response' }]);
      convertChunksTo(
        responseOf([]),
        responseWith({ candidates: [] }),
        new GenerateContentResponse(),
        valid,
      );

      const results = await streamed(
        chunkOf({ content: '' }),
        noChoiceChunk(),
        noChoiceChunk(),
        chunkOf({ content: 'Hello response' }, 'stop'),
      );

      expect(results).toHaveLength(1); // the empty responses are filtered out （空のレスポンスは除外される）
      expect(results[0]).toBe(valid);
    });

    // 【補足】以下は思考タグ候補の扱い。ストリームが正常終了（EOF）した時点で `</think>` の閉じタグ候補が
    // 未解決のまま残っていれば PROTOCOL_TAG_LEAK として失敗させる。空白だけの候補なら許容し、
    // 保持していた parts は flush して届ける。
    it('rejects an unresolved thinking-tag candidate at clean stream EOF', async () => {
      convertChunksSetting(pendingCloseTag, responseOf([]));

      await expect(
        streamed(chunkOf({ content: '</think>' })),
      ).rejects.toMatchObject({ type: 'PROTOCOL_TAG_LEAK' });
      expect(logProtocolTagSanitized).not.toHaveBeenCalled();
    });

    it('allows a whitespace-only tag candidate at clean stream EOF', async () => {
      convertChunksSetting(
        () => ({ pendingThinkingTagCandidate: { text: ' ' } }),
        responseOf([]),
      );

      expect(await streamed(chunkOf({ content: ' ' }))).toEqual([]);
    });

    it('flushes held response parts for a whitespace-only candidate at clean EOF', async () => {
      convertChunksSetting(
        heldParts({ thought: true, text: 'reasoning' }),
        responseOf([]),
      );

      const results = await streamed(chunkOf({ content: ' ' }));

      expect(results).toHaveLength(1);
      expect(results[0]?.candidates?.[0]?.content?.parts).toEqual([
        { thought: true, text: 'reasoning' },
      ]);
    });

    it('logs protocol-tag sanitization when a held finish is flushed on the error path', async () => {
      const streamError = new Error('stream failed after finish');
      // A text finish, not a functionCall one: the error-path flush never
      // releases those (see the withhold case below), and the log pin needs
      // a finish the flush actually delivers.
      //
      // 日本語
      // functionCall ではなくテキストの finish を使う。エラー経路の flush は functionCall の finish を決して
      // 解放しない（下の「保留する」ケース参照）ので、ログの検証には flush が実際に届ける finish が必要になる。
      const finish = finishOf([{ text: 'sanitized answer' }], {
        responseId: 'finish-response',
      });
      convertChunksSetting(
        () => ({
          protocolTagSanitized: { tagName: 'think', toolCallCount: 0 },
        }),
        finish,
      );

      const { items, error } = await settled(chunkOf({}, 'stop'), streamError);

      expect(error).toBe(streamError);
      // The flush delivers the held finish ahead of the rejection, so its
      // sanitization is telemetry for a response the caller really received.
      //
      // 日本語
      // flush は保留中の finish を reject より先に届けるので、そのタグ除去の記録は、呼び出し元が実際に
      // 受け取ったレスポンスについてのテレメトリになる。
      expect(items).toEqual([finish]);
      expect(logProtocolTagSanitized).toHaveBeenCalledTimes(1);
    });

    // 【補足】finish が重複して届いた場合、採用された最初の finish のタグ除去だけをログに記録し、
    // 捨てられた重複 finish の除去情報は記録しないことを確認する（次のテストも同様）。
    it('logs only the accepted finish after duplicate and empty trailing chunks', async () => {
      const finishFor = (responseId: string, callId: string) =>
        finishOf([fnCall('read_file', undefined, callId)], { responseId });
      const firstFinish = finishFor('finish-1', 'call-1');
      convertById(
        {
          'finish-1': firstFinish,
          'finish-2': finishFor('finish-2', 'call-2'),
        },
        responseOf([]),
        {
          'finish-1': { tagName: 'think', toolCallCount: 1 },
          'finish-2': { tagName: 'thinking', toolCallCount: 2 },
        },
      );

      const results = await streamed(
        ...['finish-1', 'finish-2', 'trailing-empty'].map((id) =>
          chunkOf({}, null, { id }),
        ),
      );

      expect(results).toEqual([firstFinish]);
      expect(logProtocolTagSanitized).toHaveBeenCalledTimes(1);
      expect(logProtocolTagSanitized).toHaveBeenCalledWith(
        mockCliConfig,
        expect.objectContaining({
          response_id: 'finish-1',
          tag_name: 'think',
          tool_call_count: 1,
        }),
      );
    });

    it('does not attribute sanitization from a discarded duplicate finish', async () => {
      const finishFor = (responseId: string) =>
        finishOf([fnCall('read_file')], { responseId });
      convertById(
        {
          'finish-1': finishFor('finish-1'),
          'finish-2': finishFor('finish-2'),
        },
        responseWith({ usageMetadata: { totalTokenCount: 1 } }),
        { 'finish-2': { tagName: 'think', toolCallCount: 1 } },
      );

      await streamed(
        ...['finish-1', 'finish-2', 'usage'].map((id) =>
          chunkOf({}, null, { id }),
        ),
      );

      expect(logProtocolTagSanitized).not.toHaveBeenCalled();
    });

    // 【補足】タグ除去済みの finish の後に可視の本文が続いたら、PROTOCOL_TAG_LEAK として拒否することを確認する。
    it('rejects visible content after a sanitized finish', async () => {
      convertById(
        { finish: finishOf([fnCall('read_file')], { responseId: 'finish' }) },
        responseOf([{ text: 'unexpected' }]),
        { finish: { tagName: 'think', toolCallCount: 1 } },
      );

      await expect(
        streamed(
          chunkOf({}, null, { id: 'finish' }),
          chunkOf({}, null, { id: 'trailing-content' }),
        ),
      ).rejects.toMatchObject({ type: 'PROTOCOL_TAG_LEAK' });
      expect(logProtocolTagSanitized).not.toHaveBeenCalled();
    });

    // 【補足】閉じタグ候補が保留中にストリームが終わった場合: 利用者による明示的な中断ならその AbortError をそのまま返し、
    // 通信エラーなら PROTOCOL_TAG_LEAK として扱うことを確認する。
    it.each(['transport error', 'explicit abort'] as const)(
      'handles a pending closing tag on %s',
      async (termination) => {
        const abortController = new AbortController();
        const streamError = new Error(
          termination === 'explicit abort' ? 'Aborted' : 'socket reset',
        ) as Error & { code?: string };
        if (termination === 'explicit abort') {
          streamError.name = 'AbortError';
        } else {
          streamError.code = 'ECONNRESET';
        }
        const mockStream = {
          async *[Symbol.asyncIterator]() {
            yield chunkOf({}, null, { id: 'pending-tag' });
            if (termination === 'explicit abort') abortController.abort();
            throw streamError;
          },
        };
        const reasoning = responseOf([{ thought: true, text: 'reasoning' }]);
        convertChunksSetting(pendingCloseTag, reasoning);

        const { items, error } = await settle(
          await streamFrom(mockStream, abortable(abortController.signal)),
        );

        expect(items).toEqual([reasoning]);
        if (termination === 'explicit abort') {
          expect(error).toBe(streamError);
        } else {
          expect(error).toMatchObject({ type: 'PROTOCOL_TAG_LEAK' });
        }
      },
    );

    // 【補足】error_finish（ストリーム中に返されたエラー。例: レート制限）は、閉じタグ候補が保留中でも
    // StreamContentError のまま利用者に届くことを確認する。
    it('preserves a StreamContentError while a closing tag is pending', async () => {
      convertChunksSetting(pendingCloseTag, responseOf([]));

      await expect(
        streamed(
          chunkOf({}, null, { id: 'pending-tag' }),
          chunkOf({ content: 'Throttling: TPM(1/1)' }, 'error_finish'),
        ),
      ).rejects.toThrow(StreamContentError);
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
    });

    // 【補足】parts が空でも、ツール呼び出しの準備情報（setToolCallPreparations で付与）を持つレスポンスは捨てずに届ける。
    it('should preserve an otherwise empty response with tool preparation metadata', async () => {
      const preparation = responseOf([]);
      setToolCallPreparations(preparation, [
        { callId: 'call-1', toolName: 'read_file' },
      ]);
      convertEveryChunkTo(preparation);

      expect(await streamed(chunkOf({ tool_calls: [] }))).toEqual([
        preparation,
      ]);
    });

    it('should handle streaming errors and reset tool calls', async () => {
      const request = userRequest();
      const testError = new Error('Stream Error');

      // The error reaches the consumer through the generator; the pipeline
      // also calls errorHandler.handle() internally.
      //
      // 日本語
      // エラーはジェネレーターを通じて利用者に届く。パイプラインは内部でも errorHandler.handle() を呼ぶ。
      const { items, error } = await settle(
        await streamFrom(streamOf(testError), request),
      );
      expect(error).toBe(testError);
      expect(items).toHaveLength(0);
      expect(mockErrorHandler.handle).toHaveBeenCalledWith(
        testError,
        expect.any(Object),
        request,
      );
    });

    // 【補足】ここから withRealChunkConverter() で本物のチャンク変換を使い、思考タグのフィルター
    // （本文中のタグらしき末尾 `</thi` などを一時的に保留する仕組み）とパイプラインの終了処理が
    // 正しく連携するかを、正常終了・通信エラー・中断などの終わり方ごとに確認する。
    it.each([false, true])(
      'preserves pending suffix text without a normal stop (transport error: %s)',
      async (transportError) =>
        withRealChunkConverter(async () => {
          const error = new Error('connection reset');
          const { items, error: observedError } = await settle(
            await streamFrom(
              streamOf(
                chunkOf({ content: 'Answer.\n</thi' }),
                ...(transportError ? [error] : []),
              ),
            ),
          );
          expect(observedError).toBe(transportError ? error : undefined);
          expect(
            items
              .flatMap((item) => item.candidates?.[0]?.content?.parts ?? [])
              .map((part) => part.text ?? '')
              .join(''),
          ).toBe('Answer.\n</thi');
          expect(
            items.every((item) => !item.candidates?.[0]?.finishReason),
          ).toBe(true);
        }),
    );

    it('withholds the pending suffix when reasoning carried a thinking tag', async () =>
      withRealChunkConverter(async () => {
        const { items, error: observedError } = await settle(
          await streamFrom(
            streamOf(
              chunkOf({ content: 'Answer.\n</thinking>' }),
              chunkOf({ reasoning_content: 'Let me check<think>' }),
            ),
          ),
        );
        expect(observedError).toBeUndefined();
        expect(
          items
            .flatMap((item) => item.candidates?.[0]?.content?.parts ?? [])
            .filter((part) => !part.thought)
            .map((part) => part.text ?? '')
            .join(''),
        ).toBe('Answer.');
      }));

    /** Joined non-thought text across everything the pipeline yielded. （パイプラインが yield したすべてのレスポンスから、思考（thought）以外のテキストを連結したもの。） */
    const visibleText = (items: GenerateContentResponse[]) =>
      items
        .flatMap((item) => item.candidates?.[0]?.content?.parts ?? [])
        .filter((part) => !part.thought)
        .map((part) => part.text ?? '')
        .join('');

    it.each(['leak verdict', 'transport error'] as const)(
      'keeps a stranded filter tail out of a tagged-thinking turn (%s)',
      async (termination) =>
        withRealChunkConverter(
          async () => {
            // Once the stream hands off to TaggedThinkingParser,
            // `convertOpenAITextToParts` never calls the filter again, so
            // whatever it withheld is stranded rather than held for this
            // turn's end.
            //
            // 日本語
            // ストリームが TaggedThinkingParser に引き継がれると、`convertOpenAITextToParts` はもうフィルターを
            // 呼ばないので、フィルターが保留していたものはこのターンの終わりまで保持されるのではなく、取り残される。
            const streamError = new Error('socket reset');
            const { items, error } = await settle(
              await streamFrom(
                streamOf(
                  chunkOf({ content: 'Answer.\n</thi' }),
                  chunkOf({ reasoning_content: ' hmm' }),
                  chunkOf({ content: '<think>\nleaked' }),
                  ...(termination === 'transport error' ? [streamError] : []),
                ),
              ),
            );
            if (termination === 'transport error') {
              expect(error).toBe(streamError);
            } else {
              expect(error).toMatchObject({ type: 'PROTOCOL_TAG_LEAK' });
            }
            // The prose the caller was shown survives; the stranded tag
            // fragment does not become ordinary model prose alongside it.
            //
            // 日本語
            // 呼び出し元に表示された本文は残る。取り残されたタグの断片が、それと並んで通常のモデル本文になることはない。
            expect(visibleText(items)).toBe('Answer.');
          },
          {
            contentOnlyThinkingTagLeaks: true,
            taggedThinkingTagsAfterReasoning: true,
          },
        ),
    );

    it('hands a stranded whitespace tail to the tagged-thinking takeover', async () =>
      withRealChunkConverter(
        async () => {
          // The filter withholds the newline ahead of the opened think block,
          // and the takeover never calls it again, so that hold has to be
          // handed back here or the model's line break is lost and two prose
          // runs are glued together.
          //
          // 日本語
          // フィルターは開かれた think ブロックの直前の改行を保留し、引き継ぎ先はもうフィルターを呼ばない。
          // そのためここで保留分を返さないと、モデルの改行が失われて 2 つの本文がくっついてしまう。
          const { items, error } = await settle(
            await streamFrom(
              streamOf(
                chunkOf({ reasoning_content: 'Let me think.' }),
                chunkOf({ content: 'I will help.\n' }),
                chunkOf({ content: '<think>hmm</thinking>Answer.' }),
              ),
            ),
          );
          expect(error).toBeUndefined();
          expect(visibleText(items)).toBe('I will help.\nAnswer.');
        },
        {
          contentOnlyThinkingTagLeaks: true,
          taggedThinkingTagsAfterReasoning: true,
        },
      ));

    it('does not release a lone closing tag over discarded parked prose', async () =>
      withRealChunkConverter(async () => {
        const streamError = new Error('connection reset');
        const { items, error } = await settle(
          await streamFrom(
            streamOf(
              chunkOf({
                content: 'Answer.\n</thinking>',
                // A tool call with no name: the converter parks the parts it
                // cannot attribute instead of yielding them.
                //
                // 日本語
                // 名前の無いツール呼び出し: converter は帰属先が分からない parts を yield せずに保留する。
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { arguments: '{}' },
                  },
                ],
              }),
              streamError,
            ),
          ),
        );
        expect(error).toBe(streamError);
        // The error handler discards the parked prose, so releasing the
        // withheld tail would leave a bare closer as the turn's only content.
        //
        // 日本語
        // エラーハンドラーは保留中の本文を破棄するので、保留していた末尾を解放すると、閉じタグだけがこのターンの唯一の内容になってしまう。
        expect(visibleText(items)).toBe('');
      }));

    // 【補足】利用者が中断したターンには、フィルターが保留していた末尾（`\n</thi`）を解放しないことを確認する。
    it('does not release the filter tail into a cancelled turn', async () =>
      withRealChunkConverter(async () => {
        const abortController = new AbortController();
        const abortError = new Error('Aborted');
        abortError.name = 'AbortError';
        const mockStream = {
          async *[Symbol.asyncIterator]() {
            yield chunkOf({ content: 'Answer.\n</thi' });
            abortController.abort();
            throw abortError;
          },
        };
        const { items, error } = await settle(
          await streamFrom(mockStream, abortable(abortController.signal)),
        );
        expect(error).toBe(abortError);
        expect(visibleText(items)).toBe('Answer.');
      }));

    it('does not release a tail that arrived after the finish chunk', async () =>
      withRealChunkConverter(async () => {
        const { items, error } = await settle(
          await streamFrom(
            streamOf(
              chunkOf({ content: 'Answer.' }),
              chunkOf({}, 'stop'),
              // Withheld by the filter, so this response carries no parts and
              // the in-loop "continued after a finish reason" guard cannot see
              // it; the loop ends with the tail still pending.
              //
              // 日本語
              // フィルターに保留されるので、このレスポンスは parts を持たず、ループ内の「finish reason の後も続いた」という
              // ガードはこれを検出できない。ループは末尾が保留されたまま終わる。
              chunkOf({ content: '\n</thinking>' }),
            ),
          ),
        );
        expect(error).toBeUndefined();
        // Nothing visible may be delivered past the terminal finish reason.
        // 終端の finish reason より後に、可視の内容を届けてはならない。
        expect(visibleText(items)).toBe('Answer.');
        expect(items.some((item) => item.candidates?.[0]?.finishReason)).toBe(
          true,
        );
      }));

    it.each(['transport error', 'clean end'] as const)(
      'withholds the filter tail on a quarantined tag candidate (%s)',
      async (termination) =>
        withRealChunkConverter(async () => {
          // The converter quarantines `{text: '<thi'}` and parks nothing, so
          // `pendingUntrustedResponseParts` exists but is empty. One byte
          // stream, two terminations: the leak verdict the loop ends with has
          // to agree with the error path.
          //
          // 日本語
          // converter は `{text: '<thi'}` を隔離して何も保留しないので、`pendingUntrustedResponseParts` は存在するが空である。
          // 同じバイト列のストリームでも終わり方は 2 通りあり、ループ終了時の漏洩判定はエラー経路の判定と一致しなければならない。
          const streamError = new Error('connection reset');
          const { items, error } = await settle(
            await streamFrom(
              streamOf(
                chunkOf({ reasoning_content: 'Let me think.' }),
                chunkOf({ content: '<thi' }),
                chunkOf({ content: '\n</thinking>' }),
                ...(termination === 'transport error' ? [streamError] : []),
              ),
            ),
          );
          if (termination === 'transport error') {
            expect(error).toBe(streamError);
          } else {
            expect(error).toMatchObject({ type: 'PROTOCOL_TAG_LEAK' });
          }
          expect(visibleText(items)).toBe('');
        }),
    );

    it('strips a complete orphan closer when the stream ends with no finish frame', async () =>
      withRealChunkConverter(async () => {
        // An endpoint that closes the SSE stream after the final content delta
        // reports no reason at all, which the converter's own mapper treats as
        // finished normally -- so the tail must be stripped, not released.
        //
        // 日本語
        // 最後の本文差分の後に finish reason を一切送らず SSE ストリームを閉じるエンドポイントがある。converter 自身の
        // 対応表はこれを正常終了とみなすので、末尾（閉じタグ）は解放せずに取り除かなければならない。
        const { items, error } = await settle(
          await streamFrom(
            streamOf(chunkOf({ content: 'Answer.\n</thinking>' })),
          ),
        );
        expect(error).toBeUndefined();
        expect(visibleText(items)).toBe('Answer.');
        // The strip happened on this route, so it owes the same telemetry the
        // in-loop strip path emits.
        //
        // 日本語
        // この経路で除去が行われたので、ループ内の除去経路と同じテレメトリを送る必要がある。
        expect(logProtocolTagSanitized).toHaveBeenCalledTimes(1);
        expect(logProtocolTagSanitized).toHaveBeenCalledWith(
          mockCliConfig,
          expect.objectContaining({ tag_name: 'thinking', tool_call_count: 0 }),
        );
      }));

    it('releases a complete orphan closer verbatim when the stream errors', async () =>
      withRealChunkConverter(async () => {
        // A transport failure is a truncation, not an absent reason: the
        // complete closer already received stays in the delivered answer.
        //
        // 日本語
        // 通信エラーは「finish reason が無い」のではなく「途中で切れた」ことを意味する。既に受信した完全な閉じタグは、
        // 届けた回答の中にそのまま残る。
        const streamError = new Error('socket hang up');
        const { items, error } = await settle(
          await streamFrom(
            streamOf(chunkOf({ content: 'Answer.\n</thinking>' }), streamError),
          ),
        );
        expect(error).toBe(streamError);
        expect(visibleText(items)).toBe('Answer.\n</thinking>');
        expect(logProtocolTagSanitized).not.toHaveBeenCalled();
      }));

    it('leaves the chunk-converter stub unimplemented for later tests', () => {
      // Placed after every real-converter case above: the module-level stub
      // must be back at its factory default (a bare `vi.fn()`), or every later
      // test in this file silently runs real chunk conversion wherever it
      // streamed one chunk more than it queued `mockReturnValueOnce` responses
      // for.
      //
      // 日本語
      // 上の本物の converter を使うケースすべての後に置いている。モジュールレベルのスタブはファクトリの既定状態
      // （素の `vi.fn()`）に戻っていなければならない。さもないと、このファイルの後続テストのうち、
      // `mockReturnValueOnce` で用意したレスポンスより 1 チャンク多くストリーミングするものが、
      // 気付かないうちに本物のチャンク変換を実行してしまう。
      expect(
        vi
          .mocked(OpenAIContentConverter.convertOpenAIChunkToLlm)
          .getMockImplementation(),
      ).toBeUndefined();
    });

    // 【補足】ストリーム作成時・ストリーム途中・StreamContentError のいずれでも、エラーメッセージ中の
    // プロキシ認証情報が秘匿化されることを確認する（以下 3 件）。
    it('should redact proxy credentials from stream creation errors', async () => {
      const request = userRequest();
      const testError = new Error('407 via http://user:pass@proxy.local');
      failCreate(testError);

      await expectRedacted(
        pipeline.executeStream(request, 'test-prompt-id'),
        request,
        testError,
        '407 via http://<redacted>@proxy.local',
        'user:pass',
      );
    });

    it('should redact proxy credentials before stream errors reach the error handler', async () => {
      const request = userRequest();
      const testError = new Error(PROXY_ERROR);
      const mockStream = {
        [Symbol.asyncIterator]: () => ({
          next: vi.fn().mockRejectedValue(testError),
        }),
      };

      await expectRedacted(
        collect(await streamFrom(mockStream, request)),
        request,
        testError,
        PROXY_ERROR_REDACTED,
        'token@',
      );
    });

    it('should throw StreamContentError when stream chunk contains error_finish', async () => {
      await expect(
        streamed(chunkOf({ content: 'Throttling: TPM(1/1)' }, 'error_finish')),
      ).rejects.toThrow(StreamContentError);
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
      expect(mockConverter.convertOpenAIChunkToLlm).not.toHaveBeenCalled();
    });

    it('should redact proxy credentials from StreamContentError messages', async () => {
      await expect(
        streamed(chunkOf({ content: PROXY_ERROR }, 'error_finish')),
      ).rejects.toThrow(PROXY_ERROR_REDACTED);
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
    });

    // 【補足】ストリーミングを要求したのに Content-Type が text/event-stream でない応答（HTML のエラーページや JSON）が
    // 返った場合、分かりやすい NonSSEResponseError を投げることを確認する。可能ならボディ先頭も含める。
    it('should throw NonSSEResponseError when response has non-SSE content-type', async () => {
      // The stream yields nothing — simulates an HTML body parsed as SSE.
      // ストリームは何も yield しない — HTML のボディを SSE として解析した状況を模擬する。
      const thrownError = await nonSSEError(
        {
          'content-type': 'text/html;charset=UTF-8',
          'x-request-id': 'req-123',
        },
        null,
        'req-123',
      );

      expect(thrownError).toBeInstanceOf(NonSSEResponseError);
      expect(thrownError.httpStatus).toBe(200);
      expect(thrownError.status).toBe(200);
      expect(thrownError.requestId).toBe('req-123');
      expect(thrownError.request_id).toBe('req-123');
    });

    it('should throw NonSSEResponseError for application/json streaming responses', async () => {
      const thrownError = await nonSSEError(
        { 'content-type': 'application/json' },
        bodyOf('{"error":"gateway blocked streaming request"}'),
        'req-json',
      );

      expect(thrownError).toBeInstanceOf(NonSSEResponseError);
      expect(thrownError.contentType).toBe('application/json');
      expect(thrownError.bodyPrefix).toContain('gateway blocked');
      expect(thrownError.requestId).toBe('req-json');
    });

    it('should include body prefix in NonSSEResponseError when body is readable', async () => {
      const htmlBody = '<html>' + 'x'.repeat(700) + '</html>';
      const thrownError = await nonSSEError(
        { 'content-type': 'text/html' },
        bodyOf(htmlBody),
      );

      expect(thrownError).toBeInstanceOf(NonSSEResponseError);
      expect(thrownError.contentType).toBe('text/html');
      expect(thrownError.httpStatus).toBe(200);
      expect(thrownError.bodyPrefix).toBe(htmlBody.slice(0, 512));
      expect(thrownError.bodyPrefix).toHaveLength(512);
      expect(thrownError.requestId).toBeNull();
    });

    it('should still throw NonSSEResponseError when body prefix read fails', async () => {
      const thrownError = await nonSSEError(
        { 'content-type': 'text/html' },
        new ReadableStream({
          start(controller) {
            controller.error(new Error('body already consumed'));
          },
        }),
      );

      expect(thrownError).toBeInstanceOf(NonSSEResponseError);
      expect(thrownError.bodyPrefix).toBe('');
    });

    it('should not throw NonSSEResponseError for text/event-stream content-type', async () => {
      serveWithResponse(
        httpResponse({ 'content-type': 'text/event-stream' }),
        null,
        streamOf(chunkOf({ content: 'Hello' }, 'stop')),
      );
      convertEveryChunkTo(finishOf([{ text: 'Hello' }]));

      const results = await collect(
        await pipeline.executeStream(userRequest(), 'test-id'),
      );
      expect(results.length).toBeGreaterThan(0);
    });

    it('should fall back to regular await when withResponse is not available', async () => {
      convertEveryChunkTo(finishOf([{ text: 'Hello' }]));

      // streamFrom resolves create() plainly — no withResponse method.
      // streamFrom は create() を素の Promise で解決する — withResponse メソッドは無い。
      const results = await streamed(chunkOf({ content: 'Hello' }, 'stop'));
      expect(results.length).toBeGreaterThan(0);
    });

    // 【補足】ストリーミング時の OpenRouter 属性記録。provider は最初にそれを含むチャンクから記録する。
    describe('OpenRouter routing attributes (streaming)', () => {
      /** Streams `chunks` from an OpenRouter-configured pipeline. （OpenRouter 用に設定したパイプラインから `chunks` をストリーミングする。） */
      const streamFromOpenRouter = async (...chunks: unknown[]) => {
        pipelineWith({ baseUrl: OPENROUTER_URL });
        convertEveryChunkTo(new GenerateContentResponse());
        serveWithResponse(httpResponse({}), null, streamOf(...chunks));
        await collect(await pipeline.executeStream(userRequest(), 'test-id'));
      };

      it('records the X-Generation-Id response header', async () => {
        pipelineWith({ baseUrl: OPENROUTER_URL });
        convertEveryChunkTo(new GenerateContentResponse());
        serveWithResponse(
          httpResponse({ 'x-generation-id': 'gen-abc123' }),
          null,
        );

        await collect(await pipeline.executeStream(userRequest(), 'test-id'));

        expect(mockSpanAttributes.get('openrouter.generation_id')).toBe(
          'gen-abc123',
        );
      });

      it('records the provider from the first chunk that carries one', async () => {
        await streamFromOpenRouter(
          chunkOf({ content: 'a' }, null, { provider: 'SiliconFlow' }),
          chunkOf({ content: 'b' }, null, { provider: 'DigitalOcean' }),
        );

        expect(mockSpanAttributes.get('openrouter.provider')).toBe(
          'SiliconFlow',
        );
      });

      it('skips chunks without a provider until the first one that has it', async () => {
        await streamFromOpenRouter(
          chunkOf({ content: 'a' }),
          chunkOf({ content: 'b' }, null, { provider: 'Parasail' }),
        );

        expect(mockSpanAttributes.get('openrouter.provider')).toBe('Parasail');
      });

      it('records nothing for a non-OpenRouter endpoint with the same fields', async () => {
        convertEveryChunkTo(new GenerateContentResponse());
        serveWithResponse(
          httpResponse({ 'x-generation-id': 'gen-abc123' }),
          null,
          streamOf(chunkOf({ content: 'a' }, null, { provider: 'X' })),
        );

        await collect(await pipeline.executeStream(userRequest(), 'test-id'));

        expect(mockSpanAttributes.size).toBe(0);
      });
    });

    it('should pass abort signal to OpenAI client for streaming requests', async () => {
      const abortController = new AbortController();
      convertEveryChunkTo(new GenerateContentResponse());

      await collect(
        await streamFrom(
          streamOf(chunkOf({ content: 'Hello' }, 'stop')),
          abortable(abortController.signal),
          'test-id',
        ),
      );

      // A per-request child signal isolates SDK listener leaks.
      // リクエストごとの子シグナルで SDK のリスナーのリークを隔離する。
      expect(sentSignal()).toBeInstanceOf(AbortSignal);
      expect(sentSignal()).not.toBe(abortController.signal);
    });

    // 【補足】子シグナルは、ストリームを最後まで消費したとき・利用者が途中で break したとき・create() が失敗したときの
    // いずれでも abort され、SDK 側の接続やリスナーが解放されることを確認する（以下 3 件）。
    it('should abort child signal after stream is fully consumed', async () => {
      convertEveryChunkTo(new GenerateContentResponse());

      const resultGenerator = await streamFrom(
        streamOf(chunkOf({ content: 'Hello' }, 'stop')),
        abortable(),
        'test-id',
      );
      expect(sentSignal().aborted).toBe(false);

      await collect(resultGenerator);

      expect(sentSignal().aborted).toBe(true);
    });

    it('should abort child signal when consumer breaks early', async () => {
      convertEveryChunkTo(new GenerateContentResponse());

      const resultGenerator = await streamFrom(
        streamOf(chunkOf({ content: 'a' }), chunkOf({ content: 'b' }, 'stop')),
        abortable(),
        'test-id',
      );

      for await (const _result of resultGenerator) {
        break;
      }

      expect(sentSignal().aborted).toBe(true);
    });

    it('should abort child signal when SDK create() throws', async () => {
      (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
      createMock().mockImplementation(() => {
        throw new Error('network failure');
      });

      await expect(
        pipeline.executeStream(abortable(), 'test-id'),
      ).rejects.toThrow();

      expect(sentSignal().aborted).toBe(true);
    });

    // 【補足】ここから finish と usage の結合（handleChunkMerging）のテスト。stream_options.include_usage を
    // 指定すると usage は finish の後の choices が空のチャンクで届くことが多いため、パイプラインは finish の
    // レスポンスを保留し、usage が届いたら結合して 1 つのレスポンスとして yield する。
    it('should ignore empty choices while merging finishReason and usageMetadata', async () => {
      const usageMetadata = usage();
      setGenAiUsageProvenance(usageMetadata, {
        cachedInputTokensReported: false,
      });
      const content = responseOf([{ text: 'Hello response' }]);
      convertChunksTo(
        content,
        finishOf([], { modelVersion: 'actual-provider-model' }),
        responseWith({ candidates: [] }),
        responseWith({ candidates: [], usageMetadata }),
      );

      const iterator = (
        await streamFrom(
          streamOf(
            chunkOf({ content: 'Hello response' }),
            chunkOf({ content: '' }, 'stop'), // finish: empty content （finish: 本文は空）
            noChoiceChunk(), // empty choices between finish and usage （finish と usage の間の空の choices）
            noChoiceChunk(wireUsage()), // usage: empty candidates （usage: candidates は空）
          ),
        )
      )[Symbol.asyncIterator]();

      try {
        expect(await nextValue(iterator)).toBe(content);
        const finish = await nextValue(iterator);
        // Check before resuming: a later chunk can mutate the yielded object.
        // 再開する前に検証する: 後続のチャンクが yield 済みのオブジェクトを書き換える可能性がある。
        expect(finish.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
        expect(finish.usageMetadata).toEqual(usage());
        expect(finish.modelVersion).toBe('actual-provider-model');
        expect(getGenAiUsageProvenance(finish.usageMetadata)).toEqual({
          cachedInputTokensReported: false,
        });

        await expect(iterator.next()).resolves.toEqual({
          value: undefined,
          done: true,
        });
      } finally {
        while (!(await iterator.next()).done) {
          // drain what is left
          // 残りを読み切る
        }
      }
    });

    it('should handle ideal case where last chunk has both finishReason and usageMetadata', async () => {
      const content = responseOf([{ text: 'Hello response' }]);
      const final = finishOf([], { usageMetadata: usage() });
      convertChunksTo(content, final);

      const results = await streamed(
        chunkOf({ content: 'Hello response' }),
        // The ideal case: the final chunk has both finish_reason and usage.
        // 理想的なケース: 最後のチャンクが finish_reason と usage の両方を持つ。
        chunkOf({ content: '' }, 'stop', wireUsage()),
      );

      expect(results).toHaveLength(2);
      expect(results[0]).toBe(content);
      expect(results[1]).toBe(final);
      expectStopWithUsage(results[1]);
    });

    it('should handle providers that send zero usage in finish chunk (like modelscope)', async () => {
      // Zero usage on the content chunk should be filtered or ignored.
      // 本文チャンク上のゼロの usage は除外または無視されるべき。
      const content = responseOf(
        [{ text: 'Hello response' }],
        {},
        {
          usageMetadata: usage(0, 0, 0),
        },
      );
      convertChunksTo(
        content,
        // All-zero usage on the finish chunk is treated as no usage.
        // finish チャンク上の全ゼロの usage は「usage なし」として扱われる。
        finishOf([], { usageMetadata: usage(0, 0, 0) }),
        responseWith({ candidates: [], usageMetadata: usage() }),
      );

      const results = await streamed(
        // Modelscope sends zero usage on the content and finish chunks.
        // Modelscope は本文チャンクと finish チャンクでゼロの usage を送ってくる。
        chunkOf({ content: 'Hello response' }, null, wireUsage(0, 0, 0)),
        chunkOf({ content: '' }, 'stop', wireUsage(0, 0, 0)),
        noChoiceChunk(wireUsage()), // the real usage arrives last （本当の usage は最後に届く）
      );

      expect(results).toHaveLength(2); // content + merged finish/usage （本文 + 結合された finish/usage）
      expect(results[0]).toBe(content);
      expectStopWithUsage(results[1]);
    });

    it('should handle providers that send finishReason and valid usage in same chunk', async () => {
      const content = responseOf(
        [{ text: 'Hello response' }],
        {},
        {
          usageMetadata: usage(0, 0, 0),
        },
      );
      const final = finishOf([], { usageMetadata: usage() });
      convertChunksTo(content, final);

      const results = await streamed(
        chunkOf({ content: 'Hello response' }, null, wireUsage(0, 0, 0)),
        chunkOf({ content: '' }, 'stop', wireUsage()), // finish + valid usage （finish + 有効な usage）
      );

      expect(results).toHaveLength(2);
      expect(results[0]).toBe(content);
      expect(results[1]).toBe(final);
      expectStopWithUsage(results[1]);
    });

    it('should not duplicate function calls when trailing chunks arrive after finish+usage merge', async () => {
      // Real-world bug: some providers (e.g. bailian/glm-5) send trailing
      // empty chunks AFTER the finish+usage pair; each re-triggered the merge
      // and yielded the finish (and its function call) again, duplicating
      // tool-call execution in the UI.
      //
      // 日本語
      // 実際に起きたバグ: 一部のプロバイダー（例: bailian/glm-5）は finish+usage の組の「後」に空のチャンクを送ってくる。
      // その都度結合処理が再実行されて finish（とその関数呼び出し）が再度 yield され、UI 上でツール呼び出しの実行が重複していた。
      const content = responseOf([{ text: 'I will create a todo' }]);
      convertChunksTo(
        content,
        finishOf([fnCall('todoWrite', { text: 'buy milk' })]),
        responseWith({ candidates: [], usageMetadata: usage() }),
        responseWith({ candidates: [] }),
      );

      const results = await streamed(
        chunkOf({ content: 'I will create a todo' }),
        chunkOf({}, 'tool_calls'), // finish with tool calls （ツール呼び出しを伴う finish）
        noChoiceChunk(wireUsage()), // usage only （usage のみ）
        noChoiceChunk(), // the trailing empty chunk that duplicated （重複を引き起こしていた末尾の空チャンク）
      );

      // Content plus ONE merged finish; before the fix this was 3.
      // 本文 + 結合された finish 1 つ。修正前はこれが 3 だった。
      expect(results).toHaveLength(2);
      expect(results[0]).toBe(content);
      const merged = results[1]!;
      expect(merged.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
      expect(
        merged.candidates?.[0]?.content?.parts?.[0]?.functionCall?.name,
      ).toBe('todoWrite');
      expect(merged.usageMetadata).toEqual(usage());
      // Exactly one function-call part across ALL yielded results.
      // yield された全レスポンスを通して、関数呼び出しの part はちょうど 1 つ。
      expect(
        results.flatMap((r) =>
          (r.candidates?.[0]?.content?.parts ?? []).filter(
            (p) => p.functionCall,
          ),
        ),
      ).toHaveLength(1);
    });

    it('flushes a parked finish response when the stream fails before the trailing tail', async () => {
      // A gateway error frame can land where the trailing usage chunk would
      // have been, after the finish chunk was parked for the usage merge. The
      // caller must still get the finish ahead of the rejection, or
      // downstream completeness gates cannot tell the answer finished.
      //
      // 日本語
      // ゲートウェイのエラーフレームが、本来なら末尾の usage チャンクが来るはずの位置、つまり usage との結合のために
      // finish チャンクを保留した後に届くことがある。それでも呼び出し元は reject より先に finish を受け取らなければならない。
      // さもないと、下流の完了判定（completeness gate）が回答の完了を判断できない。
      const iterator = await parkedFinishBefore(
        Object.assign(new Error("'id'"), {
          code: 'KeyError',
          requestID: 'req-1',
        }),
      );

      await expect(iterator.next()).rejects.toThrow("'id'");
      expect(mockErrorHandler.handle).toHaveBeenCalledTimes(1);
    });

    it('flushes a parked finish response ahead of a stream-guard timeout', async () => {
      // A provider that sends content and `finish_reason: 'stop'` then goes
      // silent (hung or drip-fed gateway) trips the inactivity watchdog with
      // the finish still parked. Completeness gates key on the finish reason,
      // so it must reach the caller ahead of the guard's rethrow; a flush
      // placed below the guard branch never runs for this error class.
      //
      // 日本語
      // 本文と `finish_reason: 'stop'` を送ってから黙り込むプロバイダー（ハングした、または少しずつしか送らない
      // ゲートウェイ）は、finish が保留されたまま無通信ウォッチドッグを発動させる。完了判定は finish reason を
      // 見るので、ガードが再 throw するより先に呼び出し元へ届かなければならない。ガードの分岐より下に置いた
      // flush は、このエラー種別では決して実行されない。
      const guardError = new StreamInactivityTimeoutError(240_000, 2, 240_500);
      const iterator = await parkedFinishBefore(guardError);

      // The caller still gets the dedicated timeout instance, type and
      // idle/chunk metadata intact: the guard branch bypasses handleError.
      //
      // 日本語
      // 呼び出し元には専用のタイムアウトのインスタンスが、型も idle/チャンクのメタデータもそのままで届く:
      // ガードの分岐は handleError を経由しない。
      await expect(iterator.next()).rejects.toBe(guardError);
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
    });

    it('withholds a parked functionCall finish when the stream fails before the trailing tail', async () => {
      // The converter emits functionCall parts only on the finish chunk, which
      // streaming always parks for the trailing usage. Releasing it ahead of
      // the error would flip LlmChat's delivered flags
      // (streamYieldedContentChunk, streamYieldedFunctionCall) and shut the
      // transport replay gate that recovers exactly this cut, while the
      // post-completion acceptance arm the flush feeds excludes tool calls
      // anyway — so a tool-call finish stays parked on the error path.
      //
      // 日本語
      // converter は functionCall の part を finish チャンクでしか出さず、ストリーミングでは finish は常に末尾の usage を
      // 待って保留される。それをエラーより先に解放すると、LlmChat の配信済みフラグ（streamYieldedContentChunk、
      // streamYieldedFunctionCall）が立ち、まさにこの途中切断を回復する通信リプレイのゲートが閉じてしまう。
      // 一方、flush が供給する「完了後の受理」分岐はいずれにせよツール呼び出しを除外する。
      // そのため、ツール呼び出しの finish はエラー経路では保留されたままにする。
      const streamError = new Error('stream failed after finish');
      convertEveryChunkTo(finishOf([fnCall('read_file')]));

      const { items, error } = await settled(
        chunkOf({}, 'tool_calls'),
        streamError,
      );

      expect(error).toBe(streamError);
      expect(items).toEqual([]); // no chunk, only the rejection （チャンクは無く、reject だけ）
      expect(mockErrorHandler.handle).toHaveBeenCalledTimes(1);
    });

    it('releases a parked functionCall finish once content was delivered when the stream fails', async () => {
      // The withhold above protects LlmChat's transport replay gate, open only
      // while nothing user-visible was delivered. Once prose reached the
      // caller that gate is shut, so withholding just strands the decided
      // tool call: releasing it flips LlmChat's delivered flags and lets the
      // error-path persistence and the scheduler's repair flow take over.
      //
      // 日本語
      // 上の「保留」は LlmChat の通信リプレイのゲートを守るためのもので、このゲートはユーザーに見える内容が
      // 何も配信されていない間だけ開いている。本文が呼び出し元に届いた時点でゲートは閉じるので、保留しても
      // 決定済みのツール呼び出しが取り残されるだけになる。そこで解放して LlmChat の配信済みフラグを立て、
      // エラー経路の永続化とスケジューラーの修復フローに引き継がせる。
      const { items, first, finish } = await failAfterToolCall({
        text: 'Let me read that file. ',
      });

      expect(items).toEqual([first, finish]); // both ahead of the rejection （どちらも reject より先に届く）
      expect(mockErrorHandler.handle).toHaveBeenCalledTimes(1);
    });

    it('withholds a parked functionCall finish when only thought content was delivered', async () => {
      // The delivered-content flag mirrors LlmChat's, which excludes thought
      // parts: a thought-only prefix persists nothing on the error path and
      // leaves the replay gate open, so the tool-call finish stays withheld.
      //
      // 日本語
      // 「本文配信済み」フラグは LlmChat のものと揃えてあり、思考（thought）の part は除外する。思考だけの前置きは
      // エラー経路で何も永続化せずリプレイのゲートを開いたままにするので、ツール呼び出しの finish は保留されたままになる。
      const { items, first } = await failAfterToolCall({
        text: 'Let me plan this out.',
        thought: true,
      });

      expect(items).toEqual([first]);
      expect(mockErrorHandler.handle).toHaveBeenCalledTimes(1);
    });

    it('releases a parked functionCall finish on a continuation attempt even when only thought content was delivered', async () => {
      // As above, but on a transport-continuation attempt. The replay gate is
      // turn-scoped (LlmChat's transportContinuationText) and already shut by
      // the accumulated prefix, which a fresh stream's own yields cannot
      // show; the delivered-content flag is seeded from the continuation
      // marker, so the decided tool call is released rather than parked into
      // another prose continuation.
      //
      // 日本語
      // 上と同じだが、通信の継続（transport continuation）の試行中である場合。リプレイのゲートはターン単位
      // （LlmChat の transportContinuationText）であり、蓄積済みの前置きによって既に閉じているが、新しいストリーム
      // 自身の yield からはそれが分からない。「本文配信済み」フラグは継続マーカーから初期化されるので、
      // 決定済みのツール呼び出しは、さらなる本文の継続へ保留されずに解放される。
      const { items, first, finish } = await failAfterToolCall(
        { text: 'Let me plan this out.', thought: true },
        { ...userRequest(), continuationInFlight: true },
      );

      expect(items).toEqual([first, finish]);
      expect(mockErrorHandler.handle).toHaveBeenCalledTimes(1);
    });

    it('does not re-deliver a Stage 2d finish when the consumer throws into the generator', async () => {
      // Stage 2d yields the parked finish and suspends there. A consumer
      // throwing into the generator then lands in the error-path flush, which
      // re-tests `finishYielded`: had Stage 2d not set it, the same response
      // would be delivered (and persisted) twice. Latent, not live — the two
      // `.throw()` sites in this chain only forward one
      // (`llm-content-generator.ts`, `loggingContentGenerator.ts`) and a
      // `for await` consumer abandons through `.return()` — so this pins the
      // invariant for the first caller that does throw.
      //
      // 日本語
      // Stage 2d は保留中の finish を yield してそこで一時停止する。その後、利用者がジェネレーターに例外を投げ込むと
      // エラー経路の flush に入り、`finishYielded` を再確認する。Stage 2d がこれを立てていなければ、同じレスポンスが
      // 2 回配信（および永続化）されてしまう。これは潜在的な問題であり現時点では発生しない — この呼び出しチェーンの
      // 2 か所の `.throw()`（`llm-content-generator.ts`、`loggingContentGenerator.ts`）は受け取った例外を転送するだけで、
      // `for await` の利用者は `.return()` で離脱する — ので、実際に throw する最初の呼び出し元のために不変条件を固定しておく。
      const finish = finishOf([{ text: 'a complete answer' }]);
      convertChunksTo(finish);

      const gen = await streamFrom(streamOf(chunkOf({}, 'stop')));

      expect((await gen.next()).value).toBe(finish);
      // The throw propagates instead of resolving with the same response.
      // 同じレスポンスで解決されるのではなく、throw が伝播する。
      await expect(throwInto(gen)).rejects.toThrow(CONSUMER_THREW);
      expect(mockErrorHandler.handle).toHaveBeenCalledTimes(1);
    });

    it('does not re-deliver an in-loop merged finish when the consumer throws into the generator', async () => {
      // The other yield of a parked finish: a chunk arriving after it is
      // merged in and yielded in-loop, so the flag must be raised before
      // suspending there too.
      //
      // 日本語
      // 保留中の finish を yield するもう 1 つの箇所: その後に届いたチャンクは結合されてループ内で yield されるので、
      // そこで一時停止する前にもフラグを立てておかなければならない。
      const finish = finishOf([{ text: 'a complete answer' }]);
      convertChunksTo(finish, responseWith({ usageMetadata: usage(3, 5, 8) }));

      const gen = await streamFrom(streamOf(chunkOf({}, 'stop'), chunkOf()));

      const first = await gen.next();
      // The merge keeps the parked candidates and carries the late usage.
      // 結合では保留中の candidates を保ちつつ、遅れて届いた usage を載せる。
      expect(first.value?.candidates).toBe(finish.candidates);
      expect(first.value?.usageMetadata?.totalTokenCount).toBe(8);
      await expect(throwInto(gen)).rejects.toThrow(CONSUMER_THREW);
      expect(mockErrorHandler.handle).toHaveBeenCalledTimes(1);
    });

    it('releases a parked tool call when the held-parts flush delivered the content', async () => {
      // The unclosed-thinking-tag flush yields the held parts. Non-thought
      // content there makes LlmChat count the chunk as delivered and shut its
      // replay gate, so `contentYielded` must agree at this yield site too —
      // else the error-path flush withholds a tool call no recovery arm can
      // pick up. Thought-only held parts keep it false (the sibling below).
      //
      // 日本語
      // 閉じられていない思考タグの flush は保持していた parts を yield する。そこに思考でない本文があれば、LlmChat は
      // そのチャンクを配信済みと数えてリプレイのゲートを閉じるので、この yield 箇所でも `contentYielded` を一致させる
      // 必要がある — さもないと、エラー経路の flush がどの回復分岐も拾えないツール呼び出しを保留してしまう。
      // 思考だけの保持 parts の場合は false のまま（下の兄弟テスト）。
      const finish = finishOf([fnCall('read_file')]);
      // A whitespace-only candidate with no closing tag takes the flush
      // branch; the parts it holds are plain content, not reasoning.
      //
      // 日本語
      // 閉じタグの無い空白だけの候補は flush の分岐に進む。それが保持する parts は推論ではなく通常の本文である。
      convertChunksSetting(
        heldParts({ text: 'Let me read that file. ' }),
        finish,
      );

      const gen = await streamFrom(streamOf(chunkOf({ content: ' ' })));

      expect((await gen.next()).value?.candidates?.[0]?.content?.parts).toEqual(
        [{ text: 'Let me read that file. ' }],
      );
      expect((await throwInto(gen)).value).toBe(finish);
    });

    it('keeps a parked tool call withheld when the held-parts flush delivered only thought', async () => {
      // The other end: thought-marked held parts do not count as delivered,
      // so the replay gate is open and withholding still buys its recovery;
      // setting the flag unconditionally would strand the call.
      //
      // 日本語
      // 反対側のケース: 思考として印の付いた保持 parts は配信済みとは数えないので、リプレイのゲートは開いており、
      // 保留することで回復の余地が残る。フラグを無条件に立てると、そのツール呼び出しが取り残されてしまう。
      convertChunksSetting(
        heldParts({ thought: true, text: 'reasoning' }),
        finishOf([fnCall('read_file')]),
      );

      const gen = await streamFrom(streamOf(chunkOf({ content: ' ' })));

      expect((await gen.next()).value?.candidates?.[0]?.content?.parts).toEqual(
        [{ thought: true, text: 'reasoning' }],
      );
      // Nothing user-visible was delivered: the finish stays parked and the
      // throw propagates.
      //
      // 日本語
      // ユーザーに見える内容は何も配信されていない: finish は保留されたままで、throw が伝播する。
      await expect(throwInto(gen)).rejects.toThrow(CONSUMER_THREW);
    });

    it('does not flush a parked tool-call finish into a cancelled turn', async () => {
      // R17-2. The flush synthesises a delivery on the error path, so it needs
      // the abort guard every other synthesis branch in this catch has (the
      // PROTOCOL_TAG_LEAK throw spells it
      // `request.config?.abortSignal?.aborted !== true`). Without it a user
      // cancellation hands LlmChat a parked functionCall it never showed, and
      // cancellation persistence writes a model[functionCall] turn (history
      // and JSONL) for a call never dispatched in a cancelled turn. Guarded on
      // the signal, not the error's identity: `isAbortError` is not imported
      // there and two branches of one catch must agree on "aborted".
      //
      // 日本語
      // R17-2（レビュー指摘）。flush はエラー経路で配信を合成するので、この catch 内の他の合成分岐すべてが持つ中断ガードが
      // 必要である（PROTOCOL_TAG_LEAK の throw では `request.config?.abortSignal?.aborted !== true` と書かれている）。
      // これが無いと、ユーザーのキャンセル時に、表示されていない保留中の functionCall が LlmChat に渡され、
      // キャンセル時の永続化処理が、キャンセルされたターンで一度も実行されていない呼び出しの model[functionCall]
      // ターンを（履歴と JSONL に）書き込んでしまう。判定はエラーの種類ではなくシグナルに基づく:
      // そこでは `isAbortError` が import されておらず、同じ catch の 2 つの分岐で「中断された」の判断を一致させる必要があるため。
      const abortController = new AbortController();
      const abortError = new Error('Aborted');
      abortError.name = 'AbortError';
      const mockStream = {
        async *[Symbol.asyncIterator]() {
          yield chunkOf({ content: 'Let me read that file. ' });
          yield chunkOf({}, 'tool_calls');
          // The usage tail never arrives: the user pressed Esc first.
          // 末尾の usage は届かない: その前にユーザーが Esc を押した。
          abortController.abort();
          throw abortError;
        },
      };
      const prose = responseOf([{ text: 'Let me read that file. ' }]);
      convertChunksTo(prose, finishOf([fnCall('read_file')]));

      const { items, error } = await settle(
        await streamFrom(mockStream, abortable(abortController.signal)),
      );

      // The prose the caller was shown survives; the parked call does not.
      // 呼び出し元に表示された本文は残り、保留中の呼び出しは残らない。
      expect(items).toEqual([prose]);
      expect(
        items.some((response) =>
          response.candidates?.some((candidate) =>
            candidate.content?.parts?.some((part) => part.functionCall),
          ),
        ),
      ).toBe(false);
      expect(error).toBe(abortError);
    });
  });

  // 【補足】JSON モード（responseMimeType: 'application/json'）のとき送る response_format の判定。
  // カスタムの OpenAI 互換エンドポイントでは付けず、公式エンドポイントでは json_object、
  // スキーマが完全なら json_schema を使う。不完全なスキーマ（required が部分的、型の無いプロパティ）なら
  // json_object にフォールバックする。private メソッドは pipeline['buildResponseFormat'] のように
  // ブラケット記法で呼んでいる（TypeScript の private はコンパイル時だけの制約なので実行時には呼べる）。
  describe('buildResponseFormat endpoint gate', () => {
    /** response_format for a JSON-mode request with `responseJsonSchema`. （`responseJsonSchema` を持つ JSON モードリクエストに対する response_format。） */
    const formatFor = (responseJsonSchema?: Record<string, unknown>) =>
      pipeline['buildResponseFormat']({
        model: 'test-model',
        contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
        config: {
          responseMimeType: 'application/json',
          ...(responseJsonSchema ? { responseJsonSchema } : {}),
        },
      }).response_format;

    it('omits response_format on custom OpenAI-compatible endpoints', () => {
      mockContentGeneratorConfig.baseUrl = 'https://api.custom-provider.com/v1';
      expect(formatFor()).toBeUndefined();
    });

    it('keeps json_object response_format on the official endpoint', () => {
      expect(formatFor()).toEqual({ type: 'json_object' });
    });

    it('falls back to json_object when required is partial', () => {
      const format = formatFor({
        type: 'object',
        properties: { ok: { type: 'boolean' }, note: { type: 'string' } },
        required: ['ok'],
      });
      expect(format).toEqual({ type: 'json_object' });
    });

    it('falls back to json_object when a property lacks a type', () => {
      const format = formatFor({
        type: 'object',
        properties: { ok: {} },
        required: ['ok'],
      });
      expect(format).toEqual({ type: 'json_object' });
    });
  });

  // 【補足】送信ボディの組み立て（サンプリングパラメータ、JSON モード、プロンプトキャッシュのキー、
  // 出力予算のクランプ、切り詰め判定用の出力予算の記録など）を検証するテスト群。
  describe('buildRequest', () => {
    it('should build request with sampling parameters', async () => {
      const { messages } = await executeOk(
        userRequest('test-model', {
          temperature: 0.8,
          topP: 0.7,
          maxOutputTokens: 500,
        }),
      );

      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'test-model',
          messages,
          // Config values: request overrides are not applied for these two.
          // 設定値が使われる: この 2 つにはリクエスト側の上書きは適用されない。
          temperature: 0.7,
          top_p: 0.9,
          // min(config 1000, request 500): the smaller wins so the window
          // clamp survives samplingParams passthrough.
          //
          // 日本語
          // min(設定の 1000, リクエストの 500): 小さい方が採用されるので、コンテキストウィンドウに基づくクランプは
          // samplingParams の素通しがあっても維持される。
          max_tokens: 500,
        }),
        expect.objectContaining({ signal: undefined }),
      );
    });

    it('should use config sampling parameters when request parameters are not provided', async () => {
      await executeOk();

      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({
          temperature: 0.7,
          top_p: 0.9,
          max_tokens: 1000,
        }),
        expect.objectContaining({ signal: undefined }),
      );
    });

    // 【補足】JSON モードの response_format は、プロバイダーの buildRequest（拡張処理）に渡る前に設定されることを確認する。
    it('should map JSON mode before provider enhancement', async () => {
      (mockProvider.buildRequest as Mock).mockImplementation(
        (req: OpenAI.Chat.ChatCompletionCreateParams, promptId: string) => ({
          ...req,
          metadata: { promptId },
        }),
      );
      const { messages } = await executeOk(
        userRequest('test-model', { responseMimeType: 'application/json' }),
      );

      expect(mockProvider.buildRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'test-model',
          messages,
          response_format: { type: 'json_object' },
        }),
        'test-prompt-id',
        0,
      );
      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: { promptId: 'test-prompt-id' } }),
        expect.objectContaining({ signal: undefined }),
      );
    });

    const verdictSchema = () => ({
      type: 'object',
      properties: { verdict: { type: 'string' } },
      required: ['verdict'],
      additionalProperties: false,
    });
    it.each(
      titled({
        'uses json_schema when a response schema is present': {
          config: { responseJsonSchema: verdictSchema() },
          schema: verdictSchema(),
        },
        'normalizes responseJsonSchema before strict OpenAI output': {
          config: {
            responseJsonSchema: {
              type: 'object',
              properties: { verdict: { type: 'string', minLength: 1 } },
              required: ['verdict'],
            },
          },
          schema: verdictSchema(),
        },
        'uses json_schema for compatible Gemini responseSchema configs': {
          config: {
            responseSchema: {
              type: 'OBJECT',
              properties: { ok: { type: 'BOOLEAN' } },
              required: ['ok'],
              additionalProperties: false,
            },
          },
          schema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
            additionalProperties: false,
          },
        },
      }),
    )('%s', async (_title, { config, schema }) => {
      await executeOk(
        userRequest('test-model', {
          responseMimeType: 'application/json',
          ...config,
        } as GenerateContentParameters['config']),
      );

      expect(mockProvider.buildRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'response', schema, strict: true },
          },
        }),
        'test-prompt-id',
        0,
      );
    });

    const OPENAI_URL = 'https://api.openai.com/v1';

    /** Rebuilds the pipeline for `model` at `baseUrl` in session-123. （`baseUrl` 上の `model` 向けに、セッション session-123 のパイプラインを作り直す。） */
    function sessionPipeline(baseUrl: string | undefined, model: string) {
      mockContentGeneratorConfig.baseUrl = baseUrl;
      mockContentGeneratorConfig.model = model;
      mockCliConfig = {
        getSessionId: vi.fn().mockReturnValue('session-123'),
      } as unknown as Config;
      mockConfig.cliConfig = mockCliConfig;
      pipeline = new ContentGenerationPipeline(mockConfig);
    }

    /**
     * Executes a GPT-5.6 request that opts into prompt-cache sharing on a
     * session pipeline at `baseUrl`, with a compression-shaped history
     * (stable prefix plus a directive); returns the SDK body.
     *
     * 日本語
     * `baseUrl` のセッションパイプライン上で、プロンプトキャッシュ共有（promptCacheSharing）を選択した GPT-5.6 の
     * リクエストを、圧縮処理の形の履歴（安定したプレフィックス + 指示）で実行し、SDK に渡ったボディを返す。
     */
    async function executeSharing(baseUrl: string | undefined) {
      sessionPipeline(baseUrl, 'gpt-5.6');
      const { messages } = await executeOk(
        { ...userRequest('gpt-5.6'), promptCacheSharing: true },
        'prompt-id',
        [
          { role: 'system', content: 'system' },
          { role: 'user', content: 'main request' },
          { role: 'assistant', content: 'main response' },
          { role: 'user', content: 'compression directive' },
        ],
      );
      return { sent: sentBody(), messages };
    }

    // 【補足】以下は公式 OpenAI のプロンプトキャッシュ用フィールド（セッション単位のキャッシュキー等）のテスト。
    // サブエージェントごとにキーを分けること、フォーク（fork）したエージェントはセッションのキーを引き継ぐこと、
    // キャッシュ制御が無効な場合やサードパーティのエンドポイント・baseUrl 未設定では付けないことを確認する。
    it('adds an official OpenAI session cache key to regular requests', async () => {
      sessionPipeline(OPENAI_URL, 'gpt-5.5');

      const { messages } = await executeOk(userRequest('gpt-5.5'), 'prompt-id');

      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt_cache_key: 'qwen-code:session-123',
          messages,
        }),
        expect.anything(),
      );
    });

    it('partitions official OpenAI cache keys for concurrent subagents', async () => {
      sessionPipeline(OPENAI_URL, 'gpt-5.6');

      await runWithAgentContext('Explore-a1b2c3d4', () =>
        executeOk(userRequest('gpt-5.6'), 'prompt-id'),
      );

      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt_cache_key: 'qwen-code:session-123:Explore-a1b2c3d4',
        }),
        expect.anything(),
      );
    });

    it('preserves the session cache key for forked agents', async () => {
      sessionPipeline(OPENAI_URL, 'gpt-5.6');

      await runInForkContext(() =>
        runWithAgentContext('fork-a1b2c3d4', () =>
          executeOk(userRequest('gpt-5.6'), 'prompt-id'),
        ),
      );

      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({ prompt_cache_key: 'qwen-code:session-123' }),
        expect.anything(),
      );
    });

    it('does not add explicit cache fields to regular GPT-5.6 requests', async () => {
      sessionPipeline(OPENAI_URL, 'gpt-5.6');
      const { messages } = await executeOk(
        userRequest('gpt-5.6'),
        'prompt-id',
        [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'First question' },
          { role: 'assistant', content: 'First answer' },
          { role: 'user', content: 'Follow-up question' },
        ],
      );

      const sent = sentBody();
      expect(sent.prompt_cache_key).toBe('qwen-code:session-123');
      expect(sent.prompt_cache_options).toBeUndefined();
      expect(sent.messages).toEqual(messages);
    });

    it('does not add official OpenAI cache fields when cache control is disabled', async () => {
      mockContentGeneratorConfig.enableCacheControl = false;
      const { sent } = await executeSharing(OPENAI_URL);

      expect(sent['prompt_cache_key']).toBeUndefined();
      expect(sent['prompt_cache_options']).toBeUndefined();
    });

    it('does not add official OpenAI cache fields to third-party compatible endpoints', async () => {
      const { sent, messages } = await executeSharing(
        'https://api.deepseek.com/v1',
      );

      expect(sent.prompt_cache_key).toBeUndefined();
      expect(sent.prompt_cache_options).toBeUndefined();
      expect(sent.messages).toEqual(messages);
    });

    it('marks the stable official OpenAI prefix for GPT-5.6 compression', async () => {
      const { sent } = await executeSharing(OPENAI_URL);

      expect(sent.prompt_cache_key).toBe('qwen-code:session-123');
      expect(sent.prompt_cache_options).toEqual({ mode: 'explicit' });
      expect(sent.messages[1]?.content).toEqual([
        {
          type: 'text',
          text: 'main request',
          prompt_cache_breakpoint: { mode: 'explicit' },
        },
      ]);
      expect(sent.messages.at(-1)?.content).toBe('compression directive');
    });

    it('does not add official OpenAI cache fields when baseUrl is unset', async () => {
      const { sent } = await executeSharing(undefined);

      expect(sent.prompt_cache_key).toBeUndefined();
      expect(sent.prompt_cache_options).toBeUndefined();
      expect(sent.messages[1]?.content).toBe('main request');
    });

    /** Executes with `samplingParams` configured; returns the SDK body. （`samplingParams` を設定して実行し、SDK に渡ったボディを返す。） */
    async function executeWithSampling(
      samplingParams: Record<string, unknown> | undefined,
      config: GenerateContentParameters['config'],
    ) {
      mockContentGeneratorConfig.samplingParams =
        samplingParams as ContentGeneratorConfig['samplingParams'];
      pipeline = new ContentGenerationPipeline(mockConfig);
      await executeOk(userRequest('test-model', config), 'prompt-id', []);
      return sentBody();
    }

    it('should pass arbitrary samplingParams keys through verbatim when the window has room (e.g. max_completion_tokens for GPT-5)', async () => {
      // samplingParams is the source of truth, so its untyped GPT-5 /
      // o-series keys all reach the wire; maxOutputTokens (32000) leaves room
      // above max_completion_tokens (4096), so nothing is clamped.
      //
      // 日本語
      // samplingParams が正（source of truth）なので、型定義に無い GPT-5 / o シリーズ用のキーもすべてワイヤーに届く。
      // maxOutputTokens（32000）は max_completion_tokens（4096）より余裕があるので、何もクランプされない。
      const call = await executeWithSampling(
        {
          max_completion_tokens: 4096,
          reasoning_effort: 'medium',
          verbosity: 'low',
        },
        { maxOutputTokens: 32000 },
      );

      expect(call).toMatchObject({
        max_completion_tokens: 4096,
        reasoning_effort: 'medium',
        verbosity: 'low',
      });
      // No synthesized max_tokens: it would double-specify the budget, and
      // o-series rejects the pair.
      //
      // 日本語
      // max_tokens は合成しない: 出力予算を二重に指定することになり、o シリーズはこの組み合わせを拒否する。
      expect(call).not.toHaveProperty('max_tokens');
    });

    // 【補足】実際に送った出力予算（max_tokens 等）がリクエストコンテキストの maxOutputTokens に記録されることを確認する。
    // converter はこの値と実際の出力トークン数を比べて、ツール呼び出しの JSON が途中で切れた原因が
    // 出力上限（max_tokens）によるものかを裏付ける（corroboration）。
    describe('wire output budget recorded for truncation corroboration', () => {
      // The converter may only attribute incomplete tool-call JSON to
      // max_tokens after checking it against the budget that actually went out
      // on the wire, and getWireOutputBudget has exactly one caller — nothing
      // downstream can recover the value if this capture regresses.
      // converter.test.ts pins the reading half; these pin the writing half.
      //
      // 日本語
      // converter は、不完全なツール呼び出しの JSON を max_tokens のせいだと判断する前に、実際にワイヤーで送られた
      // 予算と照合しなければならない。getWireOutputBudget の呼び出し元は 1 か所しかなく、このキャプチャが壊れると
      // 下流でこの値を取り戻す手段は無い。読み取り側は converter.test.ts が、書き込み側はこれらのテストが固定する。
      async function captureContext(request: GenerateContentParameters) {
        const seen: Array<{ maxOutputTokens?: number }> = [];
        (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
        (mockConverter.convertOpenAIChunkToLlm as Mock).mockImplementation(
          (_chunk: unknown, ctx: { maxOutputTokens?: number }) => {
            seen.push(ctx);
            const response = new GenerateContentResponse();
            response.candidates = [
              {
                content: { parts: [{ text: 'hi' }], role: 'model' },
                finishReason: FinishReason.STOP,
              },
            ];
            return response;
          },
        );
        (mockClient.chat.completions.create as Mock).mockResolvedValue({
          async *[Symbol.asyncIterator]() {
            yield {
              id: 'chunk-1',
              choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }],
            } as OpenAI.Chat.ChatCompletionChunk;
          },
        });

        const generator = await pipeline.executeStream(request, 'prompt-id');
        const iterator = generator[Symbol.asyncIterator]();
        let step = await iterator.next();
        while (!step.done) {
          step = await iterator.next();
        }

        const sent = (mockClient.chat.completions.create as Mock).mock
          .calls[0][0] as Record<string, unknown>;
        expect(seen.length).toBeGreaterThan(0);
        return { ctx: seen[0], sent };
      }

      it('records a budget sent as max_tokens', async () => {
        mockContentGeneratorConfig.samplingParams = undefined;
        pipeline = new ContentGenerationPipeline(mockConfig);

        const { ctx, sent } = await captureContext({
          model: 'test-model',
          contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
          config: { maxOutputTokens: 8192 },
        });

        expect(sent['max_tokens']).toBe(8192);
        expect(ctx.maxOutputTokens).toBe(8192);
      });

      it.each(['max_completion_tokens', 'max_new_tokens'])(
        'records a budget that travels only under the provider key %s',
        async (key) => {
          // The shape this file already builds for GPT-5 / o-series: no
          // max_tokens is synthesized, so the whole corroboration depends on
          // the PROVIDER_OUTPUT_BUDGET_KEYS fallback in getWireOutputBudget.
          // maxOutputTokens (32000) leaves room above 4096, so nothing clamps.
          //
          // 日本語
          // このファイルで既に GPT-5 / o シリーズ向けに組み立てている形: max_tokens は合成されないので、裏付けは
          // 全面的に getWireOutputBudget の PROVIDER_OUTPUT_BUDGET_KEYS へのフォールバックに依存する。
          // maxOutputTokens（32000）は 4096 より余裕があるので、何もクランプされない。
          mockContentGeneratorConfig.samplingParams = {
            [key]: 4096,
          } as ContentGeneratorConfig['samplingParams'];
          pipeline = new ContentGenerationPipeline(mockConfig);

          const { ctx, sent } = await captureContext({
            model: 'test-model',
            contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
            config: { maxOutputTokens: 32000 },
          });

          expect(sent).not.toHaveProperty('max_tokens');
          expect(sent[key]).toBe(4096);
          expect(ctx.maxOutputTokens).toBe(4096);
        },
      );

      it('leaves the budget undefined when the request caps output by neither', async () => {
        // Undefined is the honest answer: the corroboration then stays
        // inconclusive and keeps the legacy inference rather than inventing a
        // ceiling to compare against.
        //
        // 日本語
        // undefined が正直な答えである: その場合、裏付けは結論が出ないままとなり、比較対象の上限をでっち上げるのではなく、
        // 従来の推論が維持される。
        mockContentGeneratorConfig.samplingParams = {};
        pipeline = new ContentGenerationPipeline(mockConfig);

        const { ctx, sent } = await captureContext({
          model: 'test-model',
          contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
        });

        expect(sent).not.toHaveProperty('max_tokens');
        expect(ctx.maxOutputTokens).toBeUndefined();
      });
    });

    // 【補足】converter が「ツール呼び出し引数の JSON が不完全なので finish_reason を stop → length（MAX_TOKENS）に
    // 書き換える」と仮決定（保留中の上書き）した場合に、パイプラインが後から届く usage で確定させる処理のテスト。
    // 出力トークン数が予算より明らかに少なければ上書きを取り消し（STOP に戻す）、予算に達していれば維持する。
    describe('parked truncation override settlement', () => {
      // QwenLM/qwen-code#12970. The pipeline requests
      // stream_options.include_usage, and under that convention the chunk
      // carrying finish_reason reports no usage — the totals arrive on a later
      // `choices: []` chunk. handleChunkMerging parks the finish response
      // until then, which makes the merge the first point the rewrite can be
      // corroborated, and it happens before the yield, so a consumer never
      // observes the unsettled reason.
      //
      // 日本語
      // QwenLM/qwen-code#12970。パイプラインは stream_options.include_usage を要求しており、この慣習の下では
      // finish_reason を含むチャンクは usage を報告せず、合計は後続の `choices: []` のチャンクで届く。
      // handleChunkMerging はそれまで finish のレスポンスを保留するので、結合の時点が書き換えを裏付けられる
      // 最初の機会になる。しかもそれは yield より前に行われるので、利用者が未確定の reason を目にすることはない。
      function arrangeReferenceStream(opts: {
        trailingCompletionTokens?: number;
        /** Emit the repaired call in the parked finish response, as the real
         * converter does, so the settle path has parts to mark. （本物の converter と同様に、保留中の finish レスポンスに修復済みの呼び出しを含め、確定処理が印を付ける parts を持たせる。） */
        withRepairedToolCall?: boolean;
      }) {
        const argsChunk = {
          id: 'chunk-args',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'read_file',
                      arguments:
                        '{"file_path": "/tmp/ad01.yml", "limit": {"file_path": "/tmp/node01.yml", "limit": null}',
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        } as unknown as OpenAI.Chat.ChatCompletionChunk;
        const finishChunk = {
          id: 'chunk-finish',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        } as unknown as OpenAI.Chat.ChatCompletionChunk;
        const completionTokens = opts.trailingCompletionTokens;
        const usageChunk = {
          id: 'chunk-usage',
          choices: [],
          usage: {
            prompt_tokens: 252811,
            completion_tokens: completionTokens,
            total_tokens: 252811 + (completionTokens ?? 0),
          },
        } as unknown as OpenAI.Chat.ChatCompletionChunk;

        const finishResponse = new GenerateContentResponse();
        finishResponse.candidates = [
          {
            content: {
              parts: opts.withRepairedToolCall
                ? [
                    {
                      functionCall: {
                        id: 'call_1',
                        name: 'read_file',
                        args: {
                          file_path: '/tmp/ad01.yml',
                          limit: { file_path: '/tmp/node01.yml', limit: null },
                        },
                      },
                    },
                  ]
                : [],
              role: 'model',
            },
            finishReason: FinishReason.MAX_TOKENS,
          },
        ];
        const trailingResponse = new GenerateContentResponse();
        trailingResponse.candidates = [];
        trailingResponse.usageMetadata = {
          promptTokenCount: 252811,
          candidatesTokenCount: completionTokens ?? 0,
          totalTokenCount: 252811 + (completionTokens ?? 0),
        };
        setGenAiUsageProvenance(trailingResponse.usageMetadata, {
          cachedInputTokensReported: false,
        });

        // The real converter emits nothing yieldable for a partial argument
        // bag, rewrites stop -> length on the incomplete JSON, and parks the
        // provider's own reason when that chunk carried no usable usage.
        // converter.test.ts pins the real implementation's side of this
        // contract; these cases pin the pipeline's.
        //
        // 日本語
        // 本物の converter は、部分的な引数の束に対しては yield できるものを何も出さず、不完全な JSON について
        // stop -> length に書き換え、そのチャンクに使える usage が無ければプロバイダー本来の reason を保留する。
        // この契約のうち本物の実装側は converter.test.ts が、パイプライン側はこれらのケースが固定する。
        (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
        (mockConverter.convertOpenAIChunkToLlm as Mock).mockImplementation(
          (
            chunk: unknown,
            ctx: {
              pendingTruncationOverride?: { finishReason: FinishReason };
            },
          ) => {
            if (chunk === finishChunk) {
              ctx.pendingTruncationOverride = {
                finishReason: FinishReason.STOP,
              };
              return finishResponse;
            }
            if (chunk === usageChunk) {
              return trailingResponse;
            }
            const empty = new GenerateContentResponse();
            empty.candidates = [];
            return empty;
          },
        );
        (mockClient.chat.completions.create as Mock).mockResolvedValue({
          async *[Symbol.asyncIterator]() {
            yield argsChunk;
            yield finishChunk;
            if (completionTokens !== undefined) {
              yield usageChunk;
            }
          },
        });
      }

      async function yieldedFinishReason() {
        mockContentGeneratorConfig.samplingParams = undefined;
        pipeline = new ContentGenerationPipeline(mockConfig);
        const generator = await pipeline.executeStream(
          {
            model: 'test-model',
            contents: [{ parts: [{ text: 'Hello' }], role: 'user' }],
            config: { maxOutputTokens: 8192 },
          },
          'prompt-id',
        );
        const first = await generator[Symbol.asyncIterator]().next();
        if (first.done) {
          throw new Error('Expected the merged finish response.');
        }
        return first.value;
      }

      it('downgrades the override once trailing usage disproves truncation', async () => {
        arrangeReferenceStream({ trailingCompletionTokens: 185 });

        const response = await yieldedFinishReason();

        // 185 against an 8192 budget is not a token-limit cut, so the fused
        // read_file bag from #12970 must reach the scheduler as a plain schema
        // validation failure instead of carrying the max_tokens note.
        //
        // 日本語
        // 8192 の予算に対して 185 トークンはトークン上限による切断ではないので、#12970 の結合された read_file の
        // 引数の束は、max_tokens の注記を伴わず、通常のスキーマ検証エラーとしてスケジューラーに届かなければならない。
        expect(response.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
        expect(response.usageMetadata?.candidatesTokenCount).toBe(185);
      });

      // The settle path withdraws the diagnosis after the parts already exist,
      // so it has to carry the guard's key over itself — otherwise the delayed
      // disproof silently lets a repaired partial write_file execute.
      //
      // 日本語
      // 確定処理は parts が既に存在した後で診断を取り下げるので、ガードのキー（不完全な引数の印）を自分で
      // 引き継がなければならない — さもないと、遅れて届いた反証によって、修復された不完全な write_file が黙って実行されてしまう。
      it('keeps the incomplete-arguments mark when the settle downgrades the override', async () => {
        arrangeReferenceStream({
          trailingCompletionTokens: 185,
          withRepairedToolCall: true,
        });

        const response = await yieldedFinishReason();

        expect(response.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
        const fnCall = response.candidates?.[0]?.content?.parts?.find(
          (part) => part.functionCall,
        )?.functionCall;
        expect(fnCall?.name).toBe('read_file');
        expect(toolCallArgumentsWereIncomplete(fnCall!)).toBe(true);
      });

      it('keeps the override when trailing usage corroborates truncation', async () => {
        arrangeReferenceStream({ trailingCompletionTokens: 8192 });

        const response = await yieldedFinishReason();

        // #4964 must not regress: the delayed totals can just as well confirm
        // the cut, and then the rewrite stands.
        //
        // 日本語
        // #4964 を後退させてはならない: 遅れて届く合計値が切断を裏付けることも同様にあり、その場合は書き換えが維持される。
        expect(response.candidates?.[0]?.finishReason).toBe(
          FinishReason.MAX_TOKENS,
        );
        expect(response.usageMetadata?.candidatesTokenCount).toBe(8192);
      });

      it('keeps the override when no trailing usage chunk ever arrives', async () => {
        arrangeReferenceStream({});

        const response = await yieldedFinishReason();

        // Stage 2d releases the parked finish at end of stream. With no totals
        // the verdict stays inconclusive, so the conservative inference and
        // the #4964 recovery are preserved rather than cleared on a guess.
        //
        // 日本語
        // Stage 2d はストリームの終わりに保留中の finish を解放する。合計値が無いので判定は結論が出ないままとなり、
        // 推測で取り消すのではなく、保守的な推論と #4964 の回復処理が維持される。
        expect(response.candidates?.[0]?.finishReason).toBe(
          FinishReason.MAX_TOKENS,
        );
        expect(response.usageMetadata).toBeUndefined();
      });
    });

    it('should clamp a provider output-budget key to the window without injecting max_tokens', async () => {
      // max_completion_tokens (200000) exceeds the window's room
      // (maxOutputTokens 50000): it is clamped in place so
      // `prompt + output ≤ window` holds, with NO max_tokens injected
      // (o-series rejects both keys together).
      //
      // 日本語
      // max_completion_tokens（200000）はウィンドウの余裕（maxOutputTokens 50000）を超えるので、
      // `prompt + output ≤ window` が成り立つようにその場でクランプされ、max_tokens は一切注入されない
      // （o シリーズは両方のキーを同時に受け付けない）。
      const call = await executeWithSampling(
        { max_completion_tokens: 200000, reasoning_effort: 'high' },
        { maxOutputTokens: 50000 },
      );

      expect(call).toMatchObject({
        max_completion_tokens: 50000,
        reasoning_effort: 'high',
      });
      expect(call).not.toHaveProperty('max_tokens');
    });

    it('should clamp a provider output-budget key even when max_tokens is also set', async () => {
      // max_tokens resolves via reconcile (min with the request), but the
      // provider key must not escape unclamped through the spread: backends
      // honoring the larger key would exceed the window.
      //
      // 日本語
      // max_tokens は reconcile（リクエストとの小さい方）で決まるが、プロバイダーのキーがスプレッド経由で
      // クランプされずに漏れてはならない: 大きい方のキーを採用するバックエンドではウィンドウを超えてしまう。
      const call = await executeWithSampling(
        { max_tokens: 50000, max_completion_tokens: 100000 },
        { maxOutputTokens: 40000 },
      );

      expect(call).toMatchObject({
        max_tokens: 40000,
        max_completion_tokens: 40000,
      });
    });

    it('should inject the window-clamped max_tokens when samplingParams omits it and carries no provider output-budget key', async () => {
      // With no output budget in samplingParams, the window clamp
      // (request.config.maxOutputTokens) still reaches the wire as max_tokens:
      // the same `prompt + max_tokens ≤ window` protection as everyone else,
      // matching the Anthropic path.
      //
      // 日本語
      // samplingParams に出力予算が無い場合でも、ウィンドウに基づくクランプ（request.config.maxOutputTokens）は
      // max_tokens としてワイヤーに届く: 他と同じ `prompt + max_tokens ≤ window` の保護であり、Anthropic の経路とも揃っている。
      const call = await executeWithSampling(
        { temperature: 0.7 },
        { maxOutputTokens: 777 },
      );

      expect(call).toMatchObject({ temperature: 0.7, max_tokens: 777 });
    });

    it('should preserve historical default behavior when samplingParams is absent', async () => {
      // Without samplingParams, request.config.maxOutputTokens still falls
      // through to max_tokens, as it always has.
      //
      // 日本語
      // samplingParams が無くても、従来どおり request.config.maxOutputTokens は max_tokens に引き継がれる。
      await executeWithSampling(undefined, {
        temperature: 0.5,
        topP: 0.6,
        maxOutputTokens: 2048,
      });

      expect(createMock()).toHaveBeenCalledWith(
        expect.objectContaining({
          temperature: 0.5,
          top_p: 0.6,
          max_tokens: 2048,
        }),
        expect.objectContaining({ signal: undefined }),
      );
    });
  });

  // 【補足】リクエストコンテキストの生成と、ログ用に元の OpenAI チャンクをすべて収集する処理のテスト。
  // 最初の 2 件はアサーションを持たず、例外なく完走することだけを確認するスモークテスト。
  describe('createRequestContext', () => {
    it('should create context with correct properties for non-streaming request', async () => {
      await executeOk(userRequest(), 'test-prompt-id', []);
    });

    it('should create context with correct properties for streaming request', async () => {
      convertEveryChunkTo(responseOf([{ text: 'Hello' }]));

      await streamed(chunkOf({ content: 'Hello' }, 'stop'));
    });

    it('should collect all OpenAI chunks for logging even when Gemini responses are filtered', async () => {
      const finalResponse = responseOf(
        [fnCall('test_function', { param: 'value' }, 'call_123')],
        { finishReason: FinishReason.STOP, safetyRatings: [] },
      );
      convertChunksTo(
        // The partial tool-call chunks convert to empty responses.
        // 部分的なツール呼び出しのチャンクは空のレスポンスに変換される。
        responseOf([], { safetyRatings: [] }),
        responseOf([], { safetyRatings: [] }),
        finalResponse,
      );

      const responses = await streamed(
        chunkOf({
          tool_calls: [
            {
              index: 0,
              id: 'call_123',
              type: 'function',
              function: { name: 'test_function', arguments: '{"par' },
            },
          ],
        }),
        chunkOf({
          tool_calls: [{ index: 0, function: { arguments: 'am": "value"}' } }],
        }),
        chunkOf({}, 'tool_calls'),
      );

      // Only the final response is yielded; the empty ones are filtered.
      // yield されるのは最後のレスポンスだけで、空のものは除外される。
      expect(responses).toHaveLength(1);
      expect(responses[0]).toBe(finalResponse);
    });
  });

  // 【補足】observeRequestDispatch（../loggingContentGenerator/request-dispatch.ts）へのリクエスト送出通知が、
  // プロバイダーの buildRequest の後、SDK の create() の前に 1 回だけ行われることを、モックの呼び出し順序
  // （invocationCallOrder）で確認する。
  it('reports the request dispatch after building the request and before the SDK call', async () => {
    convertEveryChunkTo(new GenerateContentResponse());
    const onDispatch = vi.fn();

    await observeRequestDispatch(onDispatch, async () => {
      await collect(await streamFrom(streamOf(), userRequest(), 'p'));
    });

    expect(onDispatch).toHaveBeenCalledTimes(1);
    const dispatchOrder = onDispatch.mock.invocationCallOrder[0];
    expect(
      (mockProvider.buildRequest as Mock).mock.invocationCallOrder[0],
    ).toBeLessThan(dispatchOrder);
    expect(dispatchOrder).toBeLessThan(
      createMock().mock.invocationCallOrder[0],
    );
  });

  // 【補足】openaiRequestCaptureContext（AsyncLocalStorage ベースのキャプチャ。./requestCaptureContext.ts）に、
  // プロバイダー拡張後の最終リクエストが渡ることを確認する。AsyncLocalStorage は非同期処理をまたいで
  // 「現在のコンテキスト」を保持する Node.js の仕組みで、Java の ThreadLocal に近い。
  describe('openaiRequestCaptureContext integration', () => {
    /** Runs `fn` under a request capture; resolves with what was captured. （リクエストのキャプチャを有効にして `fn` を実行し、キャプチャされたものを返す。） */
    async function captureDuring(fn: () => Promise<unknown>) {
      let captured: OpenAI.Chat.ChatCompletionCreateParams | undefined;
      await openaiRequestCaptureContext.run((built) => {
        captured = built;
      }, fn);
      return captured;
    }

    it('forwards the provider-enhanced request to the active capture', async () => {
      const { messages } = mockCompletion();
      // Mimics DashScope injecting extra_body and metadata.
      // DashScope が extra_body と metadata を注入する動作を模倣する。
      providerAdds({
        extra_body: { thinking: { type: 'enabled' } },
        metadata: { user_id: 'abc' },
      });

      const captured = await captureDuring(() =>
        pipeline.execute(userRequest(), 'p'),
      );

      expect(captured).toBeDefined();
      // The capture is the very object handed to the SDK.
      // キャプチャされたのは SDK に渡されたまさにそのオブジェクトである。
      expect(createMock()).toHaveBeenCalledWith(captured, expect.anything());
      expect(captured).toEqual(
        expect.objectContaining({
          model: 'test-model',
          messages,
          extra_body: { thinking: { type: 'enabled' } },
          metadata: { user_id: 'abc' },
        }),
      );
    });

    it('captures the streaming request including stream/stream_options', async () => {
      convertEveryChunkTo(new GenerateContentResponse());
      providerAdds({ extra_body: { enable_thinking: true } });

      const captured = await captureDuring(async () => {
        await collect(await streamFrom(streamOf(), userRequest(), 'p'));
      });

      expect(captured).toBeDefined();
      expect(captured).toEqual(
        expect.objectContaining({
          stream: true,
          stream_options: { include_usage: true },
          extra_body: { enable_thinking: true },
        }),
      );
    });

    it('isolates concurrent captures', async () => {
      mockCompletion([]);
      let n = 0;
      (mockProvider.buildRequest as Mock).mockImplementation((req) => ({
        ...req,
        extra_body: { call_index: ++n },
      }));

      const runOne = () =>
        captureDuring(() => pipeline.execute(userRequest(), 'p'));
      const [a, b] = await Promise.all([runOne(), runOne()]);

      expect(a).toBeDefined();
      expect(b).toBeDefined();
      // Each capture got its own object: the outer AsyncLocalStorage stores
      // must not bleed across awaits.
      //
      // 日本語
      // それぞれのキャプチャは自分専用のオブジェクトを受け取った: 外側の AsyncLocalStorage のストアが await をまたいで混ざってはならない。
      const extraOf = (captured: typeof a) =>
        (captured as unknown as { extra_body: { call_index: number } })
          .extra_body;
      expect(extraOf(a)).not.toEqual(extraOf(b));
    });
  });

  // 【補足】ストリームのガードのテスト。2 種類ある:
  //   - 無通信（idle）タイムアウト: チャンクが一定時間届かなければ中断して ETIMEDOUT
  //     （StreamInactivityTimeoutError）を投げる。チャンクが届くたびにタイマーはリセットされる。
  //   - 総寿命（lifetime）上限: チャンクが届き続けても、上流を待った時間の合計が上限を超えたら中断する
  //     （StreamLifetimeExceededError）。少しずつ送り続けてハングする CI の事例（#8597）への対策。
  // 値は設定（streamIdleTimeoutMs / streamMaxLifetimeMs）> 環境変数 > 既定値の順で決まり、0 以下で無効化される。
  // vi.useFakeTimers() で時間を進めて検証する（実時間は待たない）。
  describe('stream inactivity timeout', () => {
    type ChunkResult = IteratorResult<OpenAI.Chat.ChatCompletionChunk>;
    const done = (): ChunkResult => ({ done: true, value: undefined as never });

    // A stream whose `next()` stays pending until the test calls `push()`,
    // `end()` or `error()`: a silent (stalled) stream under fake timers.
    //
    // 日本語
    // テストが `push()`・`end()`・`error()` を呼ぶまで `next()` が保留されたままになるストリーム:
    // フェイクタイマー下での無通信（停止した）ストリームを表す。
    function gatedStream() {
      let pending: {
        resolve: (r: ChunkResult) => void;
        reject: (err: unknown) => void;
      } | null = null;
      const buffered: OpenAI.Chat.ChatCompletionChunk[] = [];
      let ended = false;
      let failure: { error: unknown } | null = null;
      let returned = false;
      const release = () => {
        const waiter = pending;
        pending = null;
        return waiter;
      };
      return {
        push(chunk: OpenAI.Chat.ChatCompletionChunk) {
          if (pending) release()!.resolve({ done: false, value: chunk });
          else buffered.push(chunk);
        },
        error(error: unknown) {
          failure = { error };
          release()?.reject(error);
        },
        end() {
          ended = true;
          release()?.resolve(done());
        },
        wasReturned: () => returned,
        stream: {
          [Symbol.asyncIterator]: () => ({
            next(): Promise<ChunkResult> {
              if (buffered.length)
                return Promise.resolve({
                  done: false,
                  value: buffered.shift()!,
                });
              if (failure) return Promise.reject(failure.error);
              if (ended) return Promise.resolve(done());
              return new Promise((resolve, reject) => {
                pending = { resolve, reject };
              });
            },
            return(): Promise<ChunkResult> {
              returned = ended = true;
              release()?.resolve(done());
              return Promise.resolve(done());
            },
          }),
        },
      };
    }

    const chunk = (text: string) =>
      ({
        id: 'c',
        choices: [{ delta: { content: text } }],
      }) as OpenAI.Chat.ChatCompletionChunk;

    function streamingRequest(signal?: AbortSignal): GenerateContentParameters {
      return {
        model: 'test-model',
        contents: [{ parts: [{ text: 'Hi' }], role: 'user' }],
        ...(signal ? { config: { abortSignal: signal } } : {}),
      } as GenerateContentParameters;
    }

    function buildPipeline(
      streamIdleTimeoutMs?: number,
      streamMaxLifetimeMs?: number,
    ) {
      pipelineWith({
        ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
        ...(streamMaxLifetimeMs !== undefined ? { streamMaxLifetimeMs } : {}),
      });
      return pipeline;
    }

    beforeEach(() => {
      (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue([]);
      (mockConverter.convertOpenAIChunkToLlm as Mock).mockImplementation(() => {
        const r = new GenerateContentResponse();
        r.candidates = [{ content: { parts: [{ text: 'x' }], role: 'model' } }];
        return r;
      });
      // Ignore any ambient QWEN_STREAM_IDLE_TIMEOUT_MS /
      // QWEN_STREAM_MAX_LIFETIME_MS from the dev/CI shell so the default
      // cases are not silently overridden; env cases re-stub them.
      //
      // 日本語
      // 開発環境や CI のシェルに設定された QWEN_STREAM_IDLE_TIMEOUT_MS / QWEN_STREAM_MAX_LIFETIME_MS を無視し、
      // 既定値のケースが気付かないうちに上書きされないようにする。環境変数のケースでは改めてスタブする。
      vi.stubEnv(QWEN_STREAM_IDLE_TIMEOUT_MS_ENV, undefined);
      vi.stubEnv(QWEN_STREAM_MAX_LIFETIME_MS_ENV, undefined);
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    /**
     * Serves a fresh gated stream and starts a request carrying `signal`
     * (none when null) on `buildPipeline`.
     *
     * 日本語
     * 新しいゲート付きストリームを返すようにし、`buildPipeline` で `signal`（null なら無し）を持つリクエストを開始する。
     */
    async function startGated(
      streamIdleTimeoutMs?: number,
      streamMaxLifetimeMs?: number,
      signal: AbortSignal | null = new AbortController().signal,
    ) {
      const gated = gatedStream();
      createMock().mockResolvedValue(gated.stream);
      const p = buildPipeline(streamIdleTimeoutMs, streamMaxLifetimeMs);
      const request = streamingRequest(signal ?? undefined);
      return { gated, gen: await p.executeStream(request, 'id') };
    }

    /**
     * Drains `gen` in the background. The flags record how it ended so far;
     * `done` resolves with the error it rejected with (undefined otherwise).
     *
     * 日本語
     * `gen` をバックグラウンドで読み続ける。フラグはこれまでの終わり方を記録し、`done` は reject されたときの
     * エラー（それ以外は undefined）で解決される。
     */
    function drain(
      gen: AsyncIterable<GenerateContentResponse>,
      into: GenerateContentResponse[] = [],
    ) {
      const run = {
        settled: false,
        completed: false,
        rejected: false,
        error: undefined as unknown,
        done: Promise.resolve(undefined as unknown),
      };
      run.done = collect(gen, into).then(
        () => {
          run.settled = run.completed = true;
          return undefined;
        },
        (e: unknown) => {
          run.settled = run.rejected = true;
          run.error = e;
          return e;
        },
      );
      return run;
    }

    /** `startGated`, then drains the stream in the background. （`startGated` の後、ストリームをバックグラウンドで読み続ける。） */
    async function drainGated(
      idleMs?: number,
      lifetimeMs?: number,
      signal?: AbortSignal | null,
    ) {
      const started = await startGated(idleMs, lifetimeMs, signal);
      return { ...started, run: drain(started.gen) };
    }

    /** Pushes `count` chunks, advancing fake time by `everyMs` after each. （`count` 個のチャンクを push し、各チャンクの後にフェイク時間を `everyMs` 進める。） */
    async function drip(
      gated: ReturnType<typeof gatedStream>,
      count: number,
      everyMs = 500,
    ) {
      for (let i = 0; i < count; i++) {
        gated.push(chunk('x'));
        await vi.advanceTimersByTimeAsync(everyMs);
      }
    }

    /** `run` has not tripped `quietMs` from now, and has `thenMs` later. （`run` が今から `quietMs` の間は発動せず、その `thenMs` 後に発動することを検証する。） */
    async function expectTripsAfter(
      run: ReturnType<typeof drain>,
      quietMs: number,
      thenMs: number,
    ) {
      await vi.advanceTimersByTimeAsync(quietMs);
      expect(run.rejected).toBe(false);
      await vi.advanceTimersByTimeAsync(thenMs);
      await run.done;
      expect(run.rejected).toBe(true);
    }

    /** Awaits `run` and checks it ended on a `maxLifetimeMs` lifetime cap. （`run` を待ち、`maxLifetimeMs` の総寿命上限で終了したことを検証する。） */
    async function expectLifetimeCap(
      run: ReturnType<typeof drain>,
      maxLifetimeMs: number,
    ) {
      const error = await run.done;
      expect(error).toBeInstanceOf(StreamLifetimeExceededError);
      expect((error as StreamLifetimeExceededError).maxLifetimeMs).toBe(
        maxLifetimeMs,
      );
      return error as StreamLifetimeExceededError;
    }

    // 【補足】無通信のまま idle タイムアウトを過ぎると、SDK の接続を中断して ETIMEDOUT エラーを投げることを確認する。
    it('aborts and throws ETIMEDOUT when the stream is silent past the idle timeout', async () => {
      const { gated, run } = await drainGated(1000); // never push/end → silent （push も end もしない → 無通信）
      await vi.advanceTimersByTimeAsync(1000);
      const err = await run.done;
      expect(err).toBeInstanceOf(StreamInactivityTimeoutError);
      expect((err as Error).message).toBe(
        'No stream activity for 1000ms after 0 chunks ' +
          '(stream lifetime: 1000ms). For provider-backed models, ' +
          'increase modelProviders[providerId][].generationConfig.streamIdleTimeoutMs; ' +
          'provider configuration takes precedence, so model.generationConfig is ' +
          'ignored for those models. For runtime models, increase ' +
          'model.generationConfig.streamIdleTimeoutMs. Built-in Qwen OAuth models ' +
          'cannot be overridden via settings. Use QWEN_STREAM_IDLE_TIMEOUT_MS ' +
          'for them or whenever no explicit value is active. ' +
          'Set the active value to 0 to disable it.',
      );
      expect(err).toMatchObject({ code: 'ETIMEDOUT' });
      expect((err as StreamInactivityTimeoutError).chunksReceived).toBe(0);
      expect((err as StreamInactivityTimeoutError).streamLifetimeMs).toBe(1000);
      expect(gated.wasReturned()).toBe(true);
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
    });

    it('includes settings and environment override hints in timeout errors', async () => {
      const { run } = await drainGated(1000); // never push/end → silent （push も end もしない → 無通信）
      await vi.advanceTimersByTimeAsync(1000);
      const err = await run.done;
      expect(err).toBeInstanceOf(StreamInactivityTimeoutError);
      const message = (err as Error).message;
      expect(message).toContain('No stream activity for 1000ms after 0 chunks');
      expect(message).toContain('model.generationConfig.streamIdleTimeoutMs');
      expect(message).toContain(
        'modelProviders[providerId][].generationConfig.streamIdleTimeoutMs',
      );
      expect(message).toContain('QWEN_STREAM_IDLE_TIMEOUT_MS');
    });

    it.each(
      named({
        'keeps a valid tool name': {
          toolName: 'structured_output',
          expectedName: 'structured_output',
        },
        'omits a status marker': {
          toolName: 'example HTTP_STATUS/429',
          expectedName: null,
        },
        'omits a multiline name': {
          toolName: 'example\nname',
          expectedName: null,
        },
        'omits an oversized name': {
          toolName: 'x'.repeat(65),
          expectedName: null,
        },
      }),
    )(
      '$name in tool argument timeout diagnostics',
      async ({ toolName, expectedName }) => {
        await withRealChunkConverter(async () => {
          const { gated, run } = await drainGated(1000);
          gated.push(
            chunkOf({
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  type: 'function',
                  function: { name: toolName, arguments: '{"docs": [' },
                },
              ],
            }),
          );
          await vi.advanceTimersByTimeAsync(1000);
          const error = await run.done;
          expect(error).toBeInstanceOf(StreamInactivityTimeoutError);
          expect(getErrorStatus(error)).toBeUndefined();
          expect(error).toMatchObject({
            code: 'ETIMEDOUT',
            idleMs: 1000,
            chunksReceived: 1,
            openToolCallName: expectedName,
          });
          const message = (error as Error).message;
          const label = expectedName
            ? `tool call "${expectedName}"`
            : 'a tool call';
          expect(message).toContain(
            `the arguments of ${label} were still open`,
          );
          if (expectedName === null) {
            expect(message).not.toContain(toolName);
          }
          expect(mockPipelineWarn).toHaveBeenCalledWith(
            'OpenAI stream inactivity timeout',
            expect.objectContaining({ openToolCallName: expectedName }),
          );
          expect(gated.wasReturned()).toBe(true);
        });
      },
    );

    it('keeps an idle timeout after a length finish generic', async () => {
      await withRealChunkConverter(async () => {
        const { gated, run } = await drainGated(1000);
        gated.push(
          chunkOf({
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'structured_output',
                  arguments: '{"docs": [',
                },
              },
            ],
          }),
        );
        gated.push(chunkOf({}, 'length'));
        await vi.advanceTimersByTimeAsync(1000);
        const error = await run.done;
        expect(error).toBeInstanceOf(StreamInactivityTimeoutError);
        expect(error).toMatchObject({
          code: 'ETIMEDOUT',
          chunksReceived: 2,
          openToolCallName: undefined,
        });
        expect((error as Error).message).not.toContain('structured_output');
      });
    });

    it('uses the default stream idle timeout when no override is configured', async () => {
      const { gated, run } = await drainGated(undefined, undefined, null); // never push/end → silent （push も end もしない → 無通信）
      await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
      const err = await run.done;
      expect(err).toBeInstanceOf(StreamInactivityTimeoutError);
      expect(err).toMatchObject({
        code: 'ETIMEDOUT',
        idleMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
        chunksReceived: 0,
        streamLifetimeMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      });
      expect(gated.wasReturned()).toBe(true);
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
    });

    // 【補足】タイムアウト後に取り残された SDK の next() が遅れて reject しても、未処理の Promise 拒否
    // （unhandled rejection）にならないよう握りつぶされることを確認する。
    it('swallows the orphaned SDK next() rejection after an idle timeout', async () => {
      const pendingSdkNext: { reject?: (err: unknown) => void } = {};
      createMock().mockResolvedValue({
        [Symbol.asyncIterator]: () => ({
          next: (): Promise<ChunkResult> =>
            new Promise((_res, rej) => {
              pendingSdkNext.reject = rej;
            }),
          return: (): Promise<ChunkResult> => Promise.resolve(done()),
        }),
      });
      const unhandled: unknown[] = [];
      const handler = (err: unknown) => unhandled.push(err);
      process.on('unhandledRejection', handler);

      try {
        const gen = await buildPipeline(1000).executeStream(
          streamingRequest(),
          'id',
        );
        const run = drain(gen);

        await vi.advanceTimersByTimeAsync(1000);
        expect(await run.done).toMatchObject({
          code: 'ETIMEDOUT',
          chunksReceived: 0,
        });

        const sdkAbort = new Error('aborted by SDK');
        sdkAbort.name = 'AbortError';
        expect(pendingSdkNext.reject).toBeDefined();
        pendingSdkNext.reject!(sdkAbort);
        pendingSdkNext.reject = undefined;
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();
        expect(unhandled).toHaveLength(0);
      } finally {
        process.off('unhandledRejection', handler);
      }
    });

    it('aborts the SDK signal on idle timeout without a parent abort signal', async () => {
      const { gated, gen } = await startGated(1000, undefined, null); // never push/end → silent （push も end もしない → 無通信）
      const sdkSignal = createMock().mock.calls[0][1]?.signal as
        | AbortSignal
        | undefined;
      const run = drain(gen);
      expect(sdkSignal).toBeInstanceOf(AbortSignal);
      expect(sdkSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await run.done).toMatchObject({ code: 'ETIMEDOUT' });
      expect(sdkSignal?.aborted).toBe(true);
      expect(gated.wasReturned()).toBe(true);
    });

    it('delivers chunks then throws ETIMEDOUT when the stream stalls after some output', async () => {
      const { gated, gen } = await startGated(1000);
      gated.push(chunk('hello')); // one chunk, then silence （チャンクを 1 つ送った後、無通信）
      const results: GenerateContentResponse[] = [];
      const run = drain(gen, results);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await run.done).toMatchObject({
        code: 'ETIMEDOUT',
        chunksReceived: 1,
      });
      expect(results).toHaveLength(1);
      expect(gated.wasReturned()).toBe(true);
    });

    it('resets the timer on each chunk and completes a slow-but-active stream', async () => {
      const { gated, gen } = await startGated(1000);
      const results: GenerateContentResponse[] = [];
      const consume = collect(gen, results);
      // Chunks 800ms apart: 2400ms in total but never idle for a full second,
      // so the watchdog must not trip.
      //
      // 日本語
      // チャンクを 800ms 間隔で送る: 合計 2400ms だが 1 秒間まるまる無通信になることはないので、ウォッチドッグは発動してはならない。
      await vi.advanceTimersByTimeAsync(800);
      gated.push(chunk('a'));
      await vi.advanceTimersByTimeAsync(800);
      gated.push(chunk('b'));
      await vi.advanceTimersByTimeAsync(800);
      gated.end();
      await consume;
      expect(results).toHaveLength(2);
      // Late advance after completion must not produce a delayed throw.
      // 完了後に時間を進めても、遅延した throw が発生してはならない。
      await vi.advanceTimersByTimeAsync(5000);
    });

    it('closes the guarded SDK iterator when the consumer breaks early', async () => {
      const { gated, gen } = await startGated(1000, undefined, null);
      gated.push(chunk('hello'));
      const sdkSignal = createMock().mock.calls[0][1]?.signal;

      for await (const _ of gen) {
        break;
      }

      expect(gated.wasReturned()).toBe(true);
      expect(sdkSignal?.aborted).toBe(true);
    });

    it('propagates mid-stream errors without converting them to ETIMEDOUT', async () => {
      const { gated, gen } = await startGated(1000, undefined, null);
      const results: GenerateContentResponse[] = [];
      gated.push(chunk('hello'));
      const run = drain(gen, results);
      const networkError = new Error('network down');
      gated.error(networkError);
      expect(await run.done).toBe(networkError);
      expect(results).toHaveLength(1);
      expect(mockErrorHandler.handle).toHaveBeenCalledWith(
        networkError,
        expect.anything(),
        expect.anything(),
      );

      await vi.advanceTimersByTimeAsync(5000);
    });

    it('propagates a user AbortError (not ETIMEDOUT) when the parent signal is aborted', async () => {
      const ac = new AbortController();
      const { gated, gen } = await startGated(1000, undefined, ac.signal); // silent （無通信のまま）
      const run = drain(gen);
      ac.abort();
      await vi.advanceTimersByTimeAsync(1000);
      const err = (await run.done) as { name?: string; code?: string };
      expect(err.name).toBe('AbortError');
      expect(err.code).not.toBe('ETIMEDOUT');
      expect(gated.wasReturned()).toBe(true);
    });

    // Each case leaves the stream silent: no timeout may fire, however far
    // the fake clock runs; the stream is then ended so it does not leak.
    //
    // 日本語
    // 各ケースではストリームを無通信のままにする: フェイクの時計をどれだけ進めてもタイムアウトは発生してはならない。
    // その後、リークしないようストリームを終了させる。
    it.each(
      titled<{
        env?: Record<string, string>;
        idle?: number;
        lifetime?: number;
        advanceMs: number;
      }>({
        'is disabled when streamIdleTimeoutMs <= 0 (no timeout fires)': {
          idle: 0,
          advanceMs: 600000,
        },
        'disables the watchdog when QWEN_STREAM_IDLE_TIMEOUT_MS=0': {
          env: { [QWEN_STREAM_IDLE_TIMEOUT_MS_ENV]: '0' },
          advanceMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS + 60000, // well past the default （既定値を大きく超える）
        },
        'disables the watchdog with a negative config value': {
          idle: -1, // negative → disabled (idleMs > 0 guard) （負の値 → 無効（idleMs > 0 のガード））
          advanceMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS + 60000,
        },
        // Pins the both-guards-off OUTCOME (stream passes through untouched,
        // never aborted), not the mechanism: both the caller's
        // `idleMs > 0 || maxLifetimeMs > 0` skip and the in-function early
        // return provide it, so an always-wrap refactor of the CALLER is still
        // caught — and the stream does not die to `setTimeout(Infinity)`
        // clamping to ~1ms.
        //
        // 日本語
        // 両方のガードがオフという「結果」（ストリームはそのまま素通しされ、決して中断されない）を固定するもので、
        // 仕組みは問わない: 呼び出し側の `idleMs > 0 || maxLifetimeMs > 0` によるスキップと関数内の早期 return の
        // どちらでもこれを満たすので、呼び出し側を「常にラップする」ようにリファクタリングしても検出できる —
        // また、`setTimeout(Infinity)` が約 1ms に丸められてストリームが死ぬこともない。
        'disables both guards when both are 0 — no wrap, no cap, no idle abort':
          {
            idle: 0,
            lifetime: 0,
            // Past the default idle window AND the default lifetime cap.
            // 既定の idle 時間と既定の総寿命上限の両方を超える。
            advanceMs: DEFAULT_STREAM_MAX_LIFETIME_MS + 60000,
          },
        // The env twin: a `0` on either deployment knob must reach the guard,
        // not fall through to the default.
        //
        // 日本語
        // 環境変数版: どちらのデプロイ用ノブでも `0` はガードまで届かなければならず、既定値にフォールバックしてはならない。
        'disables both guards when both env knobs are 0': {
          env: {
            [QWEN_STREAM_IDLE_TIMEOUT_MS_ENV]: '0',
            [QWEN_STREAM_MAX_LIFETIME_MS_ENV]: '0',
          },
          advanceMs: DEFAULT_STREAM_MAX_LIFETIME_MS + 60000,
        },
      }),
    )('%s', async (_title, { env = {}, idle, lifetime, advanceMs }) => {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      const { gated, run } = await drainGated(idle, lifetime);
      await vi.advanceTimersByTimeAsync(advanceMs);
      expect(run.settled).toBe(false);
      gated.end(); // unblock so the test doesn't leak a pending stream （テストが保留中のストリームをリークしないよう解放する）
      await run.done;
    });

    it('honors a custom streamIdleTimeoutMs value', async () => {
      const { gated, run } = await drainGated(5000); // silent （無通信のまま）
      await expectTripsAfter(run, 4000, 1000); // quiet before 5000ms, trips at it （5000ms より前は発動せず、5000ms ちょうどで発動）
      expect(gated.wasReturned()).toBe(true);
    });

    // Each case leaves the stream silent and checks the effective idle timeout:
    // not tripped one millisecond before it, tripped exactly at it.
    //
    // 日本語
    // 各ケースではストリームを無通信のままにし、実効の idle タイムアウトを検証する:
    // その 1 ミリ秒前には発動せず、ちょうどその時点で発動する。
    it.each(
      titled<{
        env?: string;
        config?: number;
        tripsAt: number;
      }>({
        'honors QWEN_STREAM_IDLE_TIMEOUT_MS when no explicit config is set': {
          env: '3000',
          tripsAt: 3000,
        },
        // Not tripping early proves a malformed value did not become 0/NaN;
        // tripping at the default proves no other value was used.
        //
        // 日本語
        // 早く発動しないことで、不正な値が 0/NaN にならなかったことを示し、既定値で発動することで、
        // それ以外の値が使われなかったことを示す。
        'ignores a malformed QWEN_STREAM_IDLE_TIMEOUT_MS and falls back to the default':
          {
            env: 'not-a-number',
            tripsAt: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
          },
        // A value above the JS timer ceiling must be rejected, not used: used
        // verbatim it would schedule the watchdog ~24.8 days out (and real
        // Node would compress it to 1ms), so tripping AT the default proves it
        // was rejected.
        //
        // 日本語
        // JS のタイマー上限を超える値は使わずに拒否しなければならない: そのまま使うとウォッチドッグは約 24.8 日後に
        // 設定される（実際の Node では 1ms に圧縮される）ので、既定値「ちょうど」で発動することが拒否された証拠になる。
        'ignores an oversized QWEN_STREAM_IDLE_TIMEOUT_MS (beyond the timer ceiling)':
          {
            env: '9999999999',
            tripsAt: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
          },
        // Number('0x10') === 16: a strict decimal check keeps a typo from
        // becoming a 16ms timeout.
        //
        // 日本語
        // Number('0x10') === 16: 厳密な 10 進数チェックにより、打ち間違いが 16ms のタイムアウトになるのを防ぐ。
        'rejects a non-decimal QWEN_STREAM_IDLE_TIMEOUT_MS (hex/scientific) and uses the default':
          {
            env: '0x10',
            tripsAt: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
          },
        // A config value above the timer ceiling would overflow setTimeout.
        // タイマー上限を超える設定値は setTimeout をオーバーフローさせてしまう。
        'rejects an out-of-range config streamIdleTimeoutMs and falls back': {
          config: MAX_STREAM_GUARD_TIMEOUT_MS + 1,
          tripsAt: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
        },
        // Oversized config is rejected; the env value (not the default) wins.
        // 大きすぎる設定値は拒否され、（既定値ではなく）環境変数の値が採用される。
        'falls back from an invalid config to the env value (config→env cascade)':
          {
            env: '4000',
            config: MAX_STREAM_GUARD_TIMEOUT_MS + 1,
            tripsAt: 4000,
          },
      }),
    )('%s', async (_title, { env, config, tripsAt }) => {
      if (env !== undefined) vi.stubEnv(QWEN_STREAM_IDLE_TIMEOUT_MS_ENV, env);
      const { run } = await drainGated(config); // silent （無通信のまま）
      await expectTripsAfter(run, tripsAt - 1, 1);
    });

    it('lets an explicit streamIdleTimeoutMs config take precedence over the env', async () => {
      vi.stubEnv(QWEN_STREAM_IDLE_TIMEOUT_MS_ENV, '1000');
      const { run } = await drainGated(5000); // config 5000 wins over env 1000 （設定の 5000 が環境変数の 1000 に優先する）
      await expectTripsAfter(run, 1000, 4000);
    });

    it('accepts the exact MAX_STREAM_GUARD_TIMEOUT_MS boundary value', async () => {
      // The ceiling itself is valid: guards an off-by-one turning `<=` into `<`.
      // 上限値そのものは有効: `<=` が `<` になる「1 ずれ（off-by-one）」を防ぐ。
      const { gated, run } = await drainGated(MAX_STREAM_GUARD_TIMEOUT_MS);
      // Tripping at the default would mean the ceiling was rejected.
      // 既定値で発動したら、上限値が拒否されたことを意味する。
      await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
      expect(run.rejected).toBe(false);
      gated.end();
      await run.done;
    });

    // 【補足】ここから総寿命上限（lifetime cap）のテスト。チャンクが届き続けても上限で打ち切ること、
    // 上限内に完了すれば打ち切らないこと、計測が単調増加時計（performance.now()）で行われること、
    // 設定・環境変数・既定値の優先順位、idle ガードとの独立性、利用者側の処理時間は数えないことを確認する。
    it('caps the total stream lifetime even when chunks keep resetting the idle watchdog (issue #8597)', async () => {
      const { gated, run } = await drainGated(1000, 3000);
      // A chunk every 500ms keeps resetting the 1s idle watchdog — the CI hang
      // shape. The 3s lifetime cap does not reset.
      //
      // 日本語
      // 500ms ごとのチャンクが 1 秒の idle ウォッチドッグをリセットし続ける — CI でハングしたときの形。
      // 3 秒の総寿命上限はリセットされない。
      await drip(gated, 5);
      await vi.advanceTimersByTimeAsync(1000); // t=3500 — past the cap （t=3500 — 上限を超過）
      const error = await expectLifetimeCap(run, 3000);
      expect(error).toMatchObject({ code: 'ETIMEDOUT' });
      expect(error.chunksReceived).toBe(5);
      expect(error.message).toContain('QWEN_STREAM_MAX_LIFETIME_MS');
      expect(gated.wasReturned()).toBe(true);
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
    });

    it('does not interrupt a drip-fed stream that completes within the lifetime cap', async () => {
      const { gated, run } = await drainGated(1000, 3000, null);
      gated.push(chunk('a'));
      await vi.advanceTimersByTimeAsync(500);
      gated.push(chunk('b'));
      await vi.advanceTimersByTimeAsync(500);
      gated.end(); // completes at t=1000, well under the 3s cap （t=1000 で完了し、3 秒の上限を十分下回る）
      await vi.advanceTimersByTimeAsync(0);
      await run.done;
      expect(run.error).toBeUndefined();
      expect(run.completed).toBe(true);
    });

    it('does not charge the cap for a wall-clock jump — the accounting is monotonic', async () => {
      // The guard accounts on `performance.now()`, not `Date.now()`: an NTP
      // step or laptop wake must not kill a healthy stream, nor a backward
      // step disable the cap. The jump lands while `it.next()` is pending, so
      // a wall-clock deadline charged it as upstream wait and threw.
      //
      // 日本語
      // ガードは `Date.now()` ではなく `performance.now()` で計測する: NTP による時刻補正やノート PC のスリープ復帰で
      // 健全なストリームが殺されてはならず、時計が過去に戻って上限が無効になってもならない。
      // この時刻の飛びは `it.next()` が保留中に起きるので、壁時計（wall clock）基準の期限だとそれを上流の待ち時間として計上し、throw していた。
      const { gated, run } = await drainGated(1000, 3000, null);
      await vi.advanceTimersByTimeAsync(500); // next() pending, t=500 （next() は保留中、t=500）
      // The wall clock leaps 20 minutes while monotonic time does not.
      // 壁時計は 20 分進むが、単調増加時計（monotonic clock）は進まない。
      const dateNow = vi
        .spyOn(Date, 'now')
        .mockReturnValue(Date.now() + 1_200_000);
      gated.push(chunk('a')); // ends the wait 500ms in by the monotonic clock （単調増加時計で 500ms の時点で待ちが終わる）
      await vi.advanceTimersByTimeAsync(0);
      gated.push(chunk('b'));
      await vi.advanceTimersByTimeAsync(500);
      gated.end(); // completes at monotonic t=1000, well under the 3s cap （単調増加時計で t=1000 に完了し、3 秒の上限を十分下回る）
      await vi.advanceTimersByTimeAsync(0);
      await run.done;
      dateNow.mockRestore();
      expect(run.error).toBeUndefined();
      expect(run.completed).toBe(true);
    });

    it('honours QWEN_STREAM_MAX_LIFETIME_MS when no explicit config is set', async () => {
      vi.stubEnv(QWEN_STREAM_MAX_LIFETIME_MS_ENV, '4000');
      const { gated, run } = await drainGated(1000);
      await drip(gated, 7);
      await vi.advanceTimersByTimeAsync(1000); // t=4500 — past the 4s env cap （t=4500 — 環境変数による 4 秒の上限を超過）
      await expectLifetimeCap(run, 4000);
    });

    it('lets an explicit streamMaxLifetimeMs config take precedence over the env', async () => {
      vi.stubEnv(QWEN_STREAM_MAX_LIFETIME_MS_ENV, '1000');
      const { gated, run } = await drainGated(500, 3000); // config 3s beats env 1s （設定の 3 秒が環境変数の 1 秒に優先する）
      await drip(gated, 4, 400);
      expect(run.error).toBeUndefined(); // t=1600: past the env value, no trip （t=1600: 環境変数の値は超えたが発動しない）
      await drip(gated, 4, 400); // t=3200: past the 3s config cap （t=3200: 設定の 3 秒の上限を超過）
      await expectLifetimeCap(run, 3000);
    });

    it('ignores a malformed QWEN_STREAM_MAX_LIFETIME_MS and falls back to the default', async () => {
      vi.stubEnv(QWEN_STREAM_MAX_LIFETIME_MS_ENV, 'not-a-number');
      const { gated, run } = await drainGated(1000); // idle never reached （idle タイムアウトには到達しない）
      // Not tripping early proves the value did not become 0/disabled or fire
      // at once; tripping at the default proves no other value was used.
      //
      // 日本語
      // 早く発動しないことで、値が 0/無効にならず即時発動もしなかったことを示し、既定値で発動することで、
      // それ以外の値が使われなかったことを示す。
      const drips = Math.ceil(DEFAULT_STREAM_MAX_LIFETIME_MS / 500);
      await drip(gated, drips - 1);
      expect(run.error).toBeUndefined();
      await drip(gated, 1);
      await expectLifetimeCap(run, DEFAULT_STREAM_MAX_LIFETIME_MS);
    });

    it('uses the default lifetime cap when nothing overrides it', async () => {
      const { gated, run } = await drainGated(1000);
      // Drip every 500ms up to the default cap: the idle watchdog never
      // fires, the 15-minute lifetime cap does.
      //
      // 日本語
      // 既定の上限まで 500ms ごとに少しずつ送る: idle ウォッチドッグは発動せず、15 分の総寿命上限が発動する。
      await drip(gated, Math.ceil(DEFAULT_STREAM_MAX_LIFETIME_MS / 500));
      await expectLifetimeCap(run, DEFAULT_STREAM_MAX_LIFETIME_MS);
    });

    it('keeps the idle guard answering when the lifetime cap is disabled', async () => {
      // The guards are independent. (The disable itself is pinned by the
      // both-guards-0 cases: a silent stream would trip the 1s idle timer for
      // ANY lifetime value, so it cannot tell a working disable apart.)
      //
      // 日本語
      // 2 つのガードは独立している。（無効化そのものは「両ガード 0」のケースで固定している: 無通信のストリームは
      // 総寿命の値に関係なく 1 秒の idle タイマーで発動するので、無効化が機能しているかどうかは区別できない。）
      const { run } = await drainGated(1000, 0); // silent （無通信のまま）
      await vi.advanceTimersByTimeAsync(1000);
      expect(await run.done).toBeInstanceOf(StreamInactivityTimeoutError);
    });

    it('caps the lifetime even when the idle watchdog is disabled', async () => {
      // Deployments with QWEN_STREAM_IDLE_TIMEOUT_MS=0 rely on the cap as
      // their only guard, so it must still wrap the stream.
      //
      // 日本語
      // QWEN_STREAM_IDLE_TIMEOUT_MS=0 のデプロイでは総寿命上限が唯一のガードになるので、それでもストリームをラップしなければならない。
      const { gated, run } = await drainGated(0, 3000);
      await drip(gated, 5);
      await vi.advanceTimersByTimeAsync(1000); // t=3500 — past the 3s cap （t=3500 — 3 秒の上限を超過）
      await expectLifetimeCap(run, 3000);
      expect(gated.wasReturned()).toBe(true);
    });

    it('does not cap a buffered, already-complete stream for a slow consumer — consumer time is not upstream wait', async () => {
      // The cap charges only time BLOCKED on `it.next()`, never consumer time
      // after a yield: all ten pre-buffered chunks arrive even with the clock
      // racing 2s per chunk past the 3s cap. (Charging the deadline at the
      // top of the loop cut this healthy stream at 2 chunks.)
      //
      // 日本語
      // 上限が計上するのは `it.next()` でブロックされていた時間だけで、yield 後の利用者側の時間は決して数えない:
      // 時計がチャンクごとに 2 秒ずつ進んで 3 秒の上限を超えても、事前にバッファされた 10 個のチャンクはすべて届く。
      // （ループの先頭で期限を計上していた頃は、この健全なストリームが 2 チャンクで打ち切られていた。）
      const { gated, gen } = await startGated(1000, 3000);
      for (let i = 0; i < 10; i++) gated.push(chunk('x')); // all pre-buffered （すべて事前にバッファ済み）
      gated.end();
      const received: GenerateContentResponse[] = [];
      let error: unknown;
      await (async () => {
        for await (const r of gen) {
          received.push(r);
          await vi.advanceTimersByTimeAsync(2000); // every next() a microtask （どの next() もマイクロタスクで即座に解決する）
        }
      })().catch((e: unknown) => {
        error = e;
      });
      expect(error).toBeUndefined();
      expect(received).toHaveLength(10); // all delivered, none discarded （すべて届き、捨てられたものは無い）
      expect(mockErrorHandler.handle).not.toHaveBeenCalled();
    });
  });
});
