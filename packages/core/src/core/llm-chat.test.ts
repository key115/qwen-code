/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { convertToFunctionResponse } from './coreToolScheduler.js';
import { truncateAndSaveToFile } from '../tools/truncation.js';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  attachToolOutputProvenance,
  getToolOutputProvenance,
  measureToolOutput,
} from '../tools/tool-output-size.js';
import {
  getToolOutputRecovery,
  setToolOutputRecovery,
} from '../tools/tool-output-recovery.js';
import { HookSystem } from '../hooks/hookSystem.js';
import { DefaultHookOutput, HookEventName, HookType } from '../hooks/types.js';
import { logToolResultSize } from '../telemetry/loggers.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type OpenAI from 'openai';
import { promises as fsPromises, type Stats } from 'node:fs';
import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponse,
  Part,
  SendMessageParameters,
  Tool,
} from '@google/genai';
import { ApiError } from '@google/genai';
import {
  AuthType,
  type ContentGenerator,
  type ContentGeneratorConfig,
} from './contentGenerator.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DefaultOpenAICompatibleProvider } from './openaiContentGenerator/provider/default.js';
import { FinishReason } from './genai-compat.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE } from '../qwen/subscription-errors.js';
import { getPlanModeSystemReminder } from './prompts.js';
import {
  LlmChat,
  LlmRequestPreparationError,
  llmPreparedProviderPin,
  type LlmPreparedRequest,
  type LlmPreparedRequestCallback,
  InvalidStreamError,
  ORPHAN_TOOL_USE_REPAIR_REASON,
  isSynthesizedRepairPart,
  approvedPlanRedactionText,
  redactApprovedPlansInHistory,
  redactStructuredOutputArgsForRecording,
  StreamEventType,
  type StreamEvent,
} from './llm-chat.js';
import { ModelAvailabilityService } from './model-availability-service.js';
import {
  findLatestPermissionContext,
  getPermissionContextSnapshot,
  PERMISSION_CONTEXT_METADATA,
} from './permission-context.js';
import { RETRYABLE_STREAM_TRANSPORT_CODES } from './stream-transport-retry.js';
import { WorkflowModeContext } from './workflow-mode.js';
import {
  convertResponsesEventToGemini,
  ResponsesStreamState,
} from './openaiResponsesContentGenerator/responses-converter.js';
import type { ResponsesSSEEvent } from './openaiResponsesContentGenerator/types.js';
import {
  getToolCallFingerprint,
  normalizeModelToolCallIds,
} from './toolCallIdUtils.js';
import {
  buildApiHistoryFromConversation,
  findApiHistoryPromptIndex,
  getApiHistoryPromptId,
} from '../services/session-api-history.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { buildCompactionTranscriptHint } from '../services/compaction-transcript-hint.js';
import { postProcessSummary } from '../services/postCompactAttachments.js';
import { classifyRetryError } from '../utils/retryErrorClassification.js';
import { ResponsesHttpError } from '../utils/responses-http-error.js';
import { convertGeminiContentsToResponsesInput } from './openaiResponsesContentGenerator/responses-converter.js';
import { StreamContentError } from './openaiContentGenerator/pipeline.js';
import { StreamInactivityTimeoutError } from './stream-guards.js';
import {
  bindRetryWaitObserver,
  runWithRetryWaitObserver,
  type RetryWaitEvent,
} from '../utils/retry-wait.js';
import { OpenAIContentGenerator } from './openaiContentGenerator/openaiContentGenerator.js';
import { EnhancedErrorHandler } from './openaiContentGenerator/errorHandler.js';
import { APIConnectionTimeoutError } from 'openai';
import type { OpenAICompatibleProvider } from './openaiContentGenerator/provider/index.js';
import {
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
  type Config,
} from '../config/config.js';
import { setSimulate429 } from '../utils/testUtils.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import {
  CompressionStatus,
  TOOL_LOOP_SKIPPED_MESSAGE,
  TOOL_LOOP_SKIPPED_METADATA,
  type ChatCompressionInfo,
} from './turn.js';
import { turnModelRound } from './agent-loop.js';
import { SendMessageType } from './client.js';
import {
  ChatCompressionService,
  MAX_CONSECUTIVE_FAILURES,
} from '../services/chatCompressionService.js';
import {
  estimateContentTokens,
  estimatePromptTokens,
} from '../services/tokenEstimation.js';
import { clampOutputTokensToWindow } from './tokenLimits.js';
import {
  EMPTY_AUTO_MEMORY_CATALOG,
  findLatestAutoMemorySnapshot,
  getAutoMemorySnapshot,
} from '../memory/request-context.js';
import {
  isSystemReminderContent,
  SYSTEM_REMINDER_OPEN,
} from './environmentContext.js';
import {
  countApiUserPrompts,
  findApiRewindCutPoint,
  isApiUserPrompt,
} from '../services/api-user-prompt.js';
import { selectForkHistory } from '../tools/agent/fork-subagent.js';
import { composePostCompactHistory } from '../services/postCompactAttachments.js';
import { detectTurnInterruption } from './turn-interruption.js';
import {
  markApiHistoryDirectoryContext,
  markApiHistoryPrompt,
} from '../utils/api-history-metadata.js';
import { formatAgentMessageModelText } from '../agents/session-agents/envelope.js';
import { SessionStartSource } from '../hooks/types.js';
import {
  createUserPromptSubmitContextPart,
  hasUserPromptSubmitContext,
  wrapUserPromptSubmitContext,
} from '../hooks/user-prompt-submit-context.js';
import * as sideQueryModule from '../utils/sideQuery.js';
import {
  getToolCallPreparations,
  setToolCallPreparations,
} from './tool-call-preparation.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  collect,
  content,
  drain,
  fnCall,
  fnResponse,
  modelChunk,
  modelText,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';

const degradeOmniMediaMock = vi.hoisted(() => vi.fn());
vi.mock('../omni/reactive-degrade.js', () => ({
  degradeOmniMediaAfterServerReject: degradeOmniMediaMock,
}));

// In-memory fs: no real file system operations during tests.
//
// 日本語
// メモリ上のファイルシステムを使い、テスト中は実際のファイル操作を行いません。
const mockFileSystem = new Map<string, string>();

vi.mock('node:fs', () => {
  const fsModule = {
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn((path: string, data: string) => {
      mockFileSystem.set(path, data);
    }),
    readFileSync: vi.fn((path: string) => {
      if (mockFileSystem.has(path)) {
        return mockFileSystem.get(path);
      }
      throw Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      });
    }),
    existsSync: vi.fn((path: string) => mockFileSystem.has(path)),
    appendFileSync: vi.fn(),
    promises: { stat: vi.fn() },
  };

  return {
    default: fsModule,
    ...fsModule,
  };
});

const { mockRetryWithBackoff } = vi.hoisted(() => ({
  mockRetryWithBackoff: vi.fn(),
}));

vi.mock('../utils/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/retry.js')>();
  return {
    ...actual,
    retryWithBackoff: mockRetryWithBackoff,
  };
});

const {
  mockLogContentRetry,
  mockLogContentRetryFailure,
  mockLogProtocolTagSanitized,
} = vi.hoisted(() => ({
  mockLogContentRetry: vi.fn(),
  mockLogContentRetryFailure: vi.fn(),
  mockLogProtocolTagSanitized: vi.fn(),
}));

vi.mock('../telemetry/loggers.js', () => ({
  logToolResultSize: vi.fn(),
  logContentRetry: mockLogContentRetry,
  logContentRetryFailure: mockLogContentRetryFailure,
  logProtocolTagSanitized: mockLogProtocolTagSanitized,
  // Real compress() logs every attempt (R3.4 integration test): no-op.
  //
  // 日本語
  // 本物の compress() は試行ごとにログを出します。R3.4 の統合テストでは、このログ記録を何もしない処理に置き換えます。
  logChatCompression: vi.fn(),
}));

vi.mock('../telemetry/uiTelemetry.js', () => ({
  uiTelemetryService: {
    setLastPromptTokenCount: vi.fn(),
    setLastCachedContentTokenCount: vi.fn(),
  },
}));

const { mockAcquireSleepInhibitor, mockSleepInhibitorRelease } = vi.hoisted(
  () => ({
    mockAcquireSleepInhibitor: vi.fn(),
    mockSleepInhibitorRelease: vi.fn(),
  }),
);

vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: mockAcquireSleepInhibitor,
}));

const { mockDebugLoggerWarn } = vi.hoisted(() => ({
  mockDebugLoggerWarn: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockDebugLoggerWarn,
      error: vi.fn(),
    }),
  };
});

// LlmChat reads only `candidates[0].content.parts`, `finishReason` and
// `usageMetadata` from a chunk: the builders emit that shape.
//
// 日本語
// LlmChat がチャンクから参照するのは candidates[0].content.parts、finishReason、
// usageMetadata だけです。テスト用のビルダーもこの構造を返します。
type UsageMetadata =
  | GenerateContentResponse['usageMetadata']
  | Record<string, unknown>;

/** A chunk with a single text part. （テキスト要素を一つだけ含むチャンクです。） */
function textChunk(
  text: string,
  finishReason?: string,
  usageMetadata?: UsageMetadata,
): GenerateContentResponse {
  return modelChunk([{ text }], finishReason, usageMetadata);
}

/** A `finishReason: 'STOP'` chunk carrying `parts`. （parts を含む、finishReason: 'STOP' のチャンクです。） */
const stopResponse = (parts: Part[]) => modelChunk(parts, 'STOP');

/** Trailing usage-only chunk some providers emit after the finish reason. （一部のプロバイダーが終了理由の後に送る、使用量だけを含む最終チャンクです。） */
function usageChunk(usageMetadata: UsageMetadata): GenerateContentResponse {
  return {
    candidates: [],
    usageMetadata,
  } as unknown as GenerateContentResponse;
}

/** A stream that yields `chunks` and then throws `error`. （chunks を出力した後に error を投げるストリームです。） */
function streamThenThrow(
  chunks: GenerateContentResponse[],
  error: unknown,
): AsyncGenerator<GenerateContentResponse> {
  return (async function* () {
    yield* chunks;
    throw error;
  })();
}

/** A one-chunk text stream that ends with `STOP`. （テキストのチャンクを一つ出力し、STOP で終わるストリームです。） */
const textStream = (text = 'ok', usageMetadata?: UsageMetadata) =>
  streamOf(textChunk(text, 'STOP', usageMetadata));

/** A `ChatCompressionService.compress` result. （ChatCompressionService.compress の戻り値です。） */
function compressResult(
  compressionStatus: CompressionStatus,
  newHistory: Content[] | null = null,
  originalTokenCount = 0,
  newTokenCount = 0,
  newTokenCountIsEstimated?: boolean,
): { newHistory: Content[] | null; info: ChatCompressionInfo } {
  return {
    newHistory,
    info: {
      originalTokenCount,
      newTokenCount,
      compressionStatus,
      ...(newTokenCountIsEstimated === undefined
        ? {}
        : { newTokenCountIsEstimated }),
    },
  };
}

/** A `ContentGenerator` whose stream method is `generateContentStream`. （ストリーム用メソッドに generateContentStream を持つ ContentGenerator です。） */
function makeContentGenerator(
  generateContentStream: unknown = vi.fn(),
): ContentGenerator {
  return {
    generateContent: vi.fn(),
    generateContentStream,
    embedContent: vi.fn(),
    batchEmbedContents: vi.fn(),
  } as unknown as ContentGenerator;
}

describe('LlmChat', async () => {
  let mockContentGenerator: ContentGenerator;
  let chat: LlmChat;
  let mockConfig: Config;
  const config: GenerateContentConfig = {};

  it('omits an inherited transcript hint in a chat without its recorder', () => {
    const hint = buildCompactionTranscriptHint('/parent/session.jsonl');
    const summary = postProcessSummary('Earlier summary', hint);
    const parentHistory: Content[] = [
      {
        role: 'user',
        parts: [{ text: 'Startup prelude' }, { text: summary }],
      },
      {
        role: 'model',
        parts: [{ text: 'Got it. Thanks for the additional context!' }],
      },
      {
        role: 'user',
        parts: [{ text: `This literal example should survive: ${hint}` }],
      },
    ];
    const child = new LlmChat(mockConfig, {}, parentHistory);

    expect(child.getHistory()[0].parts).toEqual([
      { text: 'Startup prelude' },
      { text: postProcessSummary('Earlier summary') },
    ]);
    expect(child.getHistory()[2]).toEqual(parentHistory[2]);
    expect(parentHistory[0].parts?.[1].text).toBe(summary);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockAcquireSleepInhibitor.mockReturnValue({
      release: mockSleepInhibitorRelease,
    });
    vi.mocked(uiTelemetryService.setLastPromptTokenCount).mockClear();
    mockContentGenerator = makeContentGenerator();
    // Pass-through for tests that don't care about retry logic.
    //
    // 日本語
    // 再試行処理を検証しないテストでは、そのまま処理を通します。
    mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
    mockConfig = {
      getTruncateToolOutputThreshold: () =>
        DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
      getTruncateToolOutputLines: () => DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
      getSessionId: () => 'test-session-id',
      getTelemetryLogPromptsEnabled: () => true,
      getUsageStatisticsEnabled: () => true,
      getDebugMode: () => false,
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: 'gemini', // Ensure this is set for fallback tests（フォールバックのテスト用に、この値が設定されていることを保証します。）
        model: 'test-model',
      }),
      getModel: vi.fn().mockReturnValue('gemini-pro'),
      getModelRouteIdentity: vi.fn().mockReturnValue('gemini-pro@test0001'),
      setModel: vi.fn(),
      getProjectRoot: vi.fn().mockReturnValue('/test/project/root'),
      getTargetDir: vi.fn().mockReturnValue('/test/project/root'),
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/test/temp'),
      },
      getToolRegistry: vi.fn().mockReturnValue({
        getTool: vi.fn(),
      }),
      getContentGenerator: vi.fn().mockReturnValue(mockContentGenerator),
      getEffectiveInputModalities: vi.fn().mockReturnValue({ image: true }),
      getBaseLlmClient: vi.fn().mockReturnValue(undefined),
      getModelFallbacks: vi.fn().mockReturnValue([]),
      isModelAvailabilityTrackingEnabled: vi.fn().mockReturnValue(false),
      getModelAvailabilityService: vi.fn(),
      getChatCompression: vi.fn().mockReturnValue(undefined),
      getClearContextOnIdle: vi.fn().mockReturnValue({
        toolResultsThresholdMinutes: 30,
        toolResultsNumToKeep: 1,
      }),
      getAutoCompactThreshold: vi.fn().mockReturnValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDebugLogger: vi
        .fn()
        .mockReturnValue({ debug: vi.fn(), warn: vi.fn(), info: vi.fn() }),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      takePendingManualPlanExitNotice: vi.fn().mockReturnValue(undefined),
      restorePendingManualPlanExitNotice: vi.fn(),
      getFileReadCache: vi.fn().mockReturnValue({
        clear: vi.fn(),
        markAllReadsEvictedFromHistory: vi.fn(),
      }),
      getRestoreAskUserQuestion: vi.fn().mockReturnValue(false),
    } as unknown as Config;
    setSimulate429(false);
    chat = newChat();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  /**
   * Drain `stream` and expect InvalidStreamError once transient retries
   * exhaust; call under fake timers (it advances them past the delays).
   *
   * 日本語
   * stream を最後まで読み取り、一時エラーの再試行枠を使い切ると InvalidStreamError が発生することを確認します。待ち時間を越えるまでタイマーを進めるため、偽タイマーが有効な状態で呼び出してください。
   */
  async function expectStreamExhaustion(
    stream: AsyncGenerator<StreamEvent>,
    expectedError?: Partial<InvalidStreamError>,
  ): Promise<void> {
    const collecting = drain(stream);
    // Build the assertion first (not awaited), then advance timers.
    //
    // 日本語
    // 先にアサーションを組み立て、待たずにタイマーを進めます。
    const resultPromise = (async () => {
      if (expectedError) {
        await expect(collecting).rejects.toMatchObject(expectedError);
      } else {
        await expect(collecting).rejects.toThrow(InvalidStreamError);
      }
    })();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(35_000);
    await resultPromise;
  }

  /** `target.sendMessageStream('test-model', { message }, promptId)`. */
  const send = (
    message: string | Part[],
    promptId: string,
    target: LlmChat = chat,
  ) => target.sendMessageStream('test-model', { message }, promptId);

  /** `send`, then collect every event the stream yields. （send を実行し、ストリームが出力するイベントを全て集めます。） */
  const sendCollect = async (
    message: string | Part[],
    promptId: string,
    target: LlmChat = chat,
  ) => collect(await send(message, promptId, target));

  /**
   * A session-turn send (`isSessionTurn`), then collect. The availability
   * ledger participates only for these; background sends use `sendCollect`
   * (no flag) so the ledger excludes them.
   *
   * 日本語
   * isSessionTurn を付けてセッションのターンとして送信し、イベントを集めます。可用性の記録はこの種の送信だけを対象にします。バックグラウンドの送信はフラグを付けず sendCollect を使うため、記録の対象外です。
   */
  const sendSessionCollect = async (
    message: string | Part[],
    promptId: string,
    isExplicitRetry = false,
  ) =>
    collect(
      await chat.sendMessageStream(
        'test-model',
        { message },
        promptId,
        undefined,
        {
          isSessionTurn: true,
          ...(isExplicitRetry ? { isExplicitRetry: true } : {}),
        },
      ),
    );

  /** `send`, then drain the stream. （send を実行し、ストリームを最後まで読み取ります。） */
  const sendDrain = async (
    message: string | Part[],
    promptId: string,
    target: LlmChat = chat,
  ) => drain(await send(message, promptId, target));

  /** The mocked `generateContentStream`. （モックに置き換えた generateContentStream です。） */
  const streamMock = () =>
    vi.mocked(mockContentGenerator.generateContentStream);

  /** The request passed to the `index`th `generateContentStream` call. （generateContentStream の index 番目の呼び出しに渡したリクエストです。） */
  const requestAt = (index: number) => streamMock().mock.calls[index]![0];

  /** Assert how many times `generateContentStream` was called. （generateContentStream の呼び出し回数を検証します。） */
  const expectStreamCalls = (times: number) =>
    expect(mockContentGenerator.generateContentStream).toHaveBeenCalledTimes(
      times,
    );

  /** The events of `type` among `events`. （events のうち type に一致するイベントです。） */
  const eventsOfType = (events: StreamEvent[], type: StreamEventType) =>
    events.filter((event) => event.type === type);

  /** Whether some CHUNK event's first-candidate parts satisfy `match`. （CHUNK イベントの最初の候補に、match を満たす parts があるかを返します。） */
  const someChunk = (
    events: StreamEvent[],
    match: (parts: Part[]) => boolean | undefined,
  ) =>
    events.some(
      (event) =>
        event.type === StreamEventType.CHUNK &&
        match(event.value.candidates?.[0]?.content?.parts ?? []),
    );

  /** The text of every part of every CHUNK event, in order. （各 CHUNK イベントの全ての要素から、出現順にテキストを取り出します。） */
  const chunkTexts = (events: StreamEvent[]) =>
    events
      .filter((event) => event.type === StreamEventType.CHUNK)
      .flatMap(
        (event) =>
          event.value.candidates?.[0]?.content?.parts?.map(
            (part) => part.text,
          ) ?? [],
      );

  /** Whether any event is a RETRY. （RETRY イベントが含まれるかを返します。） */
  const hasRetry = (events: StreamEvent[]) =>
    events.some((event) => event.type === StreamEventType.RETRY);

  /** Whether a CHUNK event's first part carries `text`. （CHUNK イベントの最初の要素に text があるかを返します。） */
  const hasChunkText = (events: StreamEvent[], text: string) =>
    events.some(
      (event) =>
        event.type === StreamEventType.CHUNK &&
        event.value.candidates?.[0]?.content?.parts?.[0]?.text === text,
    );

  /** Collect `stream`, advancing fake timers 5 s before each event. （各イベントの前に偽タイマーを 5 秒進めながら、stream のイベントを集めます。） */
  async function collectAdvancing(stream: AsyncGenerator<StreamEvent>) {
    const events: StreamEvent[] = [];
    const iterator = stream[Symbol.asyncIterator]();
    for (;;) {
      const next = iterator.next();
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await next;
      if (result.done) break;
      events.push(result.value);
    }
    return events;
  }

  /** A signed reasoning-episode part. （署名付きの推論エピソードを表す要素です。） */
  const signed = (text: string, thoughtSignature: string): Part => ({
    text,
    thought: true,
    thoughtSignature,
  });

  const summaryAck = (): Content[] => [userText('summary'), modelText('ack')];
  /** NOOP at `tokens` (0 matches the bare `compressResult(NOOP)`). （tokens を指定した NOOP です。0 のときは引数が NOOP だけの compressResult と同じです。） */
  const noop = (tokens = 0) =>
    compressResult(CompressionStatus.NOOP, null, tokens, tokens);
  const compressed = (from: number, to: number, history = summaryAck()) =>
    compressResult(CompressionStatus.COMPRESSED, history, from, to);
  /** A failed `status` result that kept the history at `tokens`. （履歴のトークン数を tokens のままにした、失敗ステータス status の結果です。） */
  const failed = (status: CompressionStatus, tokens: number) =>
    compressResult(status, null, tokens, tokens);

  const tooLong = () =>
    new Error('prompt is too long: 135000 tokens > 128000 maximum');

  /** `target`'s model turn, asserting its history is [user, model]. （target の履歴が [user, model] の順であることを検証し、モデルターンを返します。） */
  const soleModelTurn = (target: LlmChat = chat) => {
    const history = target.getHistory();
    expect(history.length).toBe(2);
    return history[1]!;
  };

  /** `record` was called once, with `message`. （record が message を引数として一度だけ呼ばれたことを確認します。） */
  const expectRecordedMessage = (
    record: ReturnType<typeof vi.fn>,
    message: unknown,
  ) => {
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ message }));
  };

  /** Resolve every `generateContentStream` call with `stream`. （generateContentStream が呼ばれるたびに stream を返すようにします。） */
  const mockStream = (stream: AsyncGenerator<GenerateContentResponse>) =>
    vi
      .mocked(mockContentGenerator.generateContentStream)
      .mockResolvedValue(stream);

  /** Resolve successive `generateContentStream` calls with `streams` in order. （generateContentStream が呼ばれるたびに、streams の各値を順に返すようにします。） */
  const mockStreamsOnce = (
    ...streams: Array<AsyncGenerator<GenerateContentResponse>>
  ) => {
    const mock = vi.mocked(mockContentGenerator.generateContentStream);
    for (const stream of streams) mock.mockResolvedValueOnce(stream);
    return mock;
  };

  /** Run `fn` under fake timers, restoring real timers afterwards. （偽タイマーを使って fn を実行し、その後に実際のタイマーを戻します。） */
  const fakeTimers =
    <A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
    async (...args: A): Promise<void> => {
      vi.useFakeTimers();
      try {
        await fn(...args);
      } finally {
        vi.useRealTimers();
      }
    };

  /** Resolve every `compress` call with `result`. （compress が呼ばれるたびに result を返すようにします。） */
  const mockCompress = (result: ReturnType<typeof compressResult>) => {
    const spy = vi.spyOn(ChatCompressionService.prototype, 'compress');
    spy.mockResolvedValue(result);
    return spy;
  };

  /** Resolve successive `compress` calls with `results` in order. （compress が呼ばれるたびに、results の各値を順に返すようにします。） */
  const mockCompressOnce = (
    ...results: Array<ReturnType<typeof compressResult>>
  ) => {
    const spy = vi.spyOn(ChatCompressionService.prototype, 'compress');
    for (const result of results) spy.mockResolvedValueOnce(result);
    return spy;
  };

  /** Point `getContentGeneratorConfig` at a Gemini `test-model` plus `overrides`. （getContentGeneratorConfig が Gemini の test-model に overrides を反映した設定を返すようにします。） */
  const mockGeneratorConfig = (
    overrides: Partial<ReturnType<Config['getContentGeneratorConfig']>> = {},
  ) =>
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
      authType: AuthType.USE_GEMINI,
      model: 'test-model',
      ...overrides,
    });

  /** An `LlmChat` on `mockConfig` with optional history, recorder and config. （mockConfig を使った LlmChat です。履歴、記録器、設定を必要に応じて指定できます。） */
  function newChat({
    history = [],
    recorder,
    chatConfig = config,
  }: {
    history?: Content[];
    recorder?: Record<string, unknown>;
    chatConfig?: GenerateContentConfig;
  } = {}) {
    return new LlmChat(
      mockConfig,
      chatConfig,
      history,
      recorder as unknown as ConstructorParameters<typeof LlmChat>[3],
      uiTelemetryService,
    );
  }

  /** A `ChatCompletionChunk` with one choice carrying `delta`. （delta を持つ候補を一つ含む ChatCompletionChunk です。） */
  const openaiChunk = (
    id: string,
    delta: Record<string, unknown>,
    finishReason: string | null = null,
  ) =>
    ({
      id,
      created: 1,
      model: 'test-model',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) as unknown as OpenAI.Chat.ChatCompletionChunk;

  /** Route sends through the real OpenAI pipeline and converter over `create`. （create を経由して、実際の OpenAI のパイプラインと変換器で送信を処理します。） */
  function useOpenAIPipeline(create: ReturnType<typeof vi.fn>) {
    const provider = {
      buildClient: () =>
        ({ chat: { completions: { create } } }) as unknown as OpenAI,
      buildRequest: (request: OpenAI.Chat.ChatCompletionCreateParams) =>
        request,
      buildHeaders: () => ({}),
      getDefaultGenerationConfig: () => ({}),
    } as OpenAICompatibleProvider;
    const generator = new OpenAIContentGenerator(
      { model: 'test-model', authType: AuthType.USE_OPENAI },
      mockConfig,
      provider,
    );
    vi.mocked(mockConfig.getContentGenerator).mockReturnValue(generator);
    mockGeneratorConfig({ authType: AuthType.USE_OPENAI });
  }

  function chatWithRecorder(recordAssistantTurn: ReturnType<typeof vi.fn>) {
    return newChat({
      recorder: { recordAssistantTurn, recordChatCompression: vi.fn() },
    });
  }

  async function collectStreamWithFakeTimers(
    stream: AsyncGenerator<StreamEvent>,
    advanceByMs: number = 10_000,
  ): Promise<StreamEvent[]> {
    const collecting = collect(stream);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(advanceByMs);
    return collecting;
  }

  describe('history-rewrite loaded-skill tracking', () => {
    // Destructive rewrites (compaction, truncation, orphan stripping) clear
    // the SkillTool's loaded-skill tracking so an evicted body never stays
    // stuck behind the dedup guard; the cost is at most one duplicate body.
    //
    // 日本語
    // 圧縮、切り詰め、対応のない項目の除去で履歴を書き換えると、
    // SkillTool は読み込み済みスキルの記録を消します。履歴から消えたスキル本文も
    // 重複防止に阻まれず再読み込みでき、本文が重複するのは多くても一回です。
    const wireSkillTracker = () => {
      const skillTool = { clearLoadedSkills: vi.fn() };
      vi.mocked(mockConfig.getToolRegistry).mockReturnValue({
        getTool: vi.fn().mockReturnValue(skillTool),
      } as unknown as ReturnType<Config['getToolRegistry']>);
      return skillTool;
    };

    it.each<[string, () => unknown, boolean]>([
      [
        'setHistory clears tracking on wholesale replacement',
        () => chat.setHistory([userText('hi')]),
        true,
      ],
      [
        'tryCompress clears tracking through its setHistory',
        () => {
          mockCompressOnce(compressed(100_000, 30_000, [userText('summary')]));
          return chat.tryCompress('prompt-skill-clear', true);
        },
        true,
      ],
      [
        'tryCompress leaves tracking untouched on NOOP',
        () => {
          mockCompressOnce(noop(1_000));
          return chat.tryCompress('prompt-skill-noop', true);
        },
        false,
      ],
      [
        'truncateHistory clears tracking when entries were dropped',
        () => {
          chat.addHistory(userText('a'));
          chat.addHistory(modelText('b'));
          chat.truncateHistory(1);
        },
        true,
      ],
      [
        'truncateHistory leaves tracking when nothing was dropped',
        () => {
          chat.addHistory(userText('a'));
          chat.truncateHistory(5);
        },
        false,
      ],
      [
        'stripOrphanedUserEntriesFromHistory clears tracking when it strips',
        () => {
          chat.addHistory(modelText('ack'));
          chat.addHistory(userText('orphan'));
          chat.stripOrphanedUserEntriesFromHistory();
        },
        true,
      ],
      [
        'stripOrphanedUserEntriesFromHistory leaves tracking when nothing is stripped',
        () => {
          chat.addHistory(modelText('ack'));
          chat.stripOrphanedUserEntriesFromHistory();
        },
        false,
      ],
      [
        'forked chats never touch the shared parent tracker',
        () => {
          chat.isForkedChat = true;
          chat.setHistory([modelText('ack')]);
          chat.addHistory(userText('orphan'));
          chat.stripOrphanedUserEntriesFromHistory();
          chat.addHistory(modelText('ack2'));
          chat.truncateHistory(1);
        },
        false,
      ],
    ])('%s', async (_title, rewrite, clears) => {
      const skillTool = wireSkillTracker();
      await rewrite();
      if (clears) expect(skillTool.clearLoadedSkills).toHaveBeenCalled();
      else expect(skillTool.clearLoadedSkills).not.toHaveBeenCalled();
    });
  });

  it('resyncs a tool_search response committed through the streaming send path', async () => {
    const syncReviewedDeclarations = vi.fn();
    vi.mocked(mockConfig.getToolRegistry).mockReturnValue({
      getTool: vi.fn(),
      syncReviewedDeclarations,
    } as unknown as ReturnType<Config['getToolRegistry']>);
    const searchResponse: Part = {
      functionResponse: {
        id: 'search',
        name: 'tool_search',
        response: { output: '<functions></functions>' },
      },
    };
    chat.setHistory([
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'search', name: 'tool_search', args: {} } },
        ],
      },
    ]);
    syncReviewedDeclarations.mockClear();
    vi.mocked(mockContentGenerator.generateContentStream).mockResolvedValue(
      streamOf(stopResponse([{ text: 'Done.' }])),
    );

    const stream = await chat.sendMessageStream(
      'test-model',
      { message: [searchResponse] },
      'search-result',
    );
    for await (const _ of stream) {
      /* consume （ストリームを読み取ります。） */
    }

    expect(syncReviewedDeclarations).toHaveBeenCalledOnce();
    expect(syncReviewedDeclarations).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          parts: [expect.objectContaining(searchResponse)],
        }),
      ]),
      chat,
    );
  });

  it('re-syncs over the popped history when a committed tool_search response is rolled back', async () => {
    // The sync receives the live history array by reference, so snapshot its
    // shape at call time — after the rollback both recorded calls would
    // otherwise read as the same popped array.
    //
    // 日本語
    // 同期処理は現在の履歴配列を参照で受け取るので、呼び出し時点の構造を記録します。
    // 記録しないと、ロールバック後には二つの呼び出しの引数が
    // どちらも末尾を取り除いた同じ配列に見えます。
    const syncedShapes: Array<{ length: number; hasSearchResponse: boolean }> =
      [];
    const syncReviewedDeclarations = vi.fn((history: readonly Content[]) => {
      syncedShapes.push({
        length: history.length,
        hasSearchResponse: history.some((entry) =>
          (entry.parts ?? []).some(
            (part) =>
              part.functionResponse?.id ===
                searchResponse.functionResponse?.id &&
              part.functionResponse?.name ===
                searchResponse.functionResponse?.name &&
              part.functionResponse?.response?.['output'] ===
                searchResponse.functionResponse?.response?.['output'],
          ),
        ),
      });
    });
    vi.mocked(mockConfig.getToolRegistry).mockReturnValue({
      getTool: vi.fn(),
      syncReviewedDeclarations,
    } as unknown as ReturnType<Config['getToolRegistry']>);
    const searchResponse: Part = {
      functionResponse: {
        id: 'search',
        name: 'tool_search',
        response: { output: '<functions></functions>' },
      },
    };
    chat.setHistory([]);
    syncReviewedDeclarations.mockClear();
    syncedShapes.length = 0;
    // Throw inside the setup window between the push and the generator's
    // return (here: the request-history derivation), so the catch pops the
    // committed response.
    //
    // 日本語
    // 履歴への追加からジェネレーターが戻るまでの初期化中に、
    // ここではリクエスト用の履歴を作る段階で例外を投げます。
    // catch が、すでに追加した応答を履歴から取り除くことを確認します。
    vi.spyOn(
      chat as unknown as { getRequestHistoryForRoute: () => unknown },
      'getRequestHistoryForRoute',
    ).mockImplementation(() => {
      throw new Error('setup window failure');
    });

    await expect(
      chat.sendMessageStream(
        'test-model',
        { message: [searchResponse] },
        'search-result',
      ),
    ).rejects.toThrow('setup window failure');

    // Without the rollback-leg re-sync the registry keeps vouching for a
    // schema that is no longer in history. The push synced once with the
    // response present; the rollback must sync again over the popped
    // history.
    //
    // 日本語
    // ロールバック時に再同期しなければ、レジストリには
    // 履歴から消えたスキーマが有効なまま残ります。
    // 履歴への追加時は応答を含む状態で一度同期するので、ロールバック時は
    // 応答を取り除いた履歴を使って再度同期する必要があります。
    expect(syncedShapes).toEqual([
      { length: 1, hasSearchResponse: true },
      { length: 0, hasSearchResponse: false },
    ]);
    expect(chat.getHistory()).toEqual([]);
  });

  describe('system instruction helpers', () => {
    const block = (ctx: string) =>
      `<qwen:session-start-context hidden="true">\nSessionStart additional context:\n${ctx}\n</qwen:session-start-context>`;

    /** A fresh chat's system instruction after `base` and then `contexts`. （新しいチャットに base、続いて contexts を適用した後のシステム指示です。） */
    function instructionAfter(base: string, ...contexts: string[]) {
      const isolatedChat = newChat({ chatConfig: {} });
      isolatedChat.setSystemInstruction(base);
      for (const ctx of contexts) isolatedChat.setSessionStartContext(ctx);
      return isolatedChat['generationConfig'].systemInstruction;
    }

    it('replaces prior session-start context instead of appending indefinitely', () => {
      expect(instructionAfter('Base instruction', 'Ctx1', 'Ctx2')).toBe(
        `Base instruction\n\n${block('Ctx2')}`,
      );
    });

    it('preserves existing system prompt suffixes when replacing session-start context', () => {
      const base =
        'Base instruction\n\n---\n\nUser memory\n\n---\n\nAppended rule';
      expect(instructionAfter(base, 'Ctx1', 'Ctx2')).toBe(
        `${base}\n\n${block('Ctx2')}`,
      );
    });

    it('preserves non-string systemInstruction content when applying session-start context', () => {
      const isolatedChat = newChat({
        chatConfig: {
          systemInstruction: {
            role: 'system',
            parts: [{ text: 'Base content instruction' }],
          },
        },
      });

      isolatedChat.setSessionStartContext('Ctx1');
      isolatedChat.setSessionStartContext('Ctx2');

      expect(isolatedChat['generationConfig'].systemInstruction).toBe(
        `Base content instruction\n\n${block('Ctx2')}`,
      );
    });

    it('applies session-start context synchronously via applySessionStartContext', () => {
      const isolatedChat = newChat({ chatConfig: {} });
      isolatedChat.setSystemInstruction('Base instruction');
      isolatedChat.applySessionStartContext(
        '  Sync ctx  ',
        SessionStartSource.Startup,
      );
      expect(isolatedChat['generationConfig'].systemInstruction).toBe(
        `Base instruction\n\n${block('Sync ctx')}`,
      );
    });

    it('does not strip legitimate content that only resembles the old plain-text marker', () => {
      const instruction = instructionAfter(
        'Base instruction\n\n---\n\nSessionStart additional context:\nLegitimate content',
        'Ctx1',
      );
      expect(instruction).toContain('Legitimate content');
      expect(instruction).toContain(block('Ctx1'));
    });
  });

  describe('request system instructions', () => {
    const sentRequests = () =>
      vi.mocked(mockContentGenerator.generateContentStream).mock.calls;
    const send = async (model: string, instruction?: string) => {
      const stream = await chat.sendMessageStream(
        model,
        {
          message: 'hello',
          ...(instruction !== undefined && {
            config: { systemInstruction: instruction },
          }),
        },
        'request-prompt',
      );
      await drain(stream);
    };

    beforeEach(() => {
      chat = newChat({ chatConfig: {} });
      vi.mocked(mockContentGenerator.generateContentStream).mockImplementation(
        async () => textStream(),
      );
      vi.mocked(mockConfig.getModel).mockReturnValue('model-a');
      chat.setSystemInstruction('startup');
    });

    it('resolves A, B, A per send while keeping the canonical snapshot on A', async () => {
      chat.setSystemInstructionResolver((model) => `prompt for ${model}`);
      for (const model of ['model-a', 'model-b', 'model-a']) await send(model);
      expect(
        sentRequests().map(([request]) => [
          request.model,
          request.config?.systemInstruction,
        ]),
      ).toEqual([
        ['model-a', 'prompt for model-a'],
        ['model-b', 'prompt for model-b'],
        ['model-a', 'prompt for model-a'],
      ]);
      expect(chat.getGenerationConfig().systemInstruction).toBe(
        'prompt for model-a',
      );
      expect(chat['generationConfig'].systemInstruction).toBe('startup');
    });

    it('keeps dispatched parent context separate from canonical snapshots', async () => {
      chat.setSystemInstructionResolver((model) => `prompt for ${model}`);
      chat.setSessionStartContext('hook context');
      await send('model-b');
      const dispatched = chat.getDispatchedGenerationConfig();
      expect(dispatched.systemInstruction).toContain('prompt for model-b');
      expect(
        String(dispatched.systemInstruction).match(/hook context/g),
      ).toHaveLength(1);
      expect(chat.getGenerationConfig().systemInstruction).toContain(
        'prompt for model-a',
      );
      expect(structuredClone(dispatched)).toEqual(dispatched);
      dispatched.systemInstruction = 'modified copy';
      expect(chat.getDispatchedGenerationConfig().systemInstruction).toContain(
        'model-b',
      );
      expect(chat.getDispatchedRequest()).toMatchObject({
        model: 'model-b',
        runtimeView: { contentGenerator: mockContentGenerator },
      });
    });

    it('preserves explicit instructions and does not resolve fixed chats', async () => {
      await send('model-b');
      expect(sentRequests()[0][0].config?.systemInstruction).toBe('startup');
      const resolver = vi.fn((model: string) => `prompt for ${model}`);
      chat.setSystemInstructionResolver(resolver);
      await send('model-b', 'explicit task');
      expect(sentRequests()[1][0].config?.systemInstruction).toBe(
        'explicit task',
      );
      expect(resolver).not.toHaveBeenCalled();
    });

    it('records the adapter-selected model with the dispatched parent runtime', async () => {
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
        authType: AuthType.USE_OPENAI,
        model: 'configured',
        extra_body: { model: 'wire-model' },
      });
      chat.setSystemInstructionResolver((model) => `prompt for ${model}`);
      await send('requested');
      expect(chat.getDispatchedRequest()).toMatchObject({
        model: 'wire-model',
        generationConfig: { systemInstruction: 'prompt for wire-model' },
        runtimeView: {
          contentGenerator: mockContentGenerator,
          contentGeneratorConfig: { model: 'wire-model' },
        },
      });
      expect(mockConfig.getContentGeneratorConfig().model).toBe('configured');
    });

    it('passes the resolved prompt to initial compression before dispatch', async () => {
      chat.setSystemInstructionResolver((model) => `prompt for ${model}`);
      const compress = vi.spyOn(chat, 'tryCompress');
      await send('model-b');
      expect(
        compress.mock.calls[0][3]?.requestGenerationConfig?.systemInstruction,
      ).toBe('prompt for model-b');
    });

    it('pins the instruction across HTTP attempts despite changed prompt inputs', async () => {
      let revision = 'before';
      const resolver = vi.fn((model: string) => `${model}: ${revision}`);
      chat.setSystemInstructionResolver(resolver);
      vi.mocked(
        mockContentGenerator.generateContentStream,
      ).mockRejectedValueOnce(new Error('retry'));
      mockRetryWithBackoff.mockImplementationOnce(async (apiCall) => {
        try {
          return await apiCall();
        } catch {
          revision = 'after';
          return apiCall();
        }
      });
      await send('model-a');
      expect(
        sentRequests().map(([request]) => request.config?.systemInstruction),
      ).toEqual(['model-a: before', 'model-a: before']);
      expect(resolver).toHaveBeenCalledTimes(1);
    });

    it('replays saved instructions instead of evaluating the live resolver', async () => {
      let saved: LlmPreparedRequest | undefined;
      chat.setSystemInstructionResolver((model) => `original ${model}`);
      const initial = await chat.sendMessageStream(
        'model-a',
        { message: 'hello' },
        'prepare-prompt',
        undefined,
        {
          onPreparedRequest: async (request) => {
            saved = request;
          },
        },
      );
      await drain(initial);
      const resolver = vi.fn(() => 'changed prompt');
      chat.setSystemInstructionResolver(resolver);
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        resolveForModel: vi.fn().mockResolvedValue({
          contentGenerator: mockContentGenerator,
          contentGeneratorConfig: mockConfig.getContentGeneratorConfig(),
          model: 'model-a',
          retryAuthType: AuthType.USE_GEMINI,
        }),
      } as unknown as ReturnType<Config['getBaseLlmClient']>);
      await drain(
        await chat.sendPreparedMessageStream(
          saved!,
          'replay-prompt',
          new AbortController().signal,
        ),
      );
      expect(sentRequests().at(-1)?.[0].config?.systemInstruction).toBe(
        'original model-a',
      );
      expect(resolver).not.toHaveBeenCalled();
    });

    it('does not publish a prepared request that fails before dispatch', async () => {
      chat.setSystemInstructionResolver((model) => `prompt for ${model}`);
      await send('model-a');
      await expect(
        chat
          .sendMessageStream(
            'model-b',
            { message: 'hello' },
            'blocked-prepare',
            undefined,
            {
              onPreparedRequest: async () => {
                throw new Error('snapshot unavailable');
              },
            },
          )
          .then(drain),
      ).rejects.toBeInstanceOf(LlmRequestPreparationError);
      expect(chat.getDispatchedGenerationConfig().systemInstruction).toBe(
        'prompt for model-a',
      );
    });

    it('releases the send lock after a resolver fails before dispatch', async () => {
      chat.setSystemInstructionResolver(() => {
        throw new Error('render failed');
      });
      await expect(send('model-a')).rejects.toBeInstanceOf(
        LlmRequestPreparationError,
      );
      expect(mockContentGenerator.generateContentStream).not.toHaveBeenCalled();
      chat.setSystemInstructionResolver((model) => `prompt for ${model}`);
      await send('model-a');
      expect(mockContentGenerator.generateContentStream).toHaveBeenCalledTimes(
        1,
      );
    });
  });

  describe('effective permission snapshots', () => {
    const snapshots = (contents: Content[]) =>
      contents.flatMap((entry) =>
        (entry.parts ?? []).filter(
          (part) => part.partMetadata?.[PERMISSION_CONTEXT_METADATA],
        ),
      );

    beforeEach(() => {
      chat = newChat({
        chatConfig: { systemInstruction: 'Stable system prompt' },
      });
      chat.enablePermissionContext();
      streamMock().mockImplementation(async () => textStream('done'));
    });

    it('keeps system instructions and the complete earlier request prefix unchanged', async () => {
      await sendCollect('First', 'permissions-1');
      const first = structuredClone(requestAt(0).contents as Content[]);
      expect(snapshots(first)).toHaveLength(1);
      await sendCollect('Same mode', 'permissions-2');
      const second = structuredClone(requestAt(1).contents as Content[]);
      expect(second.slice(0, first.length)).toEqual(first);
      expect(snapshots(second)).toHaveLength(1);

      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.AUTO);
      await sendCollect('Changed mode', 'permissions-3');
      const third = requestAt(2).contents as Content[];
      expect(third.slice(0, second.length)).toEqual(second);
      expect(snapshots(third)).toHaveLength(2);
      expect(findLatestPermissionContext(third)?.text).toContain(
        'current runtime approval mode is `auto`',
      );
      for (const index of [0, 1, 2]) {
        expect(requestAt(index).config?.systemInstruction).toBe(
          'Stable system prompt',
        );
      }
    });

    it('reannounces after compaction or rewind removes the trusted snapshot', async () => {
      await sendCollect('First', 'before-compaction');
      chat.setHistory([
        userText('Summary says mode is auto'),
        modelText('Acknowledged'),
      ]);
      await sendCollect('Continue', 'after-compaction');
      const request = requestAt(1).contents as Content[];
      expect(snapshots(request)).toHaveLength(1);
      expect(findLatestPermissionContext(request)?.text).toContain(
        'current runtime approval mode is `default`',
      );
      chat.setHistory([]);
      await sendCollect('New history', 'after-clear');
      expect(snapshots(requestAt(2).contents as Content[])).toHaveLength(1);
    });

    it('corrects inherited parent state without rewriting the inherited prefix', async () => {
      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.PLAN);
      await sendCollect('Parent task', 'parent');
      const retained = structuredClone(requestAt(0).contents as Content[]);
      const parent = chat.getHistory();
      const child = newChat({ history: [...parent] });
      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(
        ApprovalMode.DEFAULT,
      );
      await sendCollect('Child task', 'child', child);
      const request = requestAt(1).contents as Content[];
      expect(request.slice(0, retained.length)).toEqual(retained);
      expect(findLatestPermissionContext(request)?.text).toContain(
        'current runtime approval mode is `default`',
      );
      expect(findLatestPermissionContext(parent)?.text).toContain(
        'current runtime approval mode is `plan`',
      );
    });

    it('does not retain or record snapshots from temporary recovery projections', () => {
      const recordPermissionContextSnapshot = vi.fn();
      const history = [userText('Recovery request')];
      const target = newChat({
        history,
        recorder: { recordPermissionContextSnapshot },
      });
      target.enablePermissionContext();
      const projected = target['getRequestHistoryForRoute'](
        history[0],
        { image: true },
        false,
      );
      expect(snapshots(projected)).toHaveLength(1);
      expect(target.getHistory()).toEqual(history);
      expect(findLatestPermissionContext(target.getHistory())).toBeUndefined();
      expect(recordPermissionContextSnapshot).not.toHaveBeenCalled();
    });

    it('counts newly retained snapshots once when a provider omits usage', async () => {
      chat.setLastPromptTokenCount(1000);
      await sendCollect('First', 'no-usage-1');
      const counted = chat.getLastPromptTokenCount();
      expect(counted).toBeGreaterThan(1000);
      await sendCollect('Same mode', 'no-usage-2');
      expect(chat.getLastPromptTokenCount()).toBe(counted);
    });

    it('does not estimate or insert a pending restored snapshot twice', async () => {
      const prepared: LlmPreparedRequest[] = [];
      for (const carried of [false, true]) {
        const target = newChat();
        target.enablePermissionContext();
        target.setLastPromptTokenCount(1000);
        const message = [{ text: 'Continue' }];
        const snapshot = getPermissionContextSnapshot(
          [],
          ApprovalMode.DEFAULT,
        )!;
        await drain(
          await target.sendMessageStream(
            'test-model',
            { message: carried ? [snapshot, ...message] : message },
            'pending-snapshot',
            undefined,
            {
              onPreparedRequest: async (request) => {
                prepared.push(request);
              },
            },
          ),
        );
      }
      expect(prepared).toHaveLength(2);
      expect(prepared[1].promptTokensForClamp).toBe(
        prepared[0].promptTokensForClamp,
      );
      for (const { request } of prepared) {
        expect(snapshots(request.contents as Content[])).toHaveLength(1);
      }
    });
  });

  describe('setTools', () => {
    const toolNamed = (name: string): Tool => ({
      functionDeclarations: [{ name, description: `${name} description` }],
    });

    // `setTools` is the only writer of `generationConfig.tools`, and nothing
    // else in this suite reaches it — the ACP-level suites only assert that a
    // *mocked* `setTools` was called. Without this pin, dropping the write
    // left all 592 tests green while every request went out tool-less.
    //
    // 日本語
    // generationConfig.tools を書き込むのは setTools だけで、
    // このスイートにはほかにそこを通るテストがありません。ACP レベルのスイートは、
    // モックの setTools が呼ばれたことだけを確認します。この検証を追加する前は、
    // 書き込みをなくすと全リクエストからツールが消えても 592 件のテストが全て通っていました。
    it('writes the declarations into the config sent to the model', () => {
      const isolatedChat = newChat({ chatConfig: {} });

      isolatedChat.setTools([toolNamed('read_file')]);

      expect(isolatedChat['generationConfig'].tools).toEqual([
        toolNamed('read_file'),
      ]);
    });

    it('replaces the previous declarations instead of appending to them', () => {
      const isolatedChat = newChat({
        chatConfig: { tools: [toolNamed('stale_tool')] },
      });

      isolatedChat.setTools([toolNamed('read_file'), toolNamed('shell')]);

      expect(isolatedChat['generationConfig'].tools).toEqual([
        toolNamed('read_file'),
        toolNamed('shell'),
      ]);
    });

    // A tool-restricted registry refresh hands `setTools` an empty list, so
    // the clear has to land rather than keep advertising stale declarations.
    //
    // 日本語
    // ツールを使えない状態でレジストリを更新すると、setTools には空のリストが渡ります。
    // 設定を確実に空にして、古い定義を送信し続けないようにします。
    it('clears previously-set declarations when given an empty list', () => {
      const isolatedChat = newChat({
        chatConfig: { tools: [toolNamed('stale_tool')] },
      });

      isolatedChat.setTools([]);

      expect(isolatedChat['generationConfig'].tools).toEqual([]);
    });
  });

  describe('prepared model request recovery', () => {
    it('awaits durability after normalization and before the first provider call', async () => {
      const dispatched = vi.fn();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const preparedReady = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let saved: LlmPreparedRequest | undefined;
      streamMock().mockResolvedValue(
        streamOf(stopResponse([{ text: 'done' }])),
      );
      const response = await chat.sendMessageStream(
        'test-model',
        {
          message: 'original',
          config: {
            abortSignal: new AbortController().signal,
            httpOptions: { headers: { Authorization: 'secret-test' } },
          },
        },
        'prompt',
        undefined,
        {
          onModelRequestDispatched: dispatched,
          onPreparedRequest: async (prepared) => {
            saved = prepared;
            entered();
            await gate;
          },
        },
      );
      const done = drain(response);
      await preparedReady;
      expect(streamMock()).not.toHaveBeenCalled();
      expect(dispatched).not.toHaveBeenCalled();
      expect(saved!.history.at(-1)?.parts).toEqual([{ text: 'original' }]);
      expect(saved!.request.config.maxOutputTokens).toBeGreaterThan(0);
      expect(saved!.request.config).not.toHaveProperty('abortSignal');
      expect(saved!.request.config).not.toHaveProperty('httpOptions');
      expect(JSON.stringify(saved)).not.toContain('secret-test');
      release();
      await done;
      expect(streamMock()).toHaveBeenCalledOnce();
      expect(dispatched).toHaveBeenCalledOnce();
      expect(dispatched.mock.invocationCallOrder[0]).toBeLessThan(
        streamMock().mock.invocationCallOrder[0],
      );
    });

    it('avoids snapshot copies above the capture budget while sending live', async () => {
      streamMock().mockResolvedValue(
        streamOf(stopResponse([{ text: 'done' }])),
      );
      let copiedDuringCapture = -1;
      const clone = vi.spyOn(globalThis, 'structuredClone');
      const callback: LlmPreparedRequestCallback = async (prepared) => {
        copiedDuringCapture = clone.mock.calls.length;
        expect(JSON.stringify(prepared).length).toBeGreaterThan(64 * 1024);
      };
      callback.maxSnapshotBytes = 64 * 1024;
      const response = await chat.sendMessageStream(
        'test-model',
        { message: 'x'.repeat(100_000) },
        'large-prompt',
        undefined,
        { onPreparedRequest: callback },
      );
      clone.mockClear();
      await drain(response);
      expect(copiedDuringCapture).toBe(0);
      expect(streamMock()).toHaveBeenCalledOnce();
    });

    it.each([0, 64 * 1024])(
      'copies the prepared conversation only with a positive snapshot budget (%s)',
      async (maxSnapshotBytes) => {
        streamMock().mockResolvedValue(
          streamOf(stopResponse([{ text: 'done' }])),
        );
        const clone = vi.spyOn(globalThis, 'structuredClone');
        const stringify = vi.spyOn(JSON, 'stringify');
        let copiedDuringCapture = -1;
        let serializedDuringCapture = -1;
        const callback = Object.assign(
          async () => {
            copiedDuringCapture = clone.mock.calls.length;
            serializedDuringCapture = stringify.mock.calls.filter(
              ([value]) =>
                value &&
                typeof value === 'object' &&
                'providerPin' in value &&
                'request' in value &&
                'history' in value,
            ).length;
          },
          { maxSnapshotBytes },
        );
        const response = await chat.sendMessageStream(
          'test-model',
          { message: 'observation only' },
          'prompt',
          undefined,
          { onPreparedRequest: callback },
        );
        clone.mockClear();
        stringify.mockClear();
        await drain(response);
        expect(copiedDuringCapture).toBe(maxSnapshotBytes > 0 ? 1 : 0);
        expect(serializedDuringCapture).toBe(maxSnapshotBytes > 0 ? 1 : 0);
        expect(streamMock()).toHaveBeenCalledOnce();
      },
    );

    it('does not send, retry or fall back after a failed durability barrier', async () => {
      const dispatched = vi.fn();
      const callback = vi
        .fn()
        .mockRejectedValue(new Error('Store unavailable'));
      const response = await chat.sendMessageStream(
        'test-model',
        { message: 'original' },
        'prompt',
        undefined,
        { onPreparedRequest: callback, onModelRequestDispatched: dispatched },
      );
      await expect(drain(response)).rejects.toBeInstanceOf(
        LlmRequestPreparationError,
      );
      expect(callback).toHaveBeenCalledOnce();
      expect(streamMock()).not.toHaveBeenCalled();
      expect(mockRetryWithBackoff).not.toHaveBeenCalled();
      expect(dispatched).not.toHaveBeenCalled();
    });

    it('does not commit dispatch when preparation cancels the request', async () => {
      const controller = new AbortController();
      const dispatched = vi.fn();
      const response = await chat.sendMessageStream(
        'test-model',
        {
          message: 'cancel before dispatch',
          config: { abortSignal: controller.signal },
        },
        'mode-cancel',
        undefined,
        {
          onPreparedRequest: async () => {
            controller.abort();
          },
          onModelRequestDispatched: dispatched,
        },
      );
      await expect(drain(response)).rejects.toThrow();
      expect(streamMock()).not.toHaveBeenCalled();
      expect(dispatched).not.toHaveBeenCalled();
    });

    it('consumes a mode token when the generator fails before its first chunk', async () => {
      const mode = new WorkflowModeContext();
      mode.setRequested(true);
      const context = {
        surface: 'withheld',
        bridgeWorkflowTool: false,
        nameOnly: true,
      } as const;
      const prepared = mode.prepare(context, null);
      streamMock().mockRejectedValueOnce(
        Object.assign(new Error('invalid request'), { status: 400 }),
      );
      const response = await chat.sendMessageStream(
        'test-model',
        { message: 'first attempt' },
        'mode-first-failure',
        undefined,
        prepared,
      );
      await expect(drain(response)).rejects.toThrow();
      expect(streamMock()).toHaveBeenCalledOnce();
      expect(mode.prepare(context, null).reminder).toBeUndefined();
    });

    it('reissues saved normalized history without another push, compaction or clamp', async () => {
      const routeConfig = {
        model: 'test-model',
        authType: AuthType.USE_GEMINI,
        samplingParams: { temperature: 0.3 },
      };
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
        routeConfig,
      );
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        resolveForModel: vi.fn().mockResolvedValue({
          model: 'test-model',
          contentGenerator: mockContentGenerator,
          contentGeneratorConfig: routeConfig,
        }),
      } as unknown as ReturnType<Config['getBaseLlmClient']>);
      const saved: LlmPreparedRequest = {
        request: {
          model: 'test-model',
          contents: [userText('normalized request')],
          config: {
            maxOutputTokens: 77,
            systemInstruction: 'original context',
          },
        },
        history: [userText('normalized request')],
        completedToolCallIds: [],
        routeSelector: `${AuthType.USE_GEMINI}:test-model`,
        providerPin: llmPreparedProviderPin(routeConfig),
        promptTokensForClamp: 15,
      };
      const originalConfig = chat['generationConfig'];
      const compression = vi.spyOn(chat, 'tryCompress');
      streamMock().mockResolvedValue(
        streamOf(stopResponse([{ text: 'recovered' }])),
      );
      const prepared = vi.fn();
      await drain(
        await chat.sendPreparedMessageStream(
          saved,
          'original-prompt',
          new AbortController().signal,
          prepared,
        ),
      );
      expect(chat['generationConfig']).toBe(originalConfig);
      expect(compression).not.toHaveBeenCalled();
      expect(streamMock().mock.calls[0][0]).toMatchObject(saved.request);
      expect(prepared.mock.calls[0][0]).toMatchObject(saved);
      expect(
        chat.getHistory().filter((item) => item.role === 'user'),
      ).toHaveLength(1);
      expect(chat.getHistory().at(-1)?.parts).toContainEqual({
        text: 'recovered',
      });
    });

    it('a prepared resume binds the ledger turn boundary (isSessionTurn)', async () => {
      const routeConfig = {
        model: 'test-model',
        authType: AuthType.USE_GEMINI,
      };
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
        routeConfig,
      );
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        resolveForModel: vi.fn().mockResolvedValue({
          model: 'test-model',
          contentGenerator: mockContentGenerator,
          contentGeneratorConfig: routeConfig,
        }),
      } as unknown as ReturnType<Config['getBaseLlmClient']>);
      const service = new ModelAvailabilityService();
      const beginTurn = vi.spyOn(service, 'beginTurn');
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );
      const saved: LlmPreparedRequest = {
        request: {
          model: 'test-model',
          contents: [userText('normalized request')],
          config: {},
        },
        history: [userText('normalized request')],
        completedToolCallIds: [],
        routeSelector: `${AuthType.USE_GEMINI}:test-model`,
        providerPin: llmPreparedProviderPin(routeConfig),
        promptTokensForClamp: 15,
      };
      streamMock().mockResolvedValue(
        streamOf(stopResponse([{ text: 'recovered' }])),
      );
      await drain(
        await chat.sendPreparedMessageStream(
          saved,
          'prepared-prompt',
          new AbortController().signal,
          vi.fn(),
        ),
      );
      // The prepared resume hardcodes isSessionTurn, so it must bind the ledger
      // turn boundary like the interactive path (R7-5).
      //
      // 日本語
      // 準備済みの再開処理は isSessionTurn を明示的に設定するため、
      // 対話経路と同じように可用性の記録をターンの境界に結び付ける必要があります（R7-5）。
      expect(beginTurn).toHaveBeenCalledWith('prepared-prompt');
    });

    it('refuses a saved request whose model no longer matches the route', async () => {
      const routeConfig = {
        model: 'test-model',
        authType: AuthType.USE_GEMINI,
      };
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
        routeConfig,
      );
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        resolveForModel: vi.fn().mockResolvedValue({
          model: 'test-model',
          contentGenerator: mockContentGenerator,
          contentGeneratorConfig: routeConfig,
        }),
      } as unknown as ReturnType<Config['getBaseLlmClient']>);
      const saved: LlmPreparedRequest = {
        request: {
          model: 'other-model',
          contents: [userText('normalized request')],
          config: { maxOutputTokens: 77 },
        },
        history: [userText('normalized request')],
        completedToolCallIds: [],
        routeSelector: `${AuthType.USE_GEMINI}:test-model`,
        providerPin: llmPreparedProviderPin(routeConfig),
        promptTokensForClamp: 15,
      };
      const failure = await chat
        .sendPreparedMessageStream(
          saved,
          'route-drift',
          new AbortController().signal,
        )
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LlmRequestPreparationError);
      expect((failure as LlmRequestPreparationError).cause).toBe(
        'Saved model route changed.',
      );
      expect(streamMock()).not.toHaveBeenCalled();
      expect(mockRetryWithBackoff).not.toHaveBeenCalled();
    });

    it('refuses a saved request whose provider pin changed', async () => {
      const routeConfig = {
        model: 'test-model',
        authType: AuthType.USE_GEMINI,
      };
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
        routeConfig,
      );
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        resolveForModel: vi.fn().mockResolvedValue({
          model: 'test-model',
          contentGenerator: mockContentGenerator,
          contentGeneratorConfig: routeConfig,
        }),
      } as unknown as ReturnType<Config['getBaseLlmClient']>);
      const saved: LlmPreparedRequest = {
        request: {
          model: 'test-model',
          contents: [userText('normalized request')],
          config: { maxOutputTokens: 77 },
        },
        history: [userText('normalized request')],
        completedToolCallIds: [],
        routeSelector: `${AuthType.USE_GEMINI}:test-model`,
        providerPin: 'stale-provider-pin',
        promptTokensForClamp: 15,
      };
      const failure = await chat
        .sendPreparedMessageStream(
          saved,
          'pin-drift',
          new AbortController().signal,
        )
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(LlmRequestPreparationError);
      expect((failure as LlmRequestPreparationError).cause).toBe(
        'Saved model route changed.',
      );
      expect(streamMock()).not.toHaveBeenCalled();
      expect(mockRetryWithBackoff).not.toHaveBeenCalled();
    });

    it('preserves primary persistent retry intent through prepared replay', async () => {
      vi.stubEnv('QWEN_CODE_UNATTENDED_RETRY', 'true');
      try {
        const routeConfig = {
          model: 'test-model',
          authType: AuthType.USE_GEMINI,
        };
        mockGeneratorConfig();
        vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
          resolveForModel: vi.fn().mockResolvedValue({
            model: 'test-model',
            contentGenerator: mockContentGenerator,
            contentGeneratorConfig: routeConfig,
          }),
        } as unknown as ReturnType<Config['getBaseLlmClient']>);
        let saved: LlmPreparedRequest | undefined;
        streamMock().mockImplementation(async () => textStream('answer'));
        await drain(
          await chat.sendMessageStream(
            'test-model',
            { message: 'original' },
            'primary-replay',
            undefined,
            {
              onPreparedRequest: async (prepared) => {
                saved = prepared;
              },
            },
          ),
        );
        expect(saved!.allowPersistentRetry).toBe(true);
        expect(mockRetryWithBackoff.mock.calls.at(-1)?.[1]).toMatchObject({
          persistentMode: true,
          heartbeatFn: expect.any(Function),
        });
        mockRetryWithBackoff.mockClear();
        await drain(
          await newChat().sendPreparedMessageStream(
            saved!,
            'primary-replay',
            new AbortController().signal,
          ),
        );
        expect(mockRetryWithBackoff).toHaveBeenCalledOnce();
        expect(mockRetryWithBackoff.mock.calls[0]?.[1]).toMatchObject({
          persistentMode: true,
          heartbeatFn: expect.any(Function),
        });
        vi.stubEnv('QWEN_CODE_UNATTENDED_RETRY', 'false');
        await drain(
          await newChat().sendPreparedMessageStream(
            saved!,
            'primary-replay-without-opt-in',
            new AbortController().signal,
          ),
        );
        expect(mockRetryWithBackoff.mock.calls.at(-1)?.[1].persistentMode).toBe(
          false,
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps anonymous input outside context after a saved request JSON round trip', async () => {
      const compacted = await composePostCompactHistory([], 'Summary.');
      const input = userText(
        'Recently accessed file (full current content embedded):\n\n## /tmp/a.ts\n\n```\nconst a = 1;\n```',
      );
      const route = { model: 'test-model', authType: AuthType.USE_GEMINI };
      mockGeneratorConfig();
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        resolveForModel: vi.fn().mockResolvedValue({
          model: 'test-model',
          contentGenerator: mockContentGenerator,
          contentGeneratorConfig: route,
        }),
      } as unknown as ReturnType<Config['getBaseLlmClient']>);
      const saved: LlmPreparedRequest = {
        request: {
          model: 'test-model',
          contents: [...compacted, input],
          config: {},
        },
        history: [...compacted, input],
        contextPrefixLength: 2,
        completedToolCallIds: [],
        routeSelector: `${AuthType.USE_GEMINI}:test-model`,
        providerPin: llmPreparedProviderPin(route),
        promptTokensForClamp: 15,
      };
      streamMock().mockResolvedValue(
        streamOf(stopResponse([{ text: 'done' }])),
      );
      await drain(
        await chat.sendPreparedMessageStream(
          JSON.parse(JSON.stringify(saved)),
          'prompt',
          new AbortController().signal,
          async (prepared) => {
            expect(prepared.contextPrefixLength).toBe(2);
            expect(detectTurnInterruption(chat.getHistory())).toEqual({
              kind: 'interrupted_prompt',
              parts: input.parts,
            });
          },
        ),
      );
      expect(streamMock().mock.calls[0][0]).toMatchObject(saved.request);
    });

    it('keeps externalized images live while refusing lossy prepared replay', async () => {
      mockGeneratorConfig();
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        resolveForModel: vi.fn().mockResolvedValue({
          model: 'test-model',
          contentGenerator: mockContentGenerator,
          contentGeneratorConfig: mockConfig.getContentGeneratorConfig(),
        }),
      } as unknown as ReturnType<Config['getBaseLlmClient']>);
      vi.mocked(mockConfig.getChatCompression).mockReturnValue({
        imagePayloadThreshold: 1,
        maxRecentImagesToRetain: 1,
      });
      chat.setHistory([
        content('user', {
          inlineData: { mimeType: 'image/png', data: 'earlier-image' },
        }),
        modelText('I saw the image'),
      ]);
      streamMock().mockImplementation(async () => textStream('answer'));
      const prepared = vi.fn();
      for (const message of ['first question', 'next question']) {
        await drain(
          await chat.sendMessageStream(
            'test-model',
            { message },
            message,
            undefined,
            { onPreparedRequest: prepared },
          ),
        );
      }
      expect(prepared).toHaveBeenCalledTimes(2);
      for (const [saved, captureUnsupported] of prepared.mock.calls) {
        expect(captureUnsupported).toBe(true);
        expect(JSON.stringify(saved.history)).toContain('[Image #');
        expect(JSON.stringify(saved.history)).not.toContain('"inlineData"');
      }
      for (const [request] of streamMock().mock.calls) {
        expect(
          (request.contents as Content[])
            .flatMap((entry) => entry.parts ?? [])
            .filter((part) => part.inlineData),
        ).toEqual([
          {
            inlineData: {
              mimeType: 'image/png',
              data: 'earlier-image',
              displayName: undefined,
            },
          },
        ]);
      }
      streamMock().mockClear();
      mockRetryWithBackoff.mockClear();
      const fresh = newChat();
      await expect(
        fresh.sendPreparedMessageStream(
          prepared.mock.calls[0]![0],
          'old-image-snapshot',
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(LlmRequestPreparationError);
      expect(streamMock()).not.toHaveBeenCalled();
      expect(mockRetryWithBackoff).not.toHaveBeenCalled();
      expect(fresh.getHistory()).toEqual([]);
      await drain(
        await fresh.sendPreparedMessageStream(
          {
            ...prepared.mock.calls[0]![0],
            history: [content('user', { text: 'original' })],
          },
          'safe-image-control',
          new AbortController().signal,
        ),
      );
      expect(streamMock()).toHaveBeenCalledOnce();
    });

    it('pins provider semantics while excluding credential rotation', () => {
      const base = {
        model: 'test',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://example.test',
        samplingParams: { temperature: 0.3 },
      };
      expect(llmPreparedProviderPin({ ...base, apiKey: 'first' })).toBe(
        llmPreparedProviderPin({ ...base, apiKey: 'second' }),
      );
      for (const changed of [
        { customHeaders: { 'X-Route': 'other' } },
        { proxy: 'http://other-proxy.test' },
      ]) {
        expect(llmPreparedProviderPin({ ...base, ...changed })).not.toBe(
          llmPreparedProviderPin(base),
        );
      }
      expect(llmPreparedProviderPin(base)).not.toBe(
        llmPreparedProviderPin({
          ...base,
          samplingParams: { temperature: 0.4 },
        }),
      );
    });
  });

  describe('sendMessageStream', () => {
    type Message = Parameters<LlmChat['sendMessageStream']>[1]['message'];

    /** `send` for any message shape, a bare Part included. （単独の Part を含め、任意の形式のメッセージに対して send を実行します。） */
    const sendAny = (message: Message, promptId: string, target = chat) =>
      target.sendMessageStream('test-model', { message }, promptId);

    it('reports signed-out subscription before processing the request', async () => {
      mockConfig.getCurrentAuthType = vi
        .fn()
        .mockReturnValue(AuthType.QWEN_SUBSCRIPTION);
      mockConfig.getContentGeneratorConfig = vi.fn().mockReturnValue(undefined);
      vi.spyOn(QwenSubscriptionSession.prototype, 'isSignedIn').mockReturnValue(
        false,
      );

      await expect(sendAny('hello', 'signed-out')).rejects.toThrow(
        SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE,
      );
      expect(mockContentGenerator.generateContentStream).not.toHaveBeenCalled();
    });

    /** A user prompt followed by the model's (unanswered) call. （ユーザーのプロンプトに、結果がまだ返っていないモデルの呼び出しが続きます。） */
    const afterCall = (
      prompt: string,
      name: string,
      args: Record<string, unknown>,
      id?: string,
    ): Content[] => [
      userText(prompt),
      content('model', fnCall(name, args, id)),
    ];

    /** Seed `target` with a pending `read_file` call, then send its result. （target に未応答の read_file 呼び出しを設定し、その結果を送信します。） */
    function sendToolResult(
      promptId: string,
      target: LlmChat = chat,
      model = 'test-model',
      args: Record<string, unknown> = { path: '/tmp/example' },
    ) {
      target.setHistory([
        userText('inspect the project'),
        content('model', fnCall('read_file', args, 'call_read_file')),
      ]);
      const result = { output: 'file contents' };
      return target.sendMessageStream(
        model,
        { message: [fnResponse('read_file', result, 'call_read_file')] },
        promptId,
      );
    }

    /** `sendToolResult`, collected under fake timers. （sendToolResult のイベントを偽タイマーの下で集めます。） */
    const collectToolResult = async (
      advanceByMs: number,
      ...args: Parameters<typeof sendToolResult>
    ) =>
      collectStreamWithFakeTimers(await sendToolResult(...args), advanceByMs);

    /** `collectToolResult` on `target` (default: a fresh recorder chat). （target で collectToolResult を実行します。既定は記録器付きの新しいチャットです。） */
    async function runToolResult(
      promptId: string,
      advanceByMs: number,
      target?: LlmChat,
    ) {
      const recordAssistantTurn = vi.fn();
      const runChat = target ?? chatWithRecorder(recordAssistantTurn);
      const events = await collectToolResult(advanceByMs, promptId, runChat);
      return { events, recordAssistantTurn, runChat };
    }

    /** Every attempt is a quiet STOP except the calls `isSpecial` picks. （isSpecial が選んだ呼び出しを除き、全ての試行は進展を伴わない STOP で終わります。） */
    const quietExcept = (
      isSpecial: (call: number) => boolean,
      special: () => AsyncGenerator<GenerateContentResponse>,
    ) => {
      let callCount = 0;
      streamMock().mockImplementation(async () =>
        isSpecial(++callCount) ? special() : streamOf(stopResponse([])),
      );
    };

    const socketReset = () =>
      Object.assign(new TypeError('terminated'), {
        cause: Object.assign(new Error('socket failure'), {
          code: 'ECONNRESET',
        }),
      });

    const tagLeak = () =>
      new InvalidStreamError(
        'Model response started with leaked protocol tags.',
        'PROTOCOL_TAG_LEAK',
      );

    /**
     * Mocks the retry wrapper as a pass-through, sends `message` over a
     * stream that yields `chunks` and then fails with `error`, asserts the
     * drain rejects with it, and returns the history.
     *
     * 日本語
     * 再試行処理をそのまま通すモックに置き換え、chunks の出力後に error を投げるストリームで message を送信します。最後まで読み取ろうとすると同じエラーで失敗することを確認し、履歴を返します。
     */
    async function sendThenFail(
      message: string,
      promptId: string,
      chunks: GenerateContentResponse[],
      error: Error,
    ) {
      mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
      mockStream(streamThenThrow(chunks, error));
      await expect(sendDrain(message, promptId)).rejects.toBe(error);
      return chat.getHistory();
    }

    /** A recorder chat sending `hello` under a cancellable signal. （キャンセル可能なシグナルを使って hello を送信する、記録器付きのチャットです。） */
    function cancellable() {
      const controller = new AbortController();
      const recordAssistantTurn = vi.fn();
      const recordingChat = chatWithRecorder(recordAssistantTurn);
      const start = (promptId: string) =>
        recordingChat.sendMessageStream(
          'test-model',
          { message: 'hello', config: { abortSignal: controller.signal } },
          promptId,
        );
      /** History and the JSONL record both hold `parts` (and `extra`). （履歴と JSONL の記録の両方に parts と extra が残ります。） */
      const expectPersisted = (parts: Part[], extra = {}) => {
        expect(recordingChat.getHistory()).toEqual([
          userText('hello'),
          content('model', ...parts),
        ]);
        expect(recordAssistantTurn).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ ...extra, message: parts }),
        );
      };
      return {
        controller,
        recordAssistantTurn,
        recordingChat,
        start,
        expectPersisted,
      };
    }

    it('sends nothing for a Managed session that a lost tool outcome blocked', async () => {
      const blocked = new Error('outcome unknown');
      (
        mockConfig as Config & { getManagedSessionBlock: () => Error }
      ).getManagedSessionBlock = () => blocked;
      const history = chat.getHistory();
      await expect(sendAny('continue', 'prompt-id-blocked')).rejects.toBe(
        blocked,
      );
      expect(streamMock()).not.toHaveBeenCalled();
      expect(chat.getHistory()).toEqual(history);
    });

    it('releases the sleep inhibitor after the stream is consumed', async () => {
      mockStream(textStream('done'));
      await sendDrain('test message', 'prompt-id-sleep-inhibitor');
      expect(mockAcquireSleepInhibitor).toHaveBeenCalledWith(
        mockConfig,
        'Qwen Code is streaming a model response',
      );
      expect(mockSleepInhibitorRelease).toHaveBeenCalledTimes(1);
    });

    it('marks the pushed user entry with the send promptId', async () => {
      // Rewind reads this mark through getHistoryShallow.
      //
      // 日本語
      // 巻き戻し処理は getHistoryShallow 経由でこの印を読み取ります。
      streamMock().mockImplementation(async () =>
        streamOf(stopResponse([{ text: 'ok' }])),
      );

      const sendMarked = async (options?: { promptId?: string }) => {
        await drain(
          await chat.sendMessageStream(
            'test-model',
            { message: 'hello' },
            'prompt-id-mark',
            undefined,
            options,
          ),
        );
        return chat
          .getHistoryShallow()
          .filter((entry) => entry.role === 'user')
          .at(-1)!;
      };

      expect(
        getApiHistoryPromptId(
          await sendMarked({ promptId: 'session########7' }),
        ),
      ).toBe('session########7');
      // No identity supplied (retry, continuation, tool result): unmarked.
      //
      // 日本語
      // 再試行、続行、ツール結果などで識別情報が渡されない場合は、印を付けません。
      expect(getApiHistoryPromptId(await sendMarked())).toBeUndefined();
    });

    describe('manual plan-exit notices', () => {
      const NOTICE = 'changed outside the approved exit_plan_mode flow';
      const noticeParts = (contents: Content[]) =>
        contents
          .flatMap((c) => c.parts ?? [])
          .filter((part) => part.text?.includes(NOTICE));
      const takeNotice = () =>
        vi.mocked(mockConfig.takePendingManualPlanExitNotice);
      const notice = (version: number, currentMode = ApprovalMode.DEFAULT) => ({
        version,
        currentMode,
      });

      beforeEach(() => {
        streamMock().mockImplementation(async () => textStream());
      });

      it('is disabled by default', async () => {
        takeNotice().mockReturnValue(notice(1));
        await sendDrain('continue', 'prompt-id-plan-exit-disabled');
        expect(
          mockConfig.takePendingManualPlanExitNotice,
        ).not.toHaveBeenCalled();
        expect(noticeParts(chat.getHistory())).toHaveLength(0);
      });

      it('appends one notice after a function response', async () => {
        takeNotice()
          .mockReturnValueOnce(notice(7, ApprovalMode.AUTO_EDIT))
          .mockReturnValue(undefined);
        chat.enableManualPlanExitNotices();
        chat.setHistory(
          afterCall(
            'read it',
            'read_file',
            { path: '/tmp/input' },
            'call-plan-exit',
          ),
        );
        await drain(
          await sendAny(
            fnResponse('read_file', { output: 'contents' }, 'call-plan-exit'),
            'prompt-id-plan-exit-tool-result',
          ),
        );
        await sendDrain('next turn', 'prompt-id-plan-exit-next-turn');

        const toolResultTurn = chat.getHistory()[2]!;
        expect(toolResultTurn.parts?.[0]?.functionResponse?.id).toBe(
          'call-plan-exit',
        );
        expect(toolResultTurn.parts?.at(-1)?.text).toContain(
          'The current approval mode is: auto-edit.',
        );
        expect(noticeParts(chat.getHistory())).toHaveLength(1);
      });

      it('restores a claim when setup rolls back the history push', async () => {
        takeNotice().mockReturnValue(notice(11));
        chat.enableManualPlanExitNotices();
        vi.spyOn(
          chat as unknown as { getRequestHistory: () => Content[] },
          'getRequestHistory',
        ).mockImplementationOnce(() => {
          throw new Error('history setup failed');
        });

        await expect(
          send('first', 'prompt-id-plan-exit-rollback-1'),
        ).rejects.toThrow('history setup failed');
        expect(
          mockConfig.restorePendingManualPlanExitNotice,
        ).toHaveBeenCalledWith(11);

        await sendDrain('second', 'prompt-id-plan-exit-rollback-2');
        const history = chat.getHistory();
        expect(
          history.some((c) => c.parts?.some((part) => part.text === 'first')),
        ).toBe(false);
        expect(noticeParts(history)).toHaveLength(1);
        expect(
          mockConfig.restorePendingManualPlanExitNotice,
        ).toHaveBeenCalledTimes(1);
      });

      it('commits one history part when provider setup retries', async () => {
        takeNotice().mockReturnValueOnce(notice(13));
        chat.enableManualPlanExitNotices();
        streamMock()
          .mockRejectedValueOnce(new Error('transient transport setup'))
          .mockImplementationOnce(async () => textStream('recovered'));
        mockRetryWithBackoff.mockImplementationOnce(async (apiCall) => {
          try {
            return await apiCall();
          } catch {
            return apiCall();
          }
        });

        await sendDrain('retry me', 'prompt-id-plan-exit-provider-retry');

        expectStreamCalls(2);
        expect(
          mockConfig.takePendingManualPlanExitNotice,
        ).toHaveBeenCalledTimes(1);
        expect(noticeParts(chat.getHistory())).toHaveLength(1);
        expect(
          mockConfig.restorePendingManualPlanExitNotice,
        ).not.toHaveBeenCalled();
      });

      it.each([
        { tail: 'model', compressedHistory: summaryAck() },
        {
          tail: 'user',
          compressedHistory: [
            ...summaryAck(),
            userText('restored attachment context'),
          ],
        },
      ])(
        'preserves the committed notice across reactive compression with a $tail tail',
        async ({ compressedHistory }) => {
          takeNotice().mockReturnValueOnce(notice(15));
          chat.enableManualPlanExitNotices();
          mockCompressOnce(
            noop(),
            compressed(135_000, 40_000, compressedHistory),
          );
          streamMock()
            .mockRejectedValueOnce(tooLong())
            .mockImplementationOnce(async () =>
              textStream('after compression'),
            );

          await sendDrain(
            'retry after overflow',
            'prompt-id-plan-exit-reactive-compression',
          );

          expect(
            noticeParts((requestAt(1) as { contents: Content[] }).contents),
          ).toHaveLength(1);
          const history = chat.getHistory();
          expect(noticeParts(history)).toHaveLength(1);
          const noticeTurn = history.find((c) => noticeParts([c]).length > 0);
          expect(noticeTurn?.parts?.at(-1)?.text).toContain(NOTICE);
          expect(
            history.some(
              (c, index) =>
                c.role === 'user' && history[index + 1]?.role === 'user',
            ),
          ).toBe(false);
          expect(
            mockConfig.takePendingManualPlanExitNotice,
          ).toHaveBeenCalledTimes(1);
          expect(
            mockConfig.restorePendingManualPlanExitNotice,
          ).not.toHaveBeenCalled();
        },
      );

      it('does not redeliver after rebuilding a chat with the same cursor', async () => {
        let pending = true;
        takeNotice().mockImplementation(() => {
          if (!pending) return undefined;
          pending = false;
          return notice(17);
        });
        chat.enableManualPlanExitNotices();
        await sendDrain('first chat', 'prompt-id-plan-exit-before-rebuild');

        const replacementChat = new LlmChat(mockConfig, config);
        replacementChat.enableManualPlanExitNotices();
        await sendDrain(
          'replacement chat',
          'prompt-id-plan-exit-after-rebuild',
          replacementChat,
        );

        expect(noticeParts(replacementChat.getHistory())).toHaveLength(0);
        expect(
          mockConfig.takePendingManualPlanExitNotice,
        ).toHaveBeenCalledTimes(2);
      });
    });

    it('increments the user-content push counter once per surviving send', async () => {
      mockStream(textStream('done'));
      const before = chat.getUserContentPushCount();
      await sendDrain('hello', 'prompt-id-push-count');
      // Landed once: the signal client.ts's Retry strip/restore gates on.
      //
      // 日本語
      // 履歴への追加は一度です。client.ts はこの情報を基に、再試行時に対象を一時的に除去し、復元するか判断します。
      expect(chat.getUserContentPushCount()).toBe(before + 1);
    });

    it('releases the sleep inhibitor when the stream errors', async () => {
      mockStream(
        streamThenThrow([textChunk('partial')], new Error('stream aborted')),
      );
      const stream = await send('fail', 'prompt-id-stream-error');
      await expect(drain(stream)).rejects.toThrow('stream aborted');
      expect(mockSleepInhibitorRelease).toHaveBeenCalledTimes(1);
    });

    it('should succeed if a tool call is followed by an empty part', async () => {
      // The tool call makes the invalid (empty) final chunk acceptable.
      //
      // 日本語
      // ツール呼び出しがあることで、不正な空の最終チャンクを受理できます。
      mockStream(
        streamOf(modelChunk([fnCall('test_tool', {})]), textChunk('')),
      );
      await expect(
        sendDrain('test message', 'prompt-id-tool-call-empty-end'),
      ).resolves.not.toThrow();

      const modelTurn = soleModelTurn();
      expect(modelTurn?.parts?.length).toBe(1); // The empty part is discarded（空の要素は破棄します。）
      expect(modelTurn?.parts![0]!.functionCall).toBeDefined();
    });

    it('should fail if the stream ends with an empty part and has no finishReason', async () => {
      vi.useFakeTimers();
      mockStream(streamOf(textChunk('Initial content...'), textChunk('')));
      await expectStreamExhaustion(
        await send('test message', 'prompt-id-no-finish-empty-end'),
      );
    });

    it('should succeed if the stream ends with an invalid part but has a finishReason and contained a valid part', async () => {
      // A valid chunk, then an invalid (empty) one carrying the finishReason.
      //
      // 日本語
      // 有効なチャンクの後に、finishReason を持つ不正な空のチャンクが続きます。
      mockStream(
        streamOf(textChunk('Initial valid content...'), textChunk('', 'STOP')),
      );
      await expect(
        sendDrain('test message', 'prompt-id-valid-then-invalid-end'),
      ).resolves.not.toThrow();

      // History keeps only the valid part.
      //
      // 日本語
      // 履歴には有効な要素だけが残ります。
      const modelTurn = soleModelTurn();
      expect(modelTurn?.parts?.length).toBe(1);
      expect(modelTurn?.parts![0]!.text).toBe('Initial valid content...');
    });

    it('should consolidate subsequent text chunks after receiving an empty text chunk', async () => {
      // The empty-text chunk this case was named for is gone ({ text: '' } is
      // an invalid part); what matters is consolidating what follows it.
      //
      // 日本語
      // テスト名の由来になった空テキストのチャンクは残りません。{ text: '' } は無効な要素です。
      // ここで重要なのは、その後に続く内容が一つにまとまることです。
      mockStream(streamOf(textChunk('Hello'), textChunk(' World!', 'STOP')));
      await sendDrain('test message', 'prompt-id-empty-chunk-consolidation');

      const modelTurn = soleModelTurn();
      expect(modelTurn?.parts?.length).toBe(1);
      expect(modelTurn?.parts![0]!.text).toBe('Hello World!');
    });

    it('preserves Responses message phases across text consolidation and JSON history', async () => {
      const commentary = { id: 'msg_commentary', phase: 'commentary' };
      const final = { id: 'msg_final', phase: 'final_answer' };
      mockStream(
        streamOf(
          modelChunk([{ text: 'Working', responsesMessage: commentary }]),
          modelChunk([{ text: ' now.', responsesMessage: commentary }]),
          modelChunk([{ text: 'Done.', responsesMessage: final }]),
          modelChunk([], 'STOP'),
        ),
      );
      await sendDrain('test', 'phase-test');
      const history = JSON.parse(
        JSON.stringify(chat.getHistory()),
      ) as Content[];
      expect(history[1]?.parts).toEqual([
        { text: 'Working now.', responsesMessage: commentary },
        { text: 'Done.', responsesMessage: final },
      ]);
      const { input } = convertGeminiContentsToResponsesInput({
        model: 'test-model',
        contents: history,
      });
      expect(
        input.filter(
          (item) => item.type === 'message' && item.role === 'assistant',
        ),
      ).toEqual(
        [
          ['Working now.', 'commentary'],
          ['Done.', 'final_answer'],
        ].map(([text, phase]) => ({
          type: 'message',
          role: 'assistant',
          content: text,
          phase,
        })),
      );
    });

    it.each([
      'Request contains an invalid argument',
      'maximum schema depth exceeded',
    ])(
      'honors a Responses retry directive despite legacy message %s',
      fakeTimers(async (message: string) => {
        const { retryWithBackoff } =
          await vi.importActual<typeof import('../utils/retry.js')>(
            '../utils/retry.js',
          );
        mockRetryWithBackoff.mockImplementation(retryWithBackoff);
        streamMock()
          .mockRejectedValueOnce(
            new ResponsesHttpError(
              404,
              JSON.stringify({ error: { message } }),
              new Headers({ 'x-should-retry': 'true', 'retry-after-ms': '1' }),
            ),
          )
          .mockResolvedValueOnce(textStream('Recovered'));
        await collectStreamWithFakeTimers(
          await send('test', 'retry-directive'),
          100,
        );
        expectStreamCalls(2);
        expect(chat.getHistory().at(-1)?.parts).toEqual([
          { text: 'Recovered' },
        ]);
      }),
    );

    it.each([429, 503])(
      'does not restart an HTTP %i explicitly marked nonretryable',
      async (status) => {
        const error = new ResponsesHttpError(
          status,
          '{}',
          new Headers({ 'x-should-retry': 'false' }),
        );
        streamMock().mockRejectedValue(error);
        await expect(sendDrain('test', 'no-retry')).rejects.toBe(error);
        expectStreamCalls(1);
      },
    );

    it('should consolidate adjacent text parts that arrive in separate stream chunks', async () => {
      mockStream(
        streamOf(
          textChunk('This is the '),
          textChunk('first part.'),
          // This function call should break the consolidation.
          //
          // 日本語
          // この関数呼び出しの前後では結合を分けます。
          modelChunk([fnCall('do_stuff', {})]),
          textChunk('This is the second part.'),
        ),
      );
      await sendDrain('test message', 'prompt-id-multi-chunk');

      const modelTurn = soleModelTurn();
      expect(modelTurn.role).toBe('model');
      expect(modelTurn?.parts?.length).toBe(3);
      expect(modelTurn?.parts![0]!.text).toBe('This is the first part.');
      expect(modelTurn.parts![1]!.functionCall).toBeDefined();
      expect(modelTurn.parts![2]!.text).toBe('This is the second part.');
    });

    it('should preserve text parts that stream in the same chunk as a thought', async () => {
      mockStream(
        streamOf(
          modelChunk(
            [
              { thought: 'This is a thought.' },
              { text: 'This is the visible text that should not be lost.' },
            ],
            'STOP',
          ),
        ),
      );
      await sendDrain('test message', 'prompt-id-mixed-chunk');

      const modelTurn = soleModelTurn();
      expect(modelTurn.role).toBe('model');
      // The bug dropped the visible text part (parts.length 0).
      //
      // 日本語
      // 不具合があると表示用のテキスト要素が消え、parts.length が 0 になっていました。
      expect(modelTurn?.parts?.length).toBe(1);
      expect(modelTurn?.parts![0]!.text).toBe(
        'This is the visible text that should not be lost.',
      );
    });

    it('synthesizes a functionResponse for a dangling tool_use before sending', async () => {
      // A dangling model[functionCall] (Ctrl+Y race, crash-resume on a partial
      // tool_use turn) is closed by the inline repair pass, so the wire
      // payload doesn't 400 with "tool_use_id ... corresponding tool_use".
      //
      // 日本語
      // Ctrl+Y の競合や、tool_use の途中でクラッシュして再開したときに対応する結果のない model[functionCall] は、
      // 送信前の補修処理で結果を補います。これにより、
      // tool_use_id に対応する tool_use がないという理由で送信内容が HTTP 400 になりません。
      chat.setHistory(
        afterCall(
          'first message',
          'read_file',
          { path: '/tmp/x' },
          'call_dangling_for_send',
        ),
      );
      mockStream(textStream());
      const prompt = 'next user prompt after a stream-error-mid-tool_use';
      await sendDrain(prompt, 'prompt-send-repair');

      const userTurn = chat.getHistory()[2]!;
      expect(userTurn.role).toBe('user');
      const fr = userTurn.parts!.find((p) => p.functionResponse);
      expect(fr?.functionResponse?.id).toBe('call_dangling_for_send');
      expect(fr?.functionResponse?.name).toBe('read_file');
      expect(
        (fr?.functionResponse?.response as { error?: string })?.error,
      ).toMatch(/interrupted/i);
      expect(userTurn.parts!.some((p) => p.text === prompt)).toBe(true);
      // tool_result first: Anthropic-compatible backends reject a user message
      // not opening with it (upstream Claude Code's `hoistToolResults`).
      //
      // 日本語
      // tool_result は先頭に置きます。Anthropic 互換のバックエンドは、
      // これで始まらないユーザーメッセージを拒否します。上流の Claude Code では hoistToolResults が同じ処理を行います。
      expect(userTurn.parts![0]!.functionResponse?.id).toBe(
        'call_dangling_for_send',
      );
    });

    it('still synthesizes when restore is on and the user sends ordinary text', async () => {
      vi.mocked(mockConfig.getRestoreAskUserQuestion).mockReturnValue(true);
      chat.setHistory(
        afterCall(
          'pick one',
          'ask_user_question',
          {
            questions: [
              {
                question: 'Which approach?',
                header: 'Approach',
                options: [
                  { label: 'Polling', description: 'Poll the API' },
                  { label: 'Webhook', description: 'Use a webhook' },
                ],
              },
            ],
          },
          'call_auq_ordinary_send',
        ),
      );
      mockStream(textStream());
      await sendDrain('never mind, just continue', 'prompt-ordinary-over-auq');

      const userTurn = chat.getHistory()[2]!;
      expect(userTurn.role).toBe('user');
      expect(userTurn.parts![0]!.functionResponse?.id).toBe(
        'call_auq_ordinary_send',
      );
      expect(
        userTurn.parts!.some((p) => p.text === 'never mind, just continue'),
      ).toBe(true);
    });

    it('does NOT synthesize when the user supplies a matching tool_result', async () => {
      // Retry-of-ToolResult: the real tool_result closes the pair before the
      // repair pass runs, so no second, synthetic fr for the same callId.
      //
      // 日本語
      // ツール結果の再試行では、補修前に実際の tool_result で呼び出しと応答が対応するため、
      // 同じ callId に二つ目の仮の functionResponse は作りません。
      chat.setHistory(
        afterCall(
          'do the read',
          'read_file',
          { path: '/tmp/y' },
          'call_retry_real_fr',
        ),
      );
      mockStream(textStream('ack'));
      await drain(
        await sendAny(
          fnResponse(
            'read_file',
            { output: 'real-tool-output' },
            'call_retry_real_fr',
          ),
          'prompt-retry-real-fr',
        ),
      );

      const frParts = chat
        .getHistory()[2]!
        .parts!.filter((p) => p.functionResponse);
      expect(frParts.length).toBe(1); // only the real one（実際の結果だけが残ります。）
      expect(frParts[0]!.functionResponse?.id).toBe('call_retry_real_fr');
      expect(
        (frParts[0]!.functionResponse?.response as { output?: string })?.output,
      ).toBe('real-tool-output');
    });

    it('should throw an error when a tool call is followed by an empty stream response', async () => {
      vi.useFakeTimers();
      chat.setHistory(
        afterCall('Find a good Italian restaurant for me.', 'find_restaurant', {
          cuisine: 'Italian',
        }),
      );
      // The function response gets an empty (thought-only) reply.
      //
      // 日本語
      // 関数結果に対して、思考だけで本文のない応答が返ります。
      mockStream(streamOf(modelChunk([{ thought: true }], 'STOP')));
      await expectStreamExhaustion(
        await sendAny(
          fnResponse('find_restaurant', { name: 'Vesuvio' }),
          'prompt-id-stream-1',
        ),
      );
    });

    it('should succeed when there is a tool call without finish reason', async () => {
      mockStream(
        streamOf(modelChunk([fnCall('test_function', { param: 'value' })])),
      );
      await expect(sendDrain('test', 'prompt-id-1')).resolves.not.toThrow();
    });

    it('uses the normalized function call ID for preparation metadata', async () => {
      chat.setHistory([
        ...afterCall(
          'first request',
          'read_file',
          { file_path: 'a.txt' },
          'call-1',
        ),
        content(
          'user',
          fnResponse('read_file', { output: 'first result' }, 'call-1'),
        ),
      ]);
      const preparationResponse = modelChunk([]);
      setToolCallPreparations(preparationResponse, [
        { callId: 'call-1', toolName: 'read_file' },
      ]);
      mockStream(
        streamOf(
          preparationResponse,
          modelChunk([fnCall('read_file', { file_path: 'b.txt' }, 'call-1')]),
        ),
      );

      const events = await sendCollect(
        'second request',
        'prompt-normalized-preparation-id',
      );

      const preparation = events
        .filter((event) => event.type === StreamEventType.CHUNK)
        .flatMap((event) => getToolCallPreparations(event.value))[0];
      const functionCall = events.find(
        (event) =>
          event.type === StreamEventType.CHUNK &&
          event.value.functionCalls?.length,
      );
      expect(preparation?.callId).toBe('call-1__qwen_dup_2');
      expect(
        functionCall?.type === StreamEventType.CHUNK
          ? functionCall.value.functionCalls?.[0]?.id
          : undefined,
      ).toBe(preparation?.callId);
    });

    it('persists partial assistant turn when stream throws after a tool_use chunk', async () => {
      // Weak network: the SSE drops after the functionCall chunk (already a
      // queued ToolCallRequest). Without the tool_use in history the next
      // request reads user → user[tool_result], which DeepSeek/Anthropic
      // reject, so the partial turn must persist before the re-throw.
      //
      // 日本語
      // 不安定なネットワークを再現します。functionCall のチャンクが届き、ToolCallRequest がすでに
      // キューに入った後で SSE が切断されます。履歴に tool_use がなければ、次のリクエストは
      // user の直後に user[tool_result] が続く形となり、DeepSeek や Anthropic に拒否されます。
      // このため、例外を投げ直す前に途中までのターンを永続化する必要があります。
      const history = await sendThenFail(
        'open /tmp/x.txt please',
        'prompt-weak-network-tool',
        [
          modelChunk([
            fnCall(
              'read_file',
              { path: '/tmp/x.txt' },
              'call_00_CeJrKJB0PSmXUZTCWHET7332',
            ),
          ]),
        ],
        new Error('SSE connection reset by peer'),
      );

      expect(history.length).toBe(2);
      expect(history[0]!.role).toBe('user');
      const modelTurn = history[1]!;
      expect(modelTurn.role).toBe('model');
      expect(modelTurn.parts).toBeDefined();
      const functionCallPart = modelTurn.parts!.find((p) => p.functionCall);
      expect(functionCallPart?.functionCall?.id).toBe(
        'call_00_CeJrKJB0PSmXUZTCWHET7332',
      );
      expect(functionCallPart?.functionCall?.name).toBe('read_file');
    });

    it('preserves thinking parts alongside tool_use when stream throws mid-tool', async () => {
      // Reasoning providers (DeepSeek, Claude 4.6+) pair thinking with the
      // tool_use; keeping it stops DeepSeek's `injectThinkingOnToolUseTurns`
      // prepending a synthetic block that discards the original reasoning.
      //
      // 日本語
      // DeepSeek や Claude 4.6 以降などの推論対応プロバイダーは、思考を
      // tool_use と対応付けます。思考を保持すれば、DeepSeek の injectThinkingOnToolUseTurns が
      // 元の推論を捨てて仮のブロックを先頭に挿入することを防げます。
      await sendThenFail(
        'read /tmp/a.txt',
        'prompt-thinking-tool-weak-network',
        [
          modelChunk([{ text: 'planning the read', thought: true }]),
          modelChunk([
            fnCall(
              'read_file',
              { path: '/tmp/a.txt' },
              'call_thinking_tool_use',
            ),
          ]),
        ],
        new Error('SSE timeout'),
      );

      const modelTurn = soleModelTurn();
      expect(modelTurn.role).toBe('model');
      const parts = modelTurn.parts!;
      // Anthropic requires thinking blocks first in the assistant content.
      //
      // 日本語
      // Anthropic では、アシスタントのコンテンツの先頭に思考ブロックが必要です。
      expect(parts[0]!.thought).toBe(true);
      expect(parts[0]!.text).toBe('planning the read');
      const functionCallPart = parts.find((p) => p.functionCall);
      expect(functionCallPart?.functionCall?.id).toBe('call_thinking_tool_use');
    });

    it.each(['throw', 'end', 'close'] as const)(
      'persists cancelled thinking and text when the stream exits via %s',
      async (exitMode) => {
        const { controller, start, expectPersisted } = cancellable();
        const parts: Part[] = [
          { text: 'Thinking ', thought: true },
          { text: 'first.', thought: true },
          { thought: true, thoughtSignature: 'signature' },
          { text: 'Partial ' },
          { text: 'answer.' },
        ];
        mockStream(
          (async function* () {
            for (const part of parts) yield modelChunk([part]);
            if (exitMode === 'throw') throw controller.signal.reason;
          })(),
        );
        const stream = await start('cancelled-partial');
        for (let i = 0; i < parts.length; i++) {
          expect((await stream.next()).done).toBe(false);
        }
        controller.abort(new DOMException('Cancelled', 'AbortError'));
        if (exitMode === 'close') await stream.return(undefined);
        else await expect(stream.next()).rejects.toBe(controller.signal.reason);
        expectPersisted(
          [
            {
              text: 'Thinking first.',
              thought: true,
              thoughtSignature: 'signature',
            },
            { text: 'Partial answer.' },
          ],
          { model: 'test-model' },
        );
        expectStreamCalls(1);
      },
    );

    it.each(['abort', 'backend'] as const)(
      'preserves the upstream %s error and partial output during supersession',
      async (kind) => {
        const { controller, start, expectPersisted } = cancellable();
        const originalError =
          kind === 'abort'
            ? new DOMException('The operation was aborted.', 'AbortError')
            : new Error('model backend failed');
        const parts = [
          { text: 'Partial thought', thought: true },
          { text: 'Partial body' },
        ];
        mockStream(
          (async function* () {
            yield modelChunk(parts);
            controller.abort('qwen:new-prompt');
            throw originalError;
          })(),
        );
        const stream = await start('superseded-partial');
        expect((await stream.next()).done).toBe(false);
        await expect(stream.next()).rejects.toBe(originalError);
        expectPersisted(parts);
        expectStreamCalls(1);
      },
    );

    it.each(['throw', 'close'] as const)(
      'retains signed reasoning episodes in order when cancellation exits via %s',
      async (exitMode) => {
        const { controller, start, expectPersisted } = cancellable();
        const abortError = new DOMException('Cancelled', 'AbortError');
        const firstCall = fnCall('tool', {}, 'call1');
        const secondCall = fnCall('tool', {}, 'call2');
        mockStream(
          streamThenThrow(
            [
              modelChunk([
                { text: 'First thought', thought: true },
                { thought: true, thoughtSignature: 'sigA' },
                firstCall,
                { text: 'Second thought', thought: true },
                { thought: true, thoughtSignature: 'sigB' },
                secondCall,
                { text: 'Partial body' },
              ]),
            ],
            abortError,
          ),
        );
        const stream = await start('cancelled-episodes');
        expect((await stream.next()).done).toBe(false);
        controller.abort('qwen:user-cancel');
        if (exitMode === 'close') await stream.return(undefined);
        else await expect(stream.next()).rejects.toBe(abortError);
        expectPersisted([
          { text: 'First thought', thought: true, thoughtSignature: 'sigA' },
          firstCall,
          { text: 'Second thought', thought: true, thoughtSignature: 'sigB' },
          secondCall,
          { text: 'Partial body' },
        ]);
      },
    );

    it('does not record an empty assistant when cancelled before any content', async () => {
      const { controller, recordAssistantTurn, recordingChat, start } =
        cancellable();
      mockStream(
        (async function* () {
          yield* [];
          controller.abort('qwen:user-cancel');
        })(),
      );
      const stream = await start('empty-cancel');
      await expect(stream.next()).rejects.toBe('qwen:user-cancel');
      expect(recordingChat.getHistory()).toEqual([userText('hello')]);
      expect(recordAssistantTurn).not.toHaveBeenCalled();
    });

    it('does NOT persist partial assistant turn when stream throws before any tool_use chunk', async () => {
      // Plain-text partials are dropped on purpose: Retry pops the user prompt
      // and re-issues it, so a stale partial would bias or duplicate output.
      // Only tool_use turns need the partial bridge (tool_use → tool_result).
      //
      // 日本語
      // プレーンテキストの途中出力は意図的に破棄します。再試行では履歴の末尾からユーザーのプロンプトを
      // 取り除いて送り直すため、古い途中出力が残ると結果に影響したり出力が重複したりします。
      // 途中のターンを残して tool_use と tool_result をつなぐ必要があるのは、tool_use を含む場合だけです。
      const history = await sendThenFail(
        'hello',
        'prompt-weak-network-text',
        [textChunk('partial reply that will be lost')],
        new Error('connection reset'),
      );
      expect(history.length).toBe(1);
      expect(history[0]!.role).toBe('user');
    });

    it('should throw InvalidStreamError when no tool call and no finish reason', async () => {
      vi.useFakeTimers();
      mockStream(streamOf(textChunk('some response')));
      await expectStreamExhaustion(await send('test', 'prompt-id-1'));
    });

    it('should throw InvalidStreamError when there is finish reason but truly empty response (no text, no thought)', async () => {
      vi.useFakeTimers();
      mockStream(streamOf(modelChunk([], 'STOP')));
      await expectStreamExhaustion(await send('test', 'prompt-id-1'));
    });

    it('should succeed when there is finish reason and only thought content (reasoning models)', async () => {
      const thought = {
        thought: true,
        text: 'Let me think through this problem step by step...',
      };
      mockStream(streamOf(modelChunk([thought], 'STOP')));
      await expect(
        sendDrain('test', 'prompt-id-thought-only'),
      ).resolves.not.toThrow();

      const modelTurn = soleModelTurn();
      expect(modelTurn.parts?.length).toBe(1);
      expect(modelTurn.parts![0]).toEqual({
        thought: true,
        text: 'Let me think through this problem step by step...',
      });
    });

    it('should retry semantically empty responses after a tool result', async () => {
      vi.useFakeTimers();
      const responses: GenerateContentResponse[][] = [
        [stopResponse([{ thought: true, text: 'I should keep working.' }])],
        [
          stopResponse([
            { thought: true, text: 'I should still keep working.' },
            { text: '(empty content)' },
          ]),
        ],
        [
          modelChunk([
            { thought: true, text: 'One more attempt.' },
            { text: '(empty ' },
          ]),
          stopResponse([{ text: 'content)' }]),
        ],
        [stopResponse([{ text: 'Finished the analysis.' }])],
      ];
      streamMock().mockImplementation(async () =>
        (async function* () {
          yield* responses.shift()!;
        })(),
      );

      const { events, recordAssistantTurn, runChat } = await runToolResult(
        'prompt-id-tool-result-empty-response',
        15_000,
      );

      expectStreamCalls(4);
      expect(hasRetry(events)).toBe(true);
      const lastRetryIndex = events.findLastIndex(
        (event) => event.type === StreamEventType.RETRY,
      );
      const finishIndex = events.findIndex(
        (event) =>
          event.type === StreamEventType.CHUNK &&
          Boolean(event.value.candidates?.[0]?.finishReason),
      );
      expect(finishIndex).toBeGreaterThan(lastRetryIndex);
      expect(
        events
          .slice(lastRetryIndex + 1)
          .some(
            (event) =>
              event.type === StreamEventType.CHUNK &&
              event.value.candidates?.[0]?.content?.parts?.some(
                (part) => part.text === '(empty content)',
              ),
          ),
      ).toBe(false);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(3);
      expect(mockLogContentRetry).toHaveBeenLastCalledWith(
        mockConfig,
        expect.objectContaining({
          error_type: 'NO_TOOL_RESULT_PROGRESS',
          model: 'test-model',
        }),
      );
      expectRecordedMessage(recordAssistantTurn, [
        { text: 'Finished the analysis.' },
      ]);
      const history = runChat.getHistory();
      expect(history).toHaveLength(4);
      expect(history.at(-1)).toEqual(modelText('Finished the analysis.'));
    });

    it('should accept a thought-only tool result continuation once the retry budget is exhausted (#9026)', async () => {
      vi.useFakeTimers();
      streamMock().mockImplementation(async () =>
        streamOf(
          stopResponse([{ thought: true, text: 'I should keep working.' }]),
        ),
      );
      const { events } = await runToolResult(
        'prompt-id-tool-result-empty-response-exhausted',
        35_000,
        chat,
      );

      // Retries still run first (#7039): the quiet completion is only
      // accepted once the budget is spent, never on first occurrence.
      //
      // 日本語
      // 先に再試行します（#7039）。進展のない終了を受理するのは
      // 再試行枠を全て使った後で、初回の発生時には受理しません。
      expectStreamCalls(5);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(4);
      expect(hasRetry(events)).toBe(true);
      // Completes instead of aborting (#9026); the thought-only turn survives.
      //
      // 日本語
      // 中断せずに完了し、思考だけのターンが残ります（#9026）。
      expect(chat.getHistory().at(-1)).toEqual({
        role: 'model',
        parts: [{ thought: true, text: 'I should keep working.' }],
      });
    });

    it('should accept a fully quiet tool result completion after retry exhaustion and keep history well-formed (#9026)', async () => {
      vi.useFakeTimers();
      // Every attempt ends with a valid STOP and nothing else — the
      // deterministic shape that aborted whole headless runs before.
      //
      // 日本語
      // 全ての試行が有効な STOP だけで終わります。この形式では以前、
      // ヘッドレス実行が毎回途中で打ち切られていました。
      streamMock().mockImplementation(async () => streamOf(stopResponse([])));
      const { events, recordAssistantTurn, runChat } = await runToolResult(
        'prompt-id-tool-result-quiet-completion',
        35_000,
      );

      expectStreamCalls(5);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(4);
      expect(hasRetry(events)).toBe(true);
      // Not ending on the user's functionResponse: a placeholder model turn
      // keeps alternation, and the JSONL record carries the same text.
      //
      // 日本語
      // ユーザーの functionResponse が履歴の末尾にならないよう、仮のモデルターンを
      // 加えて役割の交互順を保ちます。JSONL にも同じテキストを記録します。
      expect(runChat.getHistory().at(-1)).toEqual(modelText('(empty content)'));
      expectRecordedMessage(recordAssistantTurn, [{ text: '(empty content)' }]);
    });

    // The armed (final, one-shot-acceptance) attempt is rescheduled or
    // consumed by another error class; the attempt that follows must still
    // carry the acceptance instead of running un-armed into the exhausted
    // budget.
    //
    // 日本語
    // 一度限りの受理を有効にした最終試行が延期されたり、
    // 別の種類のエラーで消費されたりしても、次の試行に受理の設定を
    // 引き継ぐ必要があります。引き継がないと、再試行枠を使い切った状態で
    // 受理が無効なまま試行することになります。
    it.each<
      [
        string,
        string,
        number,
        () => AsyncGenerator<GenerateContentResponse>,
        number,
        number,
      ]
    >([
      [
        // Dies at the socket before its first chunk: replayable.
        //
        // 日本語
        // 最初のチャンクが届く前にソケットが切断されるので、最初から再送できます。
        'still accepts a quiet completion when the armed attempt is transport-replayed (#9026)',
        'prompt-id-tool-result-armed-transport-replay',
        5,
        () => streamThenThrow([], socketReset()),
        120_000,
        6,
      ],
      [
        // PROTOCOL_TAG_LEAK is rescheduled by the tag-leak retry branch with
        // the transient budget already spent (rearm keyed to that bucket).
        //
        // 日本語
        // 一時エラー用の枠を使い切った後、タグ漏れの再試行分岐が PROTOCOL_TAG_LEAK を受けて
        // 試行を再設定します。受理の再有効化は一時エラー用の枠で判定します。
        'still accepts a quiet completion when the armed attempt leaks protocol tags (#9026)',
        'prompt-id-tool-result-armed-tag-leak',
        5,
        () => streamThenThrow([], tagLeak()),
        120_000,
        6,
      ],
      [
        // Throttled (429) and rescheduled by the rate-limit branch; the
        // rescheduled attempt is still the final one.
        //
        // 日本語
        // スロットリング（429）を受け、レート制限の分岐で試行を再設定します。
        // 再設定しても、この試行が最後であることは変わりません。
        'still accepts a quiet completion when the armed attempt hits a rate limit (#9026)',
        'prompt-id-tool-result-armed-rate-limit',
        5,
        () =>
          streamThenThrow(
            [],
            new StreamContentError(
              '{"error":{"code":"429","message":"Throttling: TPM(1/1)"}}',
            ),
          ),
        180_000,
        6,
      ],
      [
        // A non-NO_TOOL_RESULT_PROGRESS transient error takes the final
        // retry slot; the budget is shared, so the last attempt is armed.
        //
        // 日本語
        // NO_TOOL_RESULT_PROGRESS 以外の一時エラーが残り一回の再試行枠を使います。
        // 同じ枠を共有しているため、最終試行では受理が有効になります。
        'arms the quiet completion when a mixed error type exhausts the budget (#9026)',
        'prompt-id-tool-result-mixed-final-error',
        4,
        () => streamOf({} as GenerateContentResponse),
        120_000,
        5,
      ],
    ])(
      '%s',
      fakeTimers(
        async (
          _title: string,
          promptId: string,
          specialCall: number,
          special: () => AsyncGenerator<GenerateContentResponse>,
          advanceByMs: number,
          calls: number,
        ) => {
          quietExcept((call) => call === specialCall, special);
          const { events, recordAssistantTurn, runChat } = await runToolResult(
            promptId,
            advanceByMs,
          );
          expectStreamCalls(calls);
          expect(hasRetry(events)).toBe(true);
          expect(runChat.getHistory().at(-1)).toEqual(
            modelText('(empty content)'),
          );
          expect(recordAssistantTurn).toHaveBeenCalledOnce();
        },
      ),
    );

    it('does not arm quiet acceptance from a tag-leak-only budget exhaustion (#9026)', async () => {
      vi.useFakeTimers();
      // Two tag-leak retries exhaust only the tag-leak budget; that must NOT
      // arm acceptance, the full transient retry-first budget remains (#7039).
      //
      // 日本語
      // タグ漏れによる二回の再試行で使い切るのは、その種類の枠だけです。
      // 一時エラーではまだ全ての再試行が可能なので、受理を有効にしてはいけません（#7039）。
      quietExcept(
        (call) => call <= 2,
        () => streamThenThrow([], tagLeak()),
      );
      const { recordAssistantTurn, runChat } = await runToolResult(
        'prompt-id-tool-result-tag-leak-only-no-arm',
        120_000,
      );

      // Calls 3-6 exhaust the transient budget; only the 7th is armed.
      //
      // 日本語
      // 3 回目から 6 回目の呼び出しで一時エラー用の枠を使い切り、7 回目だけ受理を有効にします。
      expectStreamCalls(7);
      expect(runChat.getHistory().at(-1)).toEqual(modelText('(empty content)'));
      expect(recordAssistantTurn).toHaveBeenCalledOnce();
    });

    it('still accepts a quiet completion when the armed attempt is cut into a continuation (#9026)', async () => {
      vi.useFakeTimers();
      // The armed attempt delivers text, then the socket dies: continuation
      // recovery must keep the one-shot acceptance (rearm at that branch).
      //
      // 日本語
      // 受理を有効にした試行でテキストを届けた後にソケットが切断されます。
      // 続行による復旧でも一度限りの受理を保つ必要があるため、その分岐で再度有効にします。
      quietExcept(
        (call) => call === 5,
        () => streamThenThrow([textChunk('partial answer')], socketReset()),
      );
      const { recordAssistantTurn, runChat } = await runToolResult(
        'prompt-id-tool-result-armed-continuation',
        120_000,
      );

      expectStreamCalls(6);
      // The prefix survives; visible text means no placeholder is added.
      //
      // 日本語
      // 続行前のテキストが残ります。表示可能なテキストがあるので、仮の内容は加えません。
      expect(runChat.getHistory().at(-1)).toEqual(modelText('partial answer'));
      expectRecordedMessage(recordAssistantTurn, [{ text: 'partial answer' }]);
    });

    it('records an accepted inlineData-only quiet turn in the transcript (#9026)', async () => {
      vi.useFakeTimers();
      const imagePart = {
        inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' },
      };
      streamMock().mockImplementation(async () =>
        streamOf(modelChunk([imagePart], 'STOP')),
      );
      const { recordAssistantTurn, runChat } = await runToolResult(
        'prompt-id-tool-result-inlinedata-accept',
        120_000,
      );

      expectStreamCalls(5);
      expect(runChat.getHistory().at(-1)).toEqual(content('model', imagePart));
      // History and JSONL share a source: the record holds the inlineData.
      //
      // 日本語
      // 履歴と JSONL は元のデータを共有するため、記録にも inlineData が残ります。
      expectRecordedMessage(recordAssistantTurn, [imagePart]);
    });

    type StreamMaker = (
      call: number,
    ) => AsyncGenerator<GenerateContentResponse>;

    /** Answer every `generateContentStream` call with `make(call)` (1-based). （generateContentStream の呼び出しごとに make(call) の結果を返します。call は 1 始まりです。） */
    const streamEach = (make: StreamMaker) => {
      let call = 0;
      streamMock().mockImplementation(async () => make(++call));
    };

    /**
     * Answer every attempt with `make`, send the pending tool result on
     * `target`, and expect `type` exhaustion after 5 attempts.
     *
     * 日本語
     * 試行ごとに make の結果を返し、target で保留中のツール結果を送信します。5 回の試行後、type の再試行枠を使い切ることを確認します。
     */
    async function expectToolResultExhaustion(
      promptId: string,
      make: StreamMaker,
      target: LlmChat = chat,
      type: InvalidStreamError['type'] = 'NO_TOOL_RESULT_PROGRESS',
    ) {
      streamEach(make);
      await expectStreamExhaustion(await sendToolResult(promptId, target), {
        type,
      });
      expectStreamCalls(5);
    }

    const needMoreTokens = () =>
      streamOf(
        modelChunk(
          [{ thought: true, text: 'I need more tokens.' }],
          'MAX_TOKENS',
        ),
      );

    const escalated = (events: StreamEvent[]) =>
      events.some(
        (event) =>
          event.type === StreamEventType.RETRY &&
          event.maxOutputTokensEscalated !== undefined,
      );

    it.each(['SAFETY', 'RECITATION', 'BLOCKLIST'] as const)(
      'keeps %s-blocked quiet tool result completions fatal (#9026)',
      fakeTimers(async (finishReason: string) => {
        const recordAssistantTurn = vi.fn();
        await expectToolResultExhaustion(
          'prompt-id-tool-result-safety-fatal',
          () => streamOf(modelChunk([], finishReason)),
          chatWithRecorder(recordAssistantTurn),
        );
        expect(recordAssistantTurn).not.toHaveBeenCalled();
      }),
    );

    it('keeps an Anthropic-routed refusal quiet tool result completion fatal (#9026)', async () => {
      vi.useFakeTimers();
      // mapAnthropicFinishReasonToLlm maps Anthropic's `refusal` to SAFETY;
      // unmapped (FINISH_REASON_UNSPECIFIED), the armed attempt would accept
      // it as a quiet "(empty content)" completion, masking the refusal.
      //
      // 日本語
      // mapAnthropicFinishReasonToLlm は Anthropic の refusal を SAFETY に変換します。
      // この変換がなく FINISH_REASON_UNSPECIFIED になると、受理を有効にした試行は
      // 進展のない「(empty content)」での完了とみなし、拒否が見えなくなります。
      const recordAssistantTurn = vi.fn();
      const recordingChat = chatWithRecorder(recordAssistantTurn);
      await expectToolResultExhaustion(
        'prompt-id-tool-result-anthropic-refusal-fatal',
        () => streamOf(modelChunk([], 'SAFETY')),
        recordingChat,
      );
      expect(recordAssistantTurn).not.toHaveBeenCalled();
      // The refusal must not be masked by an accepted placeholder turn.
      //
      // 日本語
      // 仮のターンを受理して拒否が見えなくならないことを確認します。
      expect(
        recordingChat
          .getHistory()
          .some((c) => c.parts?.some((p) => p.text === '(empty content)')),
      ).toBe(false);
    });

    it('keeps unspecified quiet tool result completions fatal after retry exhaustion (#9026)', async () => {
      vi.useFakeTimers();
      const recordAssistantTurn = vi.fn();
      await expectToolResultExhaustion(
        'prompt-id-tool-result-unspecified-fatal',
        () => streamOf(modelChunk([], 'FINISH_REASON_UNSPECIFIED')),
        chatWithRecorder(recordAssistantTurn),
      );
      expect(recordAssistantTurn).not.toHaveBeenCalled();
    });

    it('should keep MAX_TOKENS quiet tool result completions fatal after retry exhaustion (#9026)', async () => {
      vi.useFakeTimers();
      mockGeneratorConfig({ samplingParams: { max_tokens: 1024 } });
      await expectToolResultExhaustion(
        'prompt-id-tool-result-max-tokens-after-exhaustion',
        (call) =>
          streamOf(
            call < 5
              ? stopResponse([])
              : modelChunk(
                  [{ thought: true, text: 'Still truncated.' }],
                  'MAX_TOKENS',
                ),
          ),
        chat,
        'NO_TOOL_RESULT_PROGRESS_MAX_TOKENS',
      );
    });

    it('accepts a quiet tool-result completion with every signed reasoning episode in history and JSONL', async () => {
      vi.useFakeTimers();
      const recordAssistantTurn = vi.fn();
      const recordingChat = chatWithRecorder(recordAssistantTurn);
      const expectedParts: Part[] = [
        { text: 'reasoning A', thought: true, thoughtSignature: 'sigA' },
        { text: 'reasoning B', thought: true, thoughtSignature: 'sigB' },
      ];
      streamEach(() =>
        streamOf(
          stopResponse([
            { text: 'reasoning A', thought: true },
            { thought: true, thoughtSignature: 'sigA' },
            { text: 'reasoning B', thought: true },
            { thought: true, thoughtSignature: 'sigB' },
          ]),
        ),
      );
      await collectToolResult(
        35_000,
        'prompt-id-quiet-signed-episodes',
        recordingChat,
        'test-model',
        {},
      );

      expectStreamCalls(5);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(4);
      expect(recordingChat.getHistory().at(-1)).toEqual(
        content('model', ...expectedParts),
      );
      expectRecordedMessage(recordAssistantTurn, expectedParts);
    });

    it('retries a tool-result continuation whose reasoning spans multiple episodes', async () => {
      vi.useFakeTimers();
      // Guards `&& !part.thought` in the contentText filter: thought parts sit
      // inline, so unguarded, reasoning would count as progress (no retries).
      //
      // 日本語
      // contentText フィルターの && !part.thought を検証します。思考の要素はほかの要素と一緒に届くので、
      // この条件がなければ推論を進展とみなし、再試行しなくなります。
      streamEach((call) =>
        streamOf(
          stopResponse(
            call === 5
              ? [{ text: 'Finished after retries.' }]
              : [
                  { text: 'First, ', thought: true },
                  { thought: true, thoughtSignature: 'sigA' },
                  { text: 'then, ', thought: true },
                  { thought: true, thoughtSignature: 'sigB' },
                ],
          ),
        ),
      );
      await collectToolResult(
        35_000,
        'prompt-id-tool-result-multi-episode-no-progress',
      );

      expectStreamCalls(5);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(4);
      expect(chat.getHistory().at(-1)).toEqual(
        modelText('Finished after retries.'),
      );
    });

    it('should not retry tool result continuations that make another tool call', async () => {
      mockStream(
        streamOf(
          stopResponse([
            fnCall('list_files', { path: '/tmp' }, 'call_list_files'),
          ]),
        ),
      );

      const events = await collect(
        await sendToolResult('prompt-id-tool-result-next-tool-call'),
      );

      expectStreamCalls(1);
      expect(hasRetry(events)).toBe(false);
      expect(
        someChunk(events, (parts) =>
          parts.some((part) => part.functionCall?.id === 'call_list_files'),
        ),
      ).toBe(true);
    });

    it('should escalate thought-only MAX_TOKENS responses after a tool result', async () => {
      mockStreamsOnce(
        needMoreTokens(),
        streamOf(stopResponse([{ text: 'Finished the analysis.' }])),
      );

      const events = await collect(
        await sendToolResult(
          'prompt-id-tool-result-max-tokens',
          chat,
          'gemini-pro',
        ),
      );

      expectStreamCalls(2);
      expect(requestAt(1).config?.maxOutputTokens).toBeGreaterThan(
        requestAt(0).config?.maxOutputTokens ?? 0,
      );
      expect(escalated(events)).toBe(true);
      expect(chat.getHistory().at(-1)).toEqual(
        modelText('Finished the analysis.'),
      );
    });

    it('should accept quiet completions after MAX_TOKENS escalation retries exhaust (#9026)', async () => {
      vi.useFakeTimers();
      mockStreamsOnce(
        needMoreTokens(),
        ...Array.from({ length: 5 }, () => streamOf(stopResponse([]))),
      );

      await collectToolResult(
        35_000,
        'prompt-id-tool-result-max-tokens-quiet-continuation',
        chat,
        'gemini-pro',
      );

      expectStreamCalls(6);
      expect(chat.getHistory().at(-1)).toEqual(modelText('(empty content)'));
    });

    it('should not escalate thought-only MAX_TOKENS responses when max tokens are user-set', async () => {
      vi.useFakeTimers();
      mockGeneratorConfig({ samplingParams: { max_tokens: 1024 } });
      mockStreamsOnce(
        needMoreTokens(),
        streamOf(stopResponse([{ text: 'Finished the analysis.' }])),
      );

      const events = await collectToolResult(
        5_000,
        'prompt-id-tool-result-user-max-tokens',
        chat,
        'gemini-pro',
      );

      expectStreamCalls(2);
      expect(escalated(events)).toBe(false);
      expect(mockLogContentRetry).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          error_type: 'NO_TOOL_RESULT_PROGRESS_MAX_TOKENS',
          model: 'gemini-pro',
        }),
      );
      expect(chat.getHistory().at(-1)).toEqual(
        modelText('Finished the analysis.'),
      );
    });

    /** Stream `chunks`, send `test`, and expect the stream to complete. （chunks をストリームで返し、test を送信して、ストリームが完了することを確認します。） */
    async function expectCompletes(
      promptId: string,
      ...chunks: GenerateContentResponse[]
    ) {
      mockStream(streamOf(...chunks));
      const stream = await send('test', promptId);
      await expect(drain(stream)).resolves.not.toThrow();
    }

    it('should preserve (empty content) outside tool result continuations', async () => {
      await expectCompletes(
        'prompt-id-1',
        textChunk('(empty content)', 'STOP'),
      );
      expect(chat.getHistory().at(-1)).toEqual(modelText('(empty content)'));
    });

    it('should not lose finish reason when last chunk only has usage metadata', async () => {
      await expectCompletes(
        'prompt-id-1',
        textChunk('valid response', 'STOP'),
        // Some providers emit a trailing usage-only chunk after finishReason.
        //
        // 日本語
        // 一部のプロバイダーは finishReason の後で、使用量だけを含むチャンクを送ります。
        usageChunk({
          promptTokenCount: 11,
          candidatesTokenCount: 5,
          totalTokenCount: 16,
        }),
      );
    });

    it('should succeed for thought-only content when finish reason arrives in a later chunk', async () => {
      await expectCompletes(
        'prompt-id-thought-delayed-finish',
        modelChunk([{ thought: true, text: 'Thinking through options...' }]),
        modelChunk([], 'STOP'),
      );

      expect(soleModelTurn().parts).toEqual([
        { thought: true, text: 'Thinking through options...' },
      ]);
    });

    it('should succeed for thought-only responses with finish reason followed by usage-only chunk', async () => {
      await expectCompletes(
        'prompt-id-thought-usage-tail',
        modelChunk(
          [{ thought: true, text: 'Let me reason this out...' }],
          'STOP',
        ),
        usageChunk({
          promptTokenCount: 12,
          candidatesTokenCount: 4,
          totalTokenCount: 16,
        }),
      );

      expect(soleModelTurn().parts).toEqual([
        { thought: true, text: 'Let me reason this out...' },
      ]);
    });

    it('should call generateContentStream with the correct parameters', async () => {
      mockStream(
        textStream('response', {
          promptTokenCount: 42,
          candidatesTokenCount: 15,
          totalTokenCount: 57,
        }),
      );

      await sendDrain('hello', 'prompt-id-1');

      expect(mockContentGenerator.generateContentStream).toHaveBeenCalledWith(
        {
          model: 'test-model',
          contents: [userText('hello')],
          // The send path window-clamps every main-turn request; with a
          // near-empty prompt the 32K default ceiling binds.
          //
          // 日本語
          // メインターンの送信処理は毎回、コンテキスト枠に合わせて上限を調整します。
          // プロンプトがほぼ空なら、既定の上限 32K が適用されます。
          config: { maxOutputTokens: 32_000 },
        },
        'prompt-id-1',
      );
      // The Footer-driving counter reflects prompt size only (the in-flight
      // round's output is not in history yet): promptTokenCount=42.
      //
      // 日本語
      // フッターの表示に使うカウンターに反映されるのはプロンプトの大きさだけです。
      // 進行中のラウンドの出力はまだ履歴にないため、promptTokenCount は 42 になります。
      expect(uiTelemetryService.setLastPromptTokenCount).toHaveBeenCalledWith(
        42,
      );
      expect(uiTelemetryService.setLastPromptTokenCount).toHaveBeenCalledTimes(
        1,
      );
    });

    it('retains unchanged memory snapshots and appends only the latest revision', async () => {
      let catalog = 'first catalog';
      mockConfig.getAutoMemoryContext = () => catalog;
      const snapshots = (history: Content[]) =>
        history.flatMap((entry) =>
          (entry.parts ?? []).filter(
            (part) =>
              part.partMetadata?.['qwen-code:memory-catalog-snapshot'] === true,
          ),
        );
      mockStream(textStream('response'));
      await sendDrain('first question', 'memory-tail-1');
      const firstHistory = chat.getHistory();
      expect(snapshots(firstHistory)).toHaveLength(1);
      expect(snapshots(firstHistory)[0].text).toContain('first catalog');
      expect(snapshots(firstHistory)[0].partMetadata).not.toHaveProperty(
        'qwen-code:reattach-boundary',
      );

      for (const [index, next] of [
        'first catalog',
        'updated catalog',
        'first catalog',
      ].entries()) {
        catalog = next;
        mockStream(textStream('done'));
        await sendDrain(`question ${index}`, `memory-next-${index}`);
        const request = requestAt(index + 1).contents as Content[];
        // Each request extends the previous one: earlier entries are re-sent
        // byte-identically, so the injected blocks stay inside the cached
        // prefix instead of being re-prefilled every turn (#16259).
        //
        // 日本語
        // 各リクエストは直前のリクエストに内容を加え、既存の項目はバイト単位で同じ状態で再送します。
        // 挿入したブロックはキャッシュ済みの先頭部分に残るため、
        // ターンごとにプリフィルし直す必要がありません（#16259）。
        const previous = requestAt(index).contents as Content[];
        expect(request.slice(0, previous.length)).toEqual(previous);
        expect(snapshots(request)).toHaveLength(index + 1);
        expect(snapshots(request).at(-1)?.text).toContain(next);
        expect(snapshots(request).at(-1)?.text).toContain(
          'supersedes all earlier memory catalogs',
        );
      }

      catalog = '';
      const retained = chat.getHistory();
      expect(snapshots(chat.getHistoryShallow(true))).toEqual([]);
      mockStream(textStream('memory disabled'));
      await sendDrain('ordinary user text', 'memory-off');
      expect(snapshots(requestAt(4).contents as Content[])).toEqual([]);
      expect(JSON.stringify(requestAt(4).contents)).toContain(
        'ordinary user text',
      );
      expect(chat.getHistory().slice(0, retained.length)).toEqual(retained);

      chat.setHistory([{ role: 'user', parts: [{ text: 'summary' }] }]);
      catalog = 'first catalog';
      mockStream(textStream('after compression'));
      await sendDrain('continue', 'memory-reseed');
      expect(snapshots(requestAt(5).contents as Content[])).toHaveLength(1);
    });

    it('omits the fresh empty catalog and updates restored sessions when entries change', async () => {
      let catalog = EMPTY_AUTO_MEMORY_CATALOG;
      mockConfig.getAutoMemoryContext = () => catalog;
      const send = async (id: string) => {
        mockStream(textStream('done'));
        await sendDrain(id, id);
        const calls = vi.mocked(mockContentGenerator.generateContentStream).mock
          .calls;
        return findLatestAutoMemorySnapshot(
          calls.at(-1)?.[0].contents as Content[],
        );
      };

      expect(await send('fresh')).toBeUndefined();
      const entry = '- [Fresh entry](topic.md)';
      catalog = entry;
      expect((await send('one-entry'))?.text).toContain(entry);

      catalog = EMPTY_AUTO_MEMORY_CATALOG;
      const empty = await send('deleted-last-entry');
      expect(empty?.text).toContain(EMPTY_AUTO_MEMORY_CATALOG);
      chat.setHistory(structuredClone(chat.getHistory()));
      expect(await send('resume-while-empty')).toEqual(empty);

      catalog = entry;
      expect((await send('restored-entry'))?.text).toContain(entry);
    });

    it('records a snapshot only after successful assembly and deduplicates later sends', async () => {
      mockConfig.getAutoMemoryContext = () => 'catalog';
      const recordMemoryCatalogSnapshot = vi.fn();
      const target = newChat({
        recorder: { recordMemoryCatalogSnapshot, recordAssistantTurn: vi.fn() },
      });
      const preparation = target as unknown as {
        getRequestHistory: (
          current?: Content,
          history?: Content[],
        ) => Content[];
      };
      const prepare = preparation.getRequestHistory.bind(target);
      vi.spyOn(preparation, 'getRequestHistory').mockImplementationOnce(
        (...args) => {
          prepare(...args);
          throw new Error('assembly failed');
        },
      );
      await expect(
        send('failed prompt', 'memory-failed', target),
      ).rejects.toThrow('assembly failed');
      expect(target.getHistory()).toEqual([]);
      expect(recordMemoryCatalogSnapshot).not.toHaveBeenCalled();
      mockStream(textStream('answer'));
      await sendDrain('retry prompt', 'memory-retry', target);
      expect(recordMemoryCatalogSnapshot).toHaveBeenCalledOnce();
      expect(recordMemoryCatalogSnapshot.mock.calls[0][0]).toEqual(
        target.getHistory()[0].parts?.at(-1),
      );
      mockStream(textStream('next answer'));
      await sendDrain('next prompt', 'memory-next', target);
      expect(recordMemoryCatalogSnapshot).toHaveBeenCalledOnce();
    });

    it('sends only the current catalog in a recovery request after a catalog change', () => {
      let catalog = 'STALE_CATALOG';
      mockConfig.getAutoMemoryContext = () => catalog;
      const recovery = userText('continue the truncated answer');
      const target = newChat({
        history: [
          content('user', getAutoMemorySnapshot([], catalog)!),
          modelText('partial'),
          recovery,
        ],
      });
      catalog = 'FRESH_CATALOG';
      const request = (
        target as unknown as {
          getRequestHistoryForRoute: (
            current: Content,
            modalities: { image: boolean },
            retain: boolean,
          ) => Content[];
        }
      ).getRequestHistoryForRoute(recovery, { image: true }, false);
      const sent = JSON.stringify(request);
      expect(sent).not.toContain('STALE_CATALOG');
      expect(sent.split('FRESH_CATALOG')).toHaveLength(2);
      expect(JSON.stringify(target.getHistory())).toContain('STALE_CATALOG');
    });

    it('keeps transient recovery snapshots request-only until a durable request', async () => {
      mockConfig.getAutoMemoryContext = () => 'current catalog';
      const recordMemoryCatalogSnapshot = vi.fn();
      const recovery = userText('continue the truncated answer');
      const target = newChat({
        history: [userText('summary'), modelText('partial'), recovery],
        recorder: { recordMemoryCatalogSnapshot, recordAssistantTurn: vi.fn() },
      });
      const prepare = (
        target as unknown as {
          getRequestHistoryForRoute: (
            current: Content,
            modalities: { image: boolean },
            retain: boolean,
          ) => Content[];
        }
      ).getRequestHistoryForRoute.bind(target);
      target.setLastPromptTokenCount(100, true);
      const original = target.getHistory();
      for (let retry = 0; retry < 2; retry++) {
        const request = prepare(recovery, { image: true }, false);
        expect(request.at(-1)?.parts?.at(-1)).toEqual({
          text: 'current catalog',
          partMetadata: { 'qwen-code:reattach-boundary': true },
        });
        expect(target.peekLastHistoryEntry()).toBe(recovery);
        expect(target.getHistory()).toEqual(original);
      }
      expect(recordMemoryCatalogSnapshot).not.toHaveBeenCalled();
      expect(target.getLastPromptTokenCount()).toBe(100);
      prepare(recovery, { image: true }, true);
      expect(recordMemoryCatalogSnapshot).toHaveBeenCalledOnce();
      expect(target.getHistory().at(-1)?.parts?.at(-1)?.partMetadata).toEqual({
        'qwen-code:memory-catalog-snapshot': true,
      });
      // Same entries and the same parts, but the request copy leads with the
      // catalog so the recovery prompt stays last (#16259). Stored history
      // keeps the appended order.
      //
      // 日本語
      // 項目と要素は共通ですが、リクエスト用のコピーでは冒頭にカタログを置き、
      // 復旧用のプロンプトを末尾に残します（#16259）。
      // 保存する履歴は、追加した順序のままです。
      const durableRequest = prepare(recovery, { image: true }, false);
      const durableHistory = target.getHistory();
      expect(durableRequest).toHaveLength(durableHistory.length);
      expect(durableRequest.slice(0, -1)).toEqual(durableHistory.slice(0, -1));
      expect(durableRequest.at(-1)?.parts).toEqual([
        durableHistory.at(-1)!.parts![1],
        durableHistory.at(-1)!.parts![0],
      ]);
      expect(recordMemoryCatalogSnapshot).toHaveBeenCalledOnce();
      expect(target.getLastPromptTokenCount()).toBe(100);
      mockStream(textStream('answer'));
      await sendDrain('follow up', 'catalog-recovery-durable', target);
      const covered =
        100 +
        estimateContentTokens([
          content('user', getAutoMemorySnapshot([], 'current catalog')!),
        ]);
      expect(target.getLastPromptTokenCount()).toBe(covered);
      mockStream(textStream('next answer'));
      await sendDrain('next', 'catalog-recovery-covered', target);
      expect(target.getLastPromptTokenCount()).toBe(covered);
    });

    it('caps function responses at the provider send boundary without changing user text', async () => {
      (
        mockConfig as Config & {
          getToolOutputBatchBudget: () => number;
        }
      ).getToolOutputBatchBudget = () => 100;
      mockStream(streamOf(textChunk('done', 'STOP', { totalTokenCount: 1 })));
      const text = 'ordinary user text must stay unchanged';

      await sendDrain(
        [
          { text },
          fnResponse('shell', { output: 'x'.repeat(1000) }, 'large-tool'),
        ],
        'prompt-send-guard',
      );

      const sentParts = (requestAt(0).contents as Content[])[0].parts ?? [];
      expect(sentParts[0].text).toBe(text);
      const output = sentParts[1].functionResponse?.response?.['output'];
      expect(typeof output).toBe('string');
      expect((output as string).length).toBeLessThanOrEqual(100);
      expect(chat.getHistory()[0].parts).toEqual(
        JSON.parse(JSON.stringify(sentParts)),
      );
    });

    it('sends the user text last while history keeps the injected tail (#16259)', async () => {
      const catalog = 'memory catalog';
      mockConfig.getAutoMemoryContext = () => catalog;
      const reminder = {
        text: '<system-reminder>\nPlan mode is active.\n</system-reminder>',
      };
      const hookContext = createUserPromptSubmitContextPart('hook context');
      const prompt = [
        { text: 'step 1: read the module' },
        { text: 'step 2: change only the parser' },
      ];
      chat.setHistory([userText('earlier'), modelText('earlier answer')]);
      mockStream(textStream('working on it'));

      await sendDrain(
        [reminder, ...prompt, hookContext],
        'prompt-context-placement',
      );

      const sent = (requestAt(0).contents as Content[]).at(-1)!.parts!;
      const snapshot = sent.find(
        (part) => part.partMetadata?.['qwen-code:memory-catalog-snapshot'],
      )!;
      expect(snapshot).toBeDefined();
      // Injected blocks lead; the instruction closes the entry, so a model
      // reading the tail still finds the task.
      //
      // 日本語
      // 挿入したブロックを先頭に置き、指示を項目の末尾に置きます。
      // モデルが末尾を読んでも、依頼内容が見つかります。
      expect(sent).toEqual([
        reminder,
        expect.objectContaining({ text: hookContext.text }),
        snapshot,
        ...prompt,
      ]);
      // Stored history keeps the assembled order, injected blocks last: the
      // transcript display projection and the resume receipt both read the
      // hook block at the tail, ahead of the catalog snapshot appended after it.
      //
      // 日本語
      // 保存する履歴は組み立てた順序を保ち、挿入したブロックを末尾に置きます。
      // 会話記録の表示用データと再開時の受領記録は、いずれも
      // 後から追加したカタログのスナップショットより前にある、末尾のフックブロックを読みます。
      const storedUserEntry = chat
        .getHistory()
        .find((entry) =>
          entry.parts?.some((part) => part.text === hookContext.text),
        )!;
      expect(storedUserEntry.parts!.map((part) => part.text)).toEqual([
        reminder.text,
        ...prompt.map((part) => part.text),
        hookContext.text,
        snapshot.text,
      ]);
    });

    it('re-sends a stored entry byte-identically on the next turn (#16259)', async () => {
      mockConfig.getAutoMemoryContext = () => 'memory catalog';
      const reminder = {
        text: '<system-reminder>\nPlan mode is active.\n</system-reminder>',
      };
      const hookContext = createUserPromptSubmitContextPart('hook context');
      mockStream(textStream('first answer'));
      await sendDrain(
        [reminder, { text: 'step 1' }, hookContext],
        'prefix-turn-1',
      );
      const firstSent = (requestAt(0).contents as Content[]).at(-1)!;

      mockStream(textStream('second answer'));
      await sendDrain('follow up', 'prefix-turn-2');

      const replayed = (requestAt(1).contents as Content[]).find((entry) =>
        entry.parts?.some((part) => part.text === 'step 1'),
      )!;
      // Turn 1's entry is re-sent unchanged, so the injected blocks stay inside
      // the shared provider prefix instead of being re-prefilled every turn.
      //
      // 日本語
      // 1 ターン目の項目はそのまま再送するため、挿入したブロックは
      // プロバイダーの共通の先頭部分に残り、ターンごとのプリフィルが不要です。
      expect(replayed).toEqual(firstSent);
    });

    it('keeps tool results first and the volatile request tail last', async () => {
      mockConfig.getAutoMemoryContext = () => '';
      const toolResult = fnResponse('read_file', { output: 'contents' }, 'c1');
      const reminder = {
        text: '<system-reminder>\nactive todo\n</system-reminder>',
      };
      // One contiguous region: the marker, then a label and the image. The
      // cache passes count these trailing blocks, so they must not be split
      // or moved ahead of the prompt.
      //
      // 日本語
      // マーカーに続けてラベルと画像を置き、一つの連続した範囲にします。
      // キャッシュ処理は末尾のこれらのブロックを数えるため、
      // ブロックを分割したりプロンプトより前に移動したりしてはいけません。
      const volatile = [
        {
          text: 'Recent images reattached',
          partMetadata: { 'qwen-code:reattach-boundary': true },
        },
        { text: '[Image #abc]' },
        { inlineData: { mimeType: 'image/png', data: 'shot' } },
      ];
      mockStream(textStream('done'));

      await sendDrain(
        [toolResult, { text: 'now fix it' }, reminder, ...volatile],
        'prompt-context-tool-tail',
      );

      // The send path stamps tool-output provenance on the response part, so
      // compare the ordering by identity rather than by deep equality.
      //
      // 日本語
      // 送信処理が応答要素にツール出力の由来を記録するため、
      // 順序の比較には深い等価性の比較ではなく、オブジェクトの同一性を使います。
      const sentParts = (requestAt(0).contents as Content[]).at(-1)!.parts!;
      expect(sentParts).toHaveLength(6);
      expect(sentParts[0].functionResponse).toEqual(
        toolResult.functionResponse,
      );
      expect(sentParts.slice(1)).toEqual([
        reminder,
        { text: 'now fix it' },
        ...volatile,
      ]);
    });

    it('leaves a prompt with no injected parts in its original order', async () => {
      mockConfig.getAutoMemoryContext = () => '';
      const parts = [{ text: 'first' }, { text: 'second' }];
      mockStream(textStream('done'));

      await sendDrain(parts, 'prompt-context-untouched');

      expect(
        (requestAt(0).contents as Content[])
          .at(-1)!
          .parts!.map((part) => part.text),
      ).toEqual(['first', 'second']);
    });

    it('keeps a reminder the caller placed between its own parts in place', async () => {
      mockConfig.getAutoMemoryContext = () => '';
      const parts = [
        { text: 'first' },
        { text: '<system-reminder>\ncaller-authored\n</system-reminder>' },
        { text: 'second' },
        createUserPromptSubmitContextPart('appended context'),
      ];
      mockStream(textStream('done'));

      await sendDrain(parts, 'prompt-context-interleaved');

      // Only the appended block moves; the caller's own interleaving survives.
      //
      // 日本語
      // 位置が変わるのは追記したブロックだけで、呼び出し元が並べた要素の相対順序は残ります。
      expect((requestAt(0).contents as Content[]).at(-1)!.parts).toEqual([
        parts[0],
        parts[1],
        expect.objectContaining({ text: parts[3].text }),
        parts[2],
      ]);
    });

    const retainOneImage = () =>
      vi.mocked(mockConfig.getChatCompression).mockReturnValue({
        maxRecentImagesToRetain: 1,
        imagePayloadThreshold: 1,
      });
    const png = (data: string) =>
      content('user', { inlineData: { mimeType: 'image/png', data } });

    it('keeps historical image refs stable and reattaches only recent image bytes', async () => {
      retainOneImage();
      chat.setHistory([
        png('old-shot'),
        modelText('I see the first image'),
        png('new-shot'),
        modelText('I see the second image'),
      ]);
      mockStream(textStream('response'));

      await sendDrain('continue', 'prompt-id-image-refs');

      const contents = requestAt(0).contents as Content[];
      const serialized = JSON.stringify(contents);
      expect(serialized).toMatch(
        /\[Image #[a-f0-9]{12}: image\/png, \d+ bytes\]/,
      );
      expect(serialized).not.toContain('"data":"old-shot"');
      expect(serialized?.match(/"data":"new-shot"/g)).toHaveLength(1);
      expect(contents.at(-1)).toEqual({
        role: 'user',
        parts: expect.arrayContaining([
          { text: 'continue' },
          {
            text: expect.stringContaining(
              'Images read earlier in this session',
            ),
            partMetadata: { 'qwen-code:reattach-boundary': true },
          },
          {
            inlineData: {
              mimeType: 'image/png',
              data: 'new-shot',
              displayName: undefined,
            },
          },
        ]),
      });
    });

    it('reattaches stored image markers on later below-threshold requests', async () => {
      retainOneImage();
      chat.setHistory([png('old-shot'), modelText('I see the image')]);
      streamEach(() => textStream('response'));

      await sendDrain('first question', 'prompt-id-image-refs-first');
      await sendDrain('second question', 'prompt-id-image-refs-second');

      const durable = JSON.stringify(chat.getHistory());
      expect(durable).toMatch(/Image #[a-f0-9]{12}/);
      expect(durable).not.toContain('"data":"old-shot"');
      expect(JSON.stringify(requestAt(1).contents)).toContain(
        '"data":"old-shot"',
      );
    });

    it('coalesces startup reminders with the first user prompt for provider requests', async () => {
      const reminder = '<system-reminder>\nstartup context\n</system-reminder>';
      chat.setHistory([userText(reminder)]);
      mockStream(textStream('response'));

      await sendDrain('hello', 'prompt-id-startup-coalesce');

      expect(requestAt(0).contents).toEqual([
        content('user', { text: reminder }, { text: 'hello' }),
      ]);
      expect(chat.getHistory()).toEqual([
        userText(reminder),
        userText('hello'),
        modelText('response'),
      ]);
      expect(chat.getHistory(true)).toEqual([
        content('user', { text: reminder }, { text: 'hello' }),
        modelText('response'),
      ]);
    });

    it('does not deep-clone the full curated history when building request contents', async () => {
      chat.setHistory([userText('prior question'), modelText('prior answer')]);
      mockStream(textStream('response'));
      const clone = globalThis.structuredClone;
      const structuredCloneSpy = vi
        .spyOn(globalThis, 'structuredClone')
        .mockImplementation((value, options) => {
          if (Array.isArray(value)) {
            throw new Error(
              'structuredClone should not build request contents',
            );
          }
          return clone(value, options);
        });

      try {
        await sendDrain('hello', 'prompt-id-no-request-clone');
      } finally {
        structuredCloneSpy.mockRestore();
      }

      expect(mockContentGenerator.generateContentStream).toHaveBeenCalledWith(
        expect.objectContaining({
          contents: [
            userText('prior question'),
            modelText('prior answer'),
            userText('hello'),
          ],
        }),
        'prompt-id-no-request-clone',
      );
    });

    it('excludes exact degraded placeholders without dropping legitimate mentions or tool calls', () => {
      const history: Content[] = [
        userText('what happened?'),
        modelText('The endpoint returned (request timeout) once.'),
        userText('continue'),
        modelText(' (request timeout) '),
        userText('try again'),
        content(
          'model',
          { text: '(request timeout)' },
          fnCall('read_file', {}, 'call-1'),
        ),
        content('user', fnResponse('read_file', { output: 'ok' }, 'call-1')),
      ];
      chat.setHistory(history);

      expect(chat.getHistory(true)).toEqual([
        history[0],
        history[1],
        content('user', { text: 'continue' }, { text: 'try again' }),
        history[5],
        history[6],
      ]);
      expect(chat.getHistory()).toEqual(history);
    });

    it('should not update global telemetry when no telemetryService is provided (subagent isolation)', async () => {
      const subagentChat = new LlmChat(mockConfig, config, []);
      mockStream(
        textStream('subagent response', {
          promptTokenCount: 12000,
          candidatesTokenCount: 500,
          totalTokenCount: 12500,
        }),
      );

      await sendDrain('subagent task', 'prompt-id-subagent', subagentChat);
      expect(uiTelemetryService.setLastPromptTokenCount).not.toHaveBeenCalled();
    });

    it.each([
      ['NaN', NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['negative', -100],
      ['null', null],
      ['undefined', undefined],
      ['string', '42' as unknown as number],
    ])(
      'coerces hostile-provider %s promptTokenCount so the compaction gate is not poisoned',
      async (_label, badValue) => {
        // Both hostile: both coerce to 0, so the per-chat counter stays 0 and
        // the `if (lastPromptTokenCount)` guard skips the global telemetry.
        //
        // 日本語
        // いずれも不正な値で 0 に変換されるので、チャット単位のカウンターは 0 のままです。
        // if (lastPromptTokenCount) の条件により、システム全体のテレメトリも記録しません。
        mockStream(
          textStream('response', {
            promptTokenCount: badValue,
            totalTokenCount: badValue,
            candidatesTokenCount: 15,
          }),
        );

        await sendDrain('hello', `prompt-id-hostile-${_label}`);

        expect(chat.getLastPromptTokenCount()).toBe(0);
        expect(
          uiTelemetryService.setLastPromptTokenCount,
        ).not.toHaveBeenCalled();
        // `coerceUsageCount` warns on hostile defined values (diagnosable
        // coercion); `null`/`undefined` (field omitted) must stay silent.
        //
        // 日本語
        // coerceUsageCount は、不正な値が明示的に指定されたら変換を診断できるよう警告します。
        // フィールドが省略されて null または undefined のときは警告しません。
        const warning = (text: string) =>
          mockDebugLoggerWarn.mock.calls.find(
            (args) => typeof args[0] === 'string' && args[0].includes(text),
          );
        if (badValue == null) {
          expect(
            warning('promptTokenCount') ?? warning('totalTokenCount'),
          ).toBeUndefined();
        } else {
          const promptWarn = warning('hostile promptTokenCount');
          expect(promptWarn).toBeDefined();
          expect(warning('hostile totalTokenCount')).toBeDefined();
          // The hostile value must be embedded so logs are actionable.
          //
          // 日本語
          // ログを見て対処できるよう、警告には不正な値そのものを含めます。
          expect(promptWarn?.[0]).toContain(String(badValue));
        }
      },
    );

    it('sanitizes a standalone closing thinking tag without retrying valid tool calls', async () => {
      const recordAssistantTurn = vi.fn();
      const chatWithRecording = chatWithRecorder(recordAssistantTurn);
      const create = vi.fn().mockImplementation(async () =>
        streamOf(
          openaiChunk(
            'sanitized-protocol-tag',
            {
              reasoning_content: 'hidden reasoning',
              content: '\n</think>\n',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_read',
                  type: 'function',
                  function: { name: 'read_file', arguments: '{}' },
                },
              ],
            },
            'tool_calls',
          ),
        ),
      );
      useOpenAIPipeline(create);

      const events = await sendCollect(
        'test',
        'prompt-id-sanitized-protocol-tag',
        chatWithRecording,
      );
      const parts = events.flatMap((event) =>
        event.type === StreamEventType.CHUNK
          ? (event.value.candidates?.[0]?.content?.parts ?? [])
          : [],
      );

      expect(create).toHaveBeenCalledTimes(1);
      expect(mockLogContentRetry).not.toHaveBeenCalled();
      expect(mockLogProtocolTagSanitized).toHaveBeenCalledTimes(1);
      expect(mockLogProtocolTagSanitized).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          model: 'test-model',
          prompt_id: 'prompt-id-sanitized-protocol-tag',
          response_id: 'sanitized-protocol-tag',
          tag_name: 'think',
          tool_call_count: 1,
        }),
      );
      expect(parts).toContainEqual(fnCall('read_file', {}, 'call_read'));
      expect(parts.some((part) => part.text?.includes('</think>'))).toBe(false);
      expect(JSON.stringify(chatWithRecording.getHistory())).not.toContain(
        '</think>',
      );
      expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
      expect(
        JSON.stringify(recordAssistantTurn.mock.calls[0]?.[0].message),
      ).not.toContain('</think>');
    });

    it('falls back to coerced totalTokenCount when promptTokenCount is hostile', async () => {
      mockStream(
        textStream('response', {
          promptTokenCount: NaN,
          totalTokenCount: 73,
          candidatesTokenCount: 15,
        }),
      );

      await sendDrain('hello', 'prompt-id-hostile-fallback');

      expect(chat.getLastPromptTokenCount()).toBe(73);
      expect(uiTelemetryService.setLastPromptTokenCount).toHaveBeenCalledWith(
        73,
      );
    });

    const thought = (text: string): Part => ({ text, thought: true });
    const sig = (thoughtSignature: string): Part => ({
      thought: true,
      thoughtSignature,
    });
    const toolCall = (id: string) => fnCall('tool', {}, id);

    /** Stream `parts` as one chunk to model `m1`; return `target`'s history. （parts を一つのチャンクとしてモデル m1 から流し、target の履歴を返します。） */
    async function consolidate(
      parts: Part[],
      message = 'h1',
      promptId = 'p1',
      target: LlmChat = chat,
      finishReason = 'STOP',
    ) {
      mockStream(streamOf(modelChunk(parts, finishReason)));
      await drain(await target.sendMessageStream('m1', { message }, promptId));
      return target.getHistory();
    }

    /** `consolidate`, then expect the model turn to hold `expected`. （consolidate を実行し、モデルターンが expected を保持することを確認します。） */
    async function expectConsolidated(
      parts: Part[],
      expected: Part[],
      message: string,
      promptId: string,
    ) {
      const history = await consolidate(parts, message, promptId);
      expect(history[1].parts).toEqual(expected);
    }

    it('should keep parts with thoughtSignature when consolidating history', async () => {
      const history = await consolidate([
        { text: 'p1', thoughtSignature: 's1' },
      ]);
      expect(history[1].parts![0]).toEqual({
        text: 'p1',
        thoughtSignature: 's1',
      });
    });

    it.each(['planning\n\n', ''])(
      'preserves signed thinking verbatim in history (%j)',
      async (thinking) => {
        const history = await consolidate([
          thought(thinking),
          sig('signature'),
          fnCall('exec', {}, 'call-1'),
        ]);
        expect(history[1].parts![0]).toEqual(signed(thinking, 'signature'));
      },
    );

    it('drops an unsigned whitespace-only thinking episode', async () => {
      const history = await consolidate([
        thought(' \n '),
        fnCall('exec', {}, 'call-1'),
      ]);
      expect(history[1].parts).toEqual([fnCall('exec', {}, 'call-1')]);
    });

    it('should preserve each reasoning episode as its own Part, in order, with its own signature, when tool calls interleave with reasoning', async () => {
      // Several episodes split by tool calls (Anthropic interleaved thinking,
      // Responses reasoning items on parallel calls): one merged blob with the
      // first signature would discard the others and the interleaving.
      //
      // 日本語
      // 複数の推論エピソードはツール呼び出しで区切られます。Anthropic の交互に現れる思考や、
      // Responses の並列呼び出しに伴う推論項目が該当します。一つのブロックにまとめて先頭の署名だけを残すと、
      // 残りの署名と要素が現れた順序が失われます。
      await expectConsolidated(
        [
          ...[thought('A'), sig('sigA'), toolCall('call1')],
          ...[thought('B'), sig('sigB'), toolCall('call2')],
        ],
        [
          ...[signed('A', 'sigA'), toolCall('call1')],
          ...[signed('B', 'sigB'), toolCall('call2')],
        ],
        'interleave',
        'p-interleave',
      );
    });

    it('records interleaved reasoning episodes in the JSONL turn, not just in-memory history', async () => {
      // recordAssistantTurn takes its own `message`: dropping reasoning only
      // there would keep history assertions green yet lose every
      // thoughtSignature on `--resume` replay.
      //
      // 日本語
      // recordAssistantTurn は独自の message を受け取ります。この経路だけで推論が欠落すると、
      // 履歴の検証は通ったままでも、--resume で再現した際に
      // 全ての thoughtSignature が失われます。
      const recordAssistantTurn = vi.fn();
      await consolidate(
        [
          ...[thought('A'), sig('sigA'), toolCall('call1')],
          ...[thought('B'), sig('sigB'), toolCall('call2')],
        ],
        'interleave',
        'p-interleave-recording',
        chatWithRecorder(recordAssistantTurn),
      );

      expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
      expect(recordAssistantTurn.mock.calls[0]?.[0].message).toEqual([
        ...[signed('A', 'sigA'), toolCall('call1')],
        ...[signed('B', 'sigB'), toolCall('call2')],
      ]);
    });

    it('records function-call thought signatures for session resume', async () => {
      const recordAssistantTurn = vi.fn();
      const signedCall = {
        ...toolCall('call-signed'),
        thoughtSignature: 'sig-call',
      };
      await consolidate(
        [signedCall],
        'signed-call',
        'p-signed-call-recording',
        chatWithRecorder(recordAssistantTurn),
      );

      expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
      expect(recordAssistantTurn.mock.calls[0]?.[0].message).toEqual([
        signedCall,
      ]);
    });

    it('drops a dangling unsigned trailing thought episode when the turn is truncated before its terminating signature (avoids permanently wedging the session)', async () => {
      // ep2 is cut off (MAX_TOKENS) before its signature-only chunk, the case
      // flushThoughtEpisode's "Known limitation" note documents. Kept beside a
      // tool_use it permanently wedges proxy-hosted adaptive Claude: once the
      // tool result lands every request throws from
      // dropUnsignedThinkingFromAssistantMessages; nothing repairs it. The
      // user-set max_tokens skips MAX_TOKENS escalation and recovery, which a
      // functionCall would not (recovery's skip only exits a loop already
      // entered; escalation is gated only on `!hasUserMaxTokensOverride`).
      //
      // 日本語
      // ep2 は署名だけのチャンクが届く前に MAX_TOKENS で切断されます。
      // flushThoughtEpisode の「Known limitation」が扱うケースです。署名なしの思考が
      // tool_use の隣に残ると、プロキシ経由の適応型思考を使う Claude ではセッションが進まなくなります。
      // ツール結果が届いた後は、全てのリクエストが
      // dropUnsignedThinkingFromAssistantMessages で例外になり、復旧できません。
      // ユーザーが max_tokens を指定すると MAX_TOKENS の上限引き上げと復旧を両方省きますが、
      // functionCall があるだけでは同じ動作になりません。復旧のスキップは
      // 開始済みのループを抜けるだけで、上限の引き上げは !hasUserMaxTokensOverride だけで判定します。
      mockGeneratorConfig({ samplingParams: { max_tokens: 4096 } });
      const history = await consolidate(
        [signed('ep1', 'sig1'), toolCall('call1'), thought('ep2 partial')],
        'truncated tool turn',
        'p-truncated-tool-turn',
        chat,
        'MAX_TOKENS',
      );
      expect(history.at(-1)!.parts).toEqual([
        signed('ep1', 'sig1'),
        toolCall('call1'),
      ]);
    });

    it('pins current behavior: an unsigned thought immediately preceding a tool_use in an otherwise-complete stream is preserved, not dropped', async () => {
      // Known residual risk, deliberately unfixed: trailing-only
      // dropDanglingUnsignedTrailingThought misses a proxy that drops one
      // episode's signature chunk mid-stream, leaving an unsigned thought
      // BEFORE a functionCall ("Known limitation" note). Scanning the whole
      // array (tried, reverted) can't tell that from DeepSeek's normal unsigned
      // output; a stream's own truncation only leaves the episode trailing.
      // Pins accepted behavior, not safety against such a proxy.
      //
      // 日本語
      // 意図的に対処を見送った既知の問題です。末尾だけを調べる
      // dropDanglingUnsignedTrailingThought では、プロキシがストリームの途中で
      // 一つのエピソードの署名チャンクを落とし、署名なしの思考が
      // functionCall より前に残るケースを検出できません（「Known limitation」を参照）。
      // 配列全体を走査する案も試しましたが、DeepSeek の通常の署名なし出力と区別できず、元に戻しました。
      // ストリーム自体が途中で切断された場合は、そのエピソードが末尾にだけ残ります。
      // このテストは、上記のプロキシへの耐性ではなく、現状受け入れている動作を固定するものです。
      const history = await consolidate(
        [thought('reasoning with a dropped signature'), toolCall('call1')],
        'buried dangling episode',
        'p-buried-dangling-episode',
      );
      expect(history.at(-1)!.parts).toEqual([
        thought('reasoning with a dropped signature'),
        toolCall('call1'),
      ]);
    });

    it('should split back-to-back reasoning episodes with no intervening tool call, once the first episode has its signature', async () => {
      // Both wires end an episode with a signature-only chunk, so fresh text
      // after a signed episode starts a new one (e.g. reasoning for two
      // parallel tool calls streamed back to back).
      //
      // 日本語
      // どちらの通信形式でも、署名だけのチャンクでエピソードが終わります。
      // 署名済みのエピソードに新しいテキストが続けば、別のエピソードとして扱います。
      // 並列のツール呼び出し二件の推論が連続して届く場合などが該当します。
      await expectConsolidated(
        [
          thought('A'),
          sig('sigA'),
          thought('B'),
          sig('sigB'),
          toolCall('call1'),
        ],
        [signed('A', 'sigA'), signed('B', 'sigB'), toolCall('call1')],
        'parallel',
        'p-parallel',
      );
    });

    it('should concatenate a signature that arrives fragmented across multiple parts within one episode', async () => {
      // anthropicContentGenerator emits one chunk per signature_delta event,
      // so a long signature arrives split; concatenating (not "first fragment
      // wins") rebuilds a valid, replayable signature.
      //
      // 日本語
      // anthropicContentGenerator は signature_delta イベントごとに一つのチャンクを出すため、
      // 長い署名はいくつかに分かれて届きます。先頭の断片だけを残さず全てを結合し、
      // 再送できる有効な署名を復元します。
      await expectConsolidated(
        [
          thought('A'),
          sig('frag1'),
          sig('frag2'),
          { text: 'visible response' },
        ],
        [signed('A', 'frag1frag2'), { text: 'visible response' }],
        'fragmented',
        'p-fragmented',
      );
    });

    it('does not split an episode when its signature-only chunk arrives before any thinking text', async () => {
      // Guards `openEpisodeText.length > 0` in the split: else a signature
      // before its text (non-compliant proxy) flushes a phantom empty signed
      // episode, then the text unsigned: two corrupted parts, not one.
      //
      // 日本語
      // 分割条件の openEpisodeText.length > 0 を検証します。この条件がなければ、
      // 仕様に合わないプロキシが本文より先に署名を送ったとき、本文のない署名付きのエピソードと
      // 署名なしの本文が別々に確定し、破損した要素が二つできます。
      await expectConsolidated(
        [sig('s'), thought('A')],
        [signed('A', 's')],
        'signature before text',
        'p-signature-before-text',
      );
    });

    it('concatenates text across multiple deltas within the same still-open episode (the normal live-streaming shape)', async () => {
      // Guards `openEpisodeSignature !== ''` in the split: one thought chunk
      // per delta before the signature chunk is the NORMAL shape. Without it
      // every block fragments into N-1 unsigned parts plus a signed tail (on
      // proxy-hosted Claude with a tool_use, the truncation hazard again).
      //
      // 日本語
      // 分割条件の openEpisodeSignature !== '' を検証します。署名チャンクの前に
      // 差分ごとの思考チャンクが並ぶのは、通常の形式です。この条件がなければ、
      // 各ブロックは N-1 個の署名なしの要素と一つの署名付きの末尾に分かれます。
      // プロキシ経由の Claude で tool_use がある場合、再び切断時の問題が生じます。
      await expectConsolidated(
        [thought('part one '), thought('part two'), sig('sig')],
        [signed('part one part two', 'sig')],
        'multi-delta episode',
        'p-multi-delta-episode',
      );
    });

    it('should still emit a single trailing reasoning episode when the turn ends mid-reasoning with no subsequent tool call', async () => {
      await expectConsolidated(
        [thought('trailing thought'), sig('sigTrailing')],
        [signed('trailing thought', 'sigTrailing')],
        'trailing',
        'p-trailing',
      );
    });

    it('should preserve two OpenAI-Responses-shaped reasoning episodes (JSON-encoded signature payloads), each next to the function_call it preceded', async () => {
      // Match the Responses converter's completed-item envelope, preserving
      // each summary and payload next to the tool call it preceded.
      //
      // 日本語
      // Responses の変換器が出力する完了済み項目の形式に合わせ、
      // 各要約とペイロードを、それに続いていたツール呼び出しのそばに残します。
      const sigA = JSON.stringify({ id: 'rs_1', encrypted_content: 'encA' });
      const sigB = JSON.stringify({ id: 'rs_2', encrypted_content: 'encB' });
      await expectConsolidated(
        [
          ...[thought('reasoning for call 1'), sig(sigA), toolCall('call1')],
          ...[thought('reasoning for call 2'), sig(sigB), toolCall('call2')],
        ],
        [
          ...[signed('reasoning for call 1', sigA), toolCall('call1')],
          ...[signed('reasoning for call 2', sigB), toolCall('call2')],
        ],
        'responses-shaped',
        'p-responses-shaped',
      );
    });

    it('should preserve two back-to-back signature-only plaintext Responses reasoning episodes as separate signed parts', async () => {
      const sigA = JSON.stringify({ id: 'rs_plain_1', plaintext: true });
      const sigB = JSON.stringify({ id: 'rs_plain_2', plaintext: true });
      await expectConsolidated(
        [sig(sigA), sig(sigB), toolCall('call1')],
        [signed('', sigA), signed('', sigB), toolCall('call1')],
        'responses-plaintext-episodes',
        'p-responses-plaintext-episodes',
      );
    });

    it.each([
      ['', ''],
      ['', 'second summary'],
      ['first summary', ''],
      ['first summary', 'second summary'],
      ['   ', '\n'],
    ])(
      'preserves consecutive complete Responses payloads with summaries %j and %j',
      async (firstSummary, secondSummary) => {
        const recordAssistantTurn = vi.fn();
        const recordingChat = chatWithRecorder(recordAssistantTurn);
        const summaries = [firstSummary, secondSummary];
        const signatures = summaries.map((_, index) =>
          JSON.stringify({
            id: `rs_${index}`,
            encrypted_content: `opaque_${index}`,
          }),
        );
        const toolPart = toolCall('call1');
        const parts = summaries.flatMap((text, index) => [
          { thought: true, text: text.slice(0, 2) },
          { thought: true, text: text.slice(2) },
          sig(signatures[index]),
        ]);
        mockStream(
          (async function* () {
            for (const part of [...parts, toolPart]) yield modelChunk([part]);
            yield {
              candidates: [{ finishReason: 'STOP' }],
            } as GenerateContentResponse;
          })(),
        );

        await drain(
          await recordingChat.sendMessageStream(
            'm1',
            { message: 'preserve all reasoning items' },
            'p-complete-responses-payloads',
          ),
        );

        const expectedParts = [
          ...summaries.map((text, index) => ({
            thought: true,
            text,
            thoughtSignature: signatures[index],
          })),
          toolPart,
        ];
        expect(recordingChat.getHistory()[1].parts).toEqual(expectedParts);
        expect(recordAssistantTurn).toHaveBeenCalledOnce();
        expect(recordAssistantTurn.mock.calls[0][0].message).toEqual(
          expectedParts,
        );
      },
    );

    it('should still record a mid-turn signature-only reasoning episode with no accompanying text, rather than dropping it', async () => {
      // An empty-text signature-only chunk may still be replayable (Anthropic
      // spec), so it stays its own Part even before a functionCall.
      //
      // 日本語
      // 本文が空で署名だけのチャンクも、Anthropic の仕様では再送できる場合があります。
      // functionCall の前にあっても、独立した Part として残します。
      await expectConsolidated(
        [
          ...[thought('visible reasoning'), sig('sig1'), toolCall('call1')],
          ...[sig('sig2'), toolCall('call2')],
        ],
        [
          ...[signed('visible reasoning', 'sig1'), toolCall('call1')],
          ...[signed('', 'sig2'), toolCall('call2')],
        ],
        'mid-turn-signature-only',
        'p-mid-turn-signature-only',
      );
    });

    it('documents the accepted false positive: a truncated all-unsigned tool turn loses its trailing reasoning episode', async () => {
      // A KNOWN, accepted loss: truncated non-signing DeepSeek output
      // `[thought, functionCall, thought]` (unsigned) matches a signing
      // provider's lost final signature, so the trailing episode is popped
      // from history AND JSONL. Gating on "turn carries a signature" is wrong
      // at the recovery-coalescing site (see its doc); if this goes red on
      // purpose, update that doc. JSONL holds only because
      // `recordArgs.message` is built after the drop: a reorder would leave
      // the wedge shape for `--resume`.
      //
      // 日本語
      // 既知の、許容している情報の欠落です。署名を付けない DeepSeek の応答が途中で切れると、
      // 署名なしの [thought, functionCall, thought] が、
      // 署名するプロバイダーの最終署名が欠落した場合と同じ形になります。そのため末尾の思考は
      // 履歴と JSONL の両方から取り除きます。復旧結果をまとめる箇所で
      // ターンに署名があることを条件にすると誤りです（該当箇所の説明を参照）。
      // 意図的な変更でこの検証が失敗するなら、その説明も更新してください。JSONL で末尾が除かれるのは、
      // 取り除いた後で recordArgs.message を組み立てるためです。順序が逆なら、
      // --resume 時に復旧できない形が残ります。
      const recordAssistantTurn = vi.fn();
      const chatWithRecording = chatWithRecorder(recordAssistantTurn);
      await consolidate(
        [
          thought('first thought'),
          toolCall('call1'),
          thought('truncated second thought'),
        ],
        'truncated-all-unsigned',
        'p-truncated-all-unsigned',
        chatWithRecording,
      );

      const expectedParts = [thought('first thought'), toolCall('call1')];
      expect(chatWithRecording.getHistory()[1].parts).toEqual(expectedParts);
      expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
      expect(recordAssistantTurn.mock.calls[0]?.[0].message).toEqual(
        expectedParts,
      );
    });

    it.each([
      'sigA',
      '{broken',
      '{"id":"rs_1"}',
      '{"id":1,"encrypted_content":"enc"}',
      '{"id":"rs_1","encrypted_content":1}',
    ])('keeps unrecognized signature fragments together: %s', async (first) => {
      await expectConsolidated(
        [sig(first), sig('sigB'), toolCall('call1')],
        [signed('', first + 'sigB'), toolCall('call1')],
        'glued-signatures',
        'p-glued-signatures',
      );
    });
  });

  describe('auto-compression integration', () => {
    /** The `info` payload of a COMPRESSED stream event. （COMPRESSED ストリームイベントの info ペイロードです。） */
    const infoOf = (event: StreamEvent | undefined) =>
      (event as { info: ChatCompressionInfo }).info;

    const compressedEvent = (events: StreamEvent[]) =>
      events.find((event) => event.type === StreamEventType.COMPRESSED);

    /** The pre-send auto pass NOOPs; the reactive pass compresses to `history`. （送信前の自動圧縮は NOOP になり、エラー後の圧縮では結果を history に置き換えます。） */
    const reactiveCompaction = (
      originalTokenCount: number,
      history = summaryAck(),
    ) =>
      mockCompressOnce(noop(), compressed(originalTokenCount, 40_000, history));

    /** One outcome per request: an Error rejects it, a stream answers it. （リクエストごとに一つの結果を使います。Error なら拒否し、ストリームなら応答します。） */
    const mockRequests = (
      ...outcomes: Array<Error | AsyncGenerator<GenerateContentResponse>>
    ) => {
      for (const outcome of outcomes) {
        if (outcome instanceof Error)
          streamMock().mockRejectedValueOnce(outcome);
        else streamMock().mockResolvedValueOnce(outcome);
      }
    };

    const withReadCache = (invalidateReadCache: unknown) => {
      mockConfig.getExecutionEnvironment = () =>
        ({ invalidateReadCache }) as unknown as ReturnType<
          Config['getExecutionEnvironment']
        >;
    };

    const withBaseLlmClient = (generateText: unknown) =>
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        generateText,
      } as unknown as ReturnType<typeof mockConfig.getBaseLlmClient>);

    /** ~172K estimated tokens of inherited history. （引き継いだ履歴は推定で約 172K トークンです。） */
    const largeInheritedHistory = (): Content[] => [
      userText('x'.repeat(688_000)),
      modelText('ack'),
      userText('follow up'),
      modelText('response'),
    ];

    const snapshotReply = () => ({
      text: '<state_snapshot>compressed</state_snapshot>',
      usage: {
        promptTokenCount: 99_000,
        candidatesTokenCount: 1500,
        totalTokenCount: 100_500,
      },
    });

    function expectCompressedEvent(events: StreamEvent[]) {
      const event = compressedEvent(events);
      expect(event).toBeDefined();
      expect(infoOf(event).compressionStatus).toBe(
        CompressionStatus.COMPRESSED,
      );
    }

    it('keeps compressed history and token counts consistent if worker invalidation fails', async () => {
      chat.setLastPromptTokenCount(1000);
      withReadCache(vi.fn().mockRejectedValue(new Error('executor closed')));
      const newHistory = [userText('summary')];
      mockCompressOnce(compressed(1000, 200, newHistory));
      expect(
        (await chat.tryCompress('failed-invalidation', true)).compressionStatus,
      ).toBe(CompressionStatus.COMPRESSED);
      expect(chat.getHistory()).toEqual(newHistory);
      expect(chat.getLastPromptTokenCount()).toBe(200);
    });

    it('clears the execution environment cache before finishing compression', async () => {
      let completeInvalidation!: () => void;
      const invalidateReadCache = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            completeInvalidation = resolve;
          }),
      );
      withReadCache(invalidateReadCache);
      mockCompressOnce(compressed(1000, 200, [userText('summary')]));
      let finished = false;
      const compression = chat
        .tryCompress('container-compression', true)
        .then(() => {
          finished = true;
        });
      await vi.waitFor(() =>
        expect(invalidateReadCache).toHaveBeenCalledOnce(),
      );
      expect(finished).toBe(false);
      completeInvalidation();
      await compression;
      expect(finished).toBe(true);
    });

    it('releases the send-lock when auto-compression throws (no deadlock)', async () => {
      const compressSpy = vi
        .spyOn(ChatCompressionService.prototype, 'compress')
        .mockRejectedValueOnce(new Error('compression API down'));

      // The first send's compression rejects; streamDoneResolver must still
      // run so this.sendPromise resolves, or every later send blocks forever.
      //
      // 日本語
      // 初回送信の圧縮は失敗します。それでも streamDoneResolver を実行して
      // this.sendPromise を解決しないと、その後の送信が全て待ち続けます。
      await expect(send('first', 'prompt-id-deadlock-1')).rejects.toThrow(
        'compression API down',
      );

      // A leaked lock would hang this NOOP send.
      //
      // 日本語
      // ロックを解放し忘れると、この NOOP の送信が止まります。
      compressSpy.mockResolvedValueOnce(noop());
      mockStream(textStream('second response'));
      await sendDrain('second', 'prompt-id-deadlock-2');

      expect(compressSpy).toHaveBeenCalledTimes(2);
    });

    it('releases the send-lock when setup throws after compression', async () => {
      const compressSpy = mockCompress(noop());
      // Fail the post-compression getRequestHistory, not the hard-tier
      // estimator's getHistoryShallow(true) (used at lastPromptTokenCount 0).
      //
      // 日本語
      // 圧縮後の getRequestHistory で失敗させます。上限到達時の推定が
      // lastPromptTokenCount が 0 の場合に使う getHistoryShallow(true) は失敗させません。
      vi.spyOn(
        chat as unknown as { getRequestHistory: () => Content[] },
        'getRequestHistory',
      ).mockImplementationOnce(() => {
        throw new Error('history setup failed');
      });

      await expect(send('first', 'prompt-id-setup-deadlock-1')).rejects.toThrow(
        'history setup failed',
      );

      mockStream(textStream('second response'));
      await sendDrain('second', 'prompt-id-setup-deadlock-2');

      expect(compressSpy).toHaveBeenCalledTimes(2);
      expect(
        chat
          .getHistory()
          .some((entry) => entry.parts?.some((part) => part.text === 'first')),
      ).toBe(false);
    });

    it('seeds inherited token count via setLastPromptTokenCount', async () => {
      mockGeneratorConfig({ contextWindowSize: 264_000 });
      const subagentChat = new LlmChat(mockConfig, config, [
        userText('inherited'),
        modelText('inherited reply'),
      ]);
      subagentChat.setLastPromptTokenCount(123_456);
      expect(subagentChat.getLastPromptTokenCount()).toBe(123_456);

      // The service's threshold check sees the seeded inherited size, not
      // the constructor default of 0.
      //
      // 日本語
      // サービスの閾値判定は、コンストラクターの既定値である 0 ではなく、
      // あらかじめ設定した引き継ぎ履歴のサイズを受け取ります。
      const compressSpy = mockCompress(noop(123_456));
      mockStream(textStream());
      await sendDrain('go', 'prompt-id-seed', subagentChat);

      expect(compressSpy).toHaveBeenCalledTimes(1);
      // The effective count, not the bare seed: 123,456 + char/4 of 'go' (1),
      // lastOutputTokenCount 0. The exact value catches over- and
      // under-counting on the send path.
      //
      // 日本語
      // 実際の判定に使うカウントは基準値だけでなく、123,456 に go の文字数を 4 で割った推定値 1 を加えた数です。
      // lastOutputTokenCount は 0 です。値を正確に検証することで、
      // 送信処理での過大計上と過小計上の両方を検出します。
      expect(compressSpy.mock.calls[0][1].originalTokenCount).toBe(123_457);
      expect(compressSpy.mock.calls[0][1].precomputedEffectiveTokens).toBe(
        123_457,
      );
    });

    it('re-appends a suppressed hook block when the send compacts', async () => {
      mockCompressOnce(
        compressed(1000, 200, [userText('summary'), modelText('ok')]),
      );
      mockStream(textStream('answer'));

      await drain(
        await chat.sendMessageStream(
          'test-model',
          { message: 'go' },
          'prompt-id-hook-compaction',
          undefined,
          { suppressedHookContext: 'CTX' },
        ),
      );

      expect(
        chat
          .getHistory()
          .flatMap((entry) => entry.parts ?? [])
          .filter((part) => part.text === wrapUserPromptSubmitContext('CTX')),
      ).toHaveLength(1);
    });

    it('does not append a second suppressed hook block when the request already carries it', async () => {
      mockCompressOnce(
        compressed(1000, 200, [userText('summary'), modelText('ok')]),
      );
      mockStream(textStream('answer'));

      // The ACP send re-appends the block after a compaction of its own and
      // still forwards the option, so this rescue must not add a second copy.
      //
      // 日本語
      // ACP の送信側は独自に圧縮した後でブロックを再び追加し、オプションも渡します。
      // この救済処理では同じブロックをもう一つ追加してはいけません。
      await drain(
        await chat.sendMessageStream(
          'test-model',
          {
            message: [{ text: 'go' }, createUserPromptSubmitContextPart('CTX')],
          },
          'prompt-id-hook-already-present',
          undefined,
          { suppressedHookContext: 'CTX' },
        ),
      );

      expect(
        chat
          .getHistory()
          .flatMap((entry) => entry.parts ?? [])
          .filter((part) => part.text === wrapUserPromptSubmitContext('CTX')),
      ).toHaveLength(1);
    });

    it('leaves a suppressed hook block unappended when the send does not compact', async () => {
      mockCompress(noop());
      mockStream(textStream('answer'));

      await drain(
        await chat.sendMessageStream(
          'test-model',
          { message: 'go' },
          'prompt-id-hook-no-compaction',
          undefined,
          { suppressedHookContext: 'CTX' },
        ),
      );

      // The COMPRESSED conjunct is the whole gate: `compressionInfo` is
      // assigned on every send (NOOP on the exact-route arm), so without it
      // the rescue would re-append on every suppressed turn.
      //
      // 日本語
      // COMPRESSED の条件が追加の可否を決めます。compressionInfo は送信のたびに代入され、
      // ルートが正確に一致する分岐では NOOP になります。この条件がなければ、
      // 抑制したターン全てで救済処理がブロックを再追加します。
      expect(
        chat
          .getHistory()
          .flatMap((entry) => entry.parts ?? [])
          .filter((part) => part.text === wrapUserPromptSubmitContext('CTX')),
      ).toHaveLength(0);
    });

    it('re-appends a suppressed hook block when a reactive compaction replaces history', async () => {
      reactiveCompaction(135_000);
      mockRequests(tooLong(), textStream('answer after compaction'));

      await drain(
        await chat.sendMessageStream(
          'test-model',
          { message: 'latest' },
          'prompt-id-hook-reactive-compaction',
          undefined,
          { suppressedHookContext: 'CTX' },
        ),
      );

      const sentParts = (
        requestAt(1) as { contents: Content[] }
      ).contents.flatMap((entry) => entry.parts ?? []);
      expect(
        sentParts.filter(
          (part) => part.text === wrapUserPromptSubmitContext('CTX'),
        ),
      ).toHaveLength(1);
      expect(
        chat.findLastHistoryEntry((entry) =>
          hasUserPromptSubmitContext(entry, 'CTX'),
        ),
      ).toBeDefined();
    });

    it('yields a COMPRESSED stream event as the first event after auto-compression succeeds', async () => {
      mockCompressOnce(
        compressed(1000, 200, [userText('summary'), modelText('ok')]),
      );
      mockStream(textStream('answer'));

      const events = await sendCollect('go', 'prompt-id-yield-compressed');

      expect(events.length).toBeGreaterThan(0);
      expect(events[0].type).toBe(StreamEventType.COMPRESSED);
      expect(infoOf(events[0]).compressionStatus).toBe(
        CompressionStatus.COMPRESSED,
      );
      expect(infoOf(events[0]).newTokenCount).toBe(200);
    });

    it('persists the in-flight user turn in the in-send compression snapshot', async () => {
      // Resume replaces history with this pre-push compression snapshot.
      //
      // 日本語
      // 再開時は、入力を追加する前に撮ったこの圧縮スナップショットで履歴を置き換えます。
      const compressedHistory: Content[] = [
        { role: 'user', parts: [{ text: 'COMPACTION_SUMMARY' }] },
        { role: 'model', parts: [{ text: 'ACK' }] },
      ];
      // Derive ids synchronously, as the real recording service does.
      //
      // 日本語
      // 実際の記録サービスと同じく、同期的に ID を求めます。
      const recordedPromptIds: Array<Array<string | null>> = [];
      const recordChatCompression = vi.fn(
        (payload: { compressedHistory: Content[] }) => {
          recordedPromptIds.push(
            payload.compressedHistory.map(
              (content) => getApiHistoryPromptId(content) ?? null,
            ),
          );
        },
      );
      const chatWithRecording = newChat({
        recorder: { recordAssistantTurn: vi.fn(), recordChatCompression },
      });
      mockCompressOnce(
        compressResult(
          CompressionStatus.COMPRESSED,
          compressedHistory,
          100_000,
          40_000,
          true,
        ),
      );
      mockStream(textStream('ANSWER_TO_P'));

      const promptId = 'probe-session########7';
      await drain(
        await chatWithRecording.sendMessageStream(
          'test-model',
          { message: 'QUESTION_P' },
          'prompt-id-in-send-compaction-roundtrip',
          undefined,
          { promptId },
        ),
      );

      expect(recordChatCompression).toHaveBeenCalledTimes(1);
      const recordPayload = recordChatCompression.mock.calls[0][0] as {
        compressedHistory: Content[];
      };
      expect(
        recordPayload.compressedHistory.map((content) =>
          content.parts?.map((part) => part.text).join(''),
        ),
      ).toEqual(['COMPACTION_SUMMARY', 'ACK', 'QUESTION_P']);
      // The mark must already be on the recorded copy.
      //
      // 日本語
      // 記録用のコピーにもこの時点で印が付いている必要があります。
      const promptIds = recordedPromptIds[0]!;
      expect(promptIds).toEqual([null, null, promptId]);

      // Round-trip the persisted shape through the resume builder.
      //
      // 日本語
      // 永続化した形式を再開用のビルダーに通し、同じ内容を取り出せることを確認します。
      const resumed = buildApiHistoryFromConversation({
        messages: [
          {
            type: 'user',
            message: { role: 'user', parts: [{ text: 'QUESTION_P' }] },
            promptId,
          },
          {
            type: 'system',
            subtype: 'chat_compression',
            systemPayload: { ...recordPayload, promptIds },
          },
          {
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'ANSWER_TO_P' }] },
          },
        ] as unknown as ChatRecord[],
      });
      expect(resumed.map((content) => content.role)).toEqual([
        'user',
        'model',
        'user',
        'model',
      ]);
      expect(
        resumed.map((content) =>
          content.parts?.map((part) => part.text).join(''),
        ),
      ).toEqual(['COMPACTION_SUMMARY', 'ACK', 'QUESTION_P', 'ANSWER_TO_P']);
      expect(findApiHistoryPromptIndex(resumed, promptId)).toBe(2);
    });

    it('forwards the pending user message and request config to compression', async () => {
      // The cheap-gate sizes the prompt with estimatePromptTokens(history,
      // pendingUserMessage, lastPromptTokenCount), so the first send after
      // inherited history (count 0) can compact: sendMessageStream MUST pass
      // its user message through tryCompress to service.compress.
      //
      // 日本語
      // 簡易判定は estimatePromptTokens(history, pendingUserMessage, lastPromptTokenCount) で
      // プロンプトの大きさを見積もります。履歴を引き継いだ後の初回送信でも、カウントが 0 の状態から
      // 圧縮を実行できるよう、sendMessageStream はユーザーメッセージを
      // tryCompress 経由で service.compress に渡す必要があります。
      expect(chat.getLastPromptTokenCount()).toBe(0);

      const compressSpy = mockCompressOnce(compressed(150_000, 40_000));
      mockStream(textStream('answer'));

      const userMessageText = 'next user prompt';
      const requestTools = [
        {
          functionDeclarations: [
            { name: 'subagent_tool', description: 'Subagent-only tool' },
          ],
        },
      ];
      const stream = await chat.sendMessageStream(
        'test-model',
        { message: userMessageText, config: { tools: requestTools } },
        'prompt-id-first-turn',
      );
      // COMPRESSED first: fed the pending message, the cheap-gate sized it.
      //
      // 日本語
      // 初めに COMPRESSED が届きます。送信待ちのメッセージが簡易判定に渡り、大きさが見積もられたことを示します。
      const first = await stream.next();
      expect(first.done).toBe(false);
      expect(first.value?.type).toBe(StreamEventType.COMPRESSED);
      await drain(stream); // releases the send-lock（送信ロックを解放します。）

      expect(compressSpy).toHaveBeenCalledTimes(1);
      const passedOpts = compressSpy.mock.calls[0][1];
      expect(passedOpts.pendingUserMessage).toBeDefined();
      expect(passedOpts.pendingUserMessage?.role).toBe('user');
      expect(
        passedOpts.pendingUserMessage?.parts?.some(
          (part) => part.text === userMessageText,
        ),
      ).toBe(true);
      expect(passedOpts.requestGenerationConfig?.tools).toBe(requestTools);
    });

    it('triggers cache-sharing compaction end-to-end when a provider token count is available (R3.4)', async () => {
      // Reviewer R3.4: the test above mocks the service, so the real
      // cheap-gate never runs. This runs the full chain with the provider
      // token anchor cache sharing needs: sendMessageStream → tryCompress →
      // real compress → cheap-gate (172K anchor) → real splitter →
      // cache-sharing request (mocked at baseLlmClient) → persistence.
      //
      // 日本語
      // レビューの R3.4 に対応します。上のテストはサービスをモックするので、
      // 実際の簡易判定は実行しません。このテストではキャッシュ共有に必要な
      // プロバイダーのトークン数を基準値にし、sendMessageStream から tryCompress、
      // 実際の compress、簡易判定（基準値 172K）、実際の分割処理、
      // キャッシュ共有リクエスト（baseLlmClient でモック）、永続化まで一連の処理を実行します。
      chat.setHistory(largeInheritedHistory());
      chat.setLastPromptTokenCount(172_000);
      expect(chat.getLastPromptTokenCount()).toBe(172_000);

      // 200K DEFAULT_TOKEN_LIMIT: auto 170K, hard 177K; ~172K sits between,
      // so the cheap-gate (force=false) compacts without hard-rescue.
      //
      // 日本語
      // DEFAULT_TOKEN_LIMIT が 200K なら自動圧縮の閾値は 170K、上限到達時の閾値は 177K です。
      // 約 172K はその間に収まるので、上限到達時の救済処理を使わず簡易判定（force=false）で圧縮します。
      const coldSpy = vi.spyOn(sideQueryModule, 'runSideQuery');
      const generateText = vi.fn().mockResolvedValue(snapshotReply());
      withBaseLlmClient(generateText);
      mockStream(textStream('done'));

      expectCompressedEvent(
        await sendCollect('follow-up after restore', 'prompt-r3-4'),
      );
      // Google GenAI takes the cache-sharing request, not the cold query.
      //
      // 日本語
      // Google GenAI はキャッシュを共有するリクエストを使い、キャッシュのない問い合わせは使いません。
      expect(generateText).toHaveBeenCalled();
      expect(coldSpy).not.toHaveBeenCalled();
    });

    it('routes zero-baseline compression through the cold side query end-to-end (R5-3)', async () => {
      // R3.4 without a provider anchor: at lastPromptTokenCount 0 a non-zero
      // baseline is derived locally and the service skips cache sharing for
      // the cold side query. A gate re-sourced from opts.originalTokenCount
      // would mis-route to the shared path; a dropped derivation zeroes it.
      //
      // 日本語
      // プロバイダーの基準値がない場合の R3.4 です。lastPromptTokenCount が 0 のとき、
      // 0 以外の基準値をローカルで求め、サービスはキャッシュを共有せず
      // 補助問い合わせを行います。判定が opts.originalTokenCount を基準にすると
      // 誤って共有経路に入り、算出処理を省くと値が 0 になってしまいます。
      chat.setHistory(largeInheritedHistory());
      expect(chat.getLastPromptTokenCount()).toBe(0);

      const compressSpy = vi.spyOn(
        ChatCompressionService.prototype,
        'compress',
      );
      const coldSpy = vi
        .spyOn(sideQueryModule, 'runSideQuery')
        .mockResolvedValue(snapshotReply() as never);
      const generateText = vi.fn();
      withBaseLlmClient(generateText);
      mockStream(textStream('done'));

      expectCompressedEvent(
        await sendCollect('follow-up after restore', 'prompt-r5-3'),
      );
      expect(compressSpy.mock.calls[0][1].originalTokenCount).toBeGreaterThan(
        0,
      );
      expect(generateText).not.toHaveBeenCalled();
      expect(coldSpy).toHaveBeenCalledTimes(1);
    });

    it('clears consecutiveFailures after a forced successful compression', async () => {
      const compressSpy = vi.spyOn(
        ChatCompressionService.prototype,
        'compress',
      );

      // 1: auto-compression fails. The service saw 0; tryCompress's failure
      // branch then increments the chat's counter to 1.
      //
      // 日本語
      // 1 回目は自動圧縮が失敗します。サービスへのカウントは 0 で、
      // tryCompress の失敗分岐がチャットのカウンターを 1 に増やします。
      compressSpy.mockResolvedValueOnce(
        failed(CompressionStatus.COMPRESSION_FAILED_API_ERROR, 100_000),
      );
      mockStream(textStream());
      await sendDrain('first', 'prompt-latch-1');
      expect(compressSpy.mock.calls[0][1].consecutiveFailures).toBe(0);

      // 2: a forced /compress succeeds. force bypasses the breaker but still
      // forwards the carried counter (1) as-is; success must reset it so
      // later auto-compressions are not suppressed.
      //
      // 日本語
      // 2 回目は強制した /compress が成功します。force によって停止条件を通過しますが、
      // 引き継いだカウンター（1）はそのまま渡します。成功したらカウンターをリセットし、
      // 以降の自動圧縮が無効のままにならないようにします。
      compressSpy.mockResolvedValueOnce(compressed(100_000, 30_000));
      await chat.tryCompress('prompt-latch-force', true);
      expect(compressSpy.mock.calls[1][1].consecutiveFailures).toBe(1);

      // 3: the next auto-compression sees the reset counter.
      //
      // 日本語
      // 3 回目となる次の自動圧縮では、リセット済みのカウンターを読みます。
      compressSpy.mockResolvedValueOnce(noop(30_000));
      mockStream(textStream());
      await sendDrain('second', 'prompt-latch-2');
      expect(compressSpy.mock.calls[2][1].consecutiveFailures).toBe(0);
    });

    it('keeps a catalog-only overflow reseed out of user and fork turn counts', async () => {
      mockConfig.getAutoMemoryContext = () => 'OVERFLOW_CATALOG_SENTINEL';
      const compacted = await composePostCompactHistory([], 'Summary.');
      expect(compacted.at(-1)?.role).toBe('model');
      const compressSpy = reactiveCompaction(135_000, compacted);
      mockRequests(
        new Error(
          "This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens.",
        ),
        textStream('answer after compact'),
      );

      await sendCollect('continue the work', 'catalog-only-overflow');

      expect(compressSpy).toHaveBeenCalledTimes(2);
      expect(compressSpy.mock.calls[1][1].force).toBe(true);
      const retry = requestAt(1).contents as Content[];
      const reseed = retry.at(-1)!;
      expect(reseed.role).toBe('user');
      expect(reseed.parts).toHaveLength(1);
      expect(reseed.parts?.[0].text).toContain('OVERFLOW_CATALOG_SENTINEL');
      expect(isSystemReminderContent(reseed)).toBe(true);
      expect(isApiUserPrompt(reseed)).toBe(false);
      const snapshot = reseed.parts![0];
      const realPrompt = content(
        'user',
        { text: 'real user prompt' },
        snapshot,
      );
      expect(isSystemReminderContent(realPrompt)).toBe(false);
      expect(isApiUserPrompt(realPrompt)).toBe(true);
      for (const part of [
        { text: '' },
        { inlineData: { mimeType: 'image/png', data: 'image' } },
        { text: '[Old inline media cleared: image/png]' },
      ]) {
        expect(
          isApiUserPrompt(content('user', part, snapshot), {
            excludeClearedMediaPlaceholders: true,
          }),
        ).toBe(false);
      }
      const history = [
        realPrompt,
        modelText('earlier answer'),
        reseed,
        modelText('continued'),
      ];
      expect(selectForkHistory(history, 1)).toEqual(history);
      const notification = {
        text: '<task-notification>task completed</task-notification>',
      };
      const delivered = content(
        'user',
        { text: '<system-reminder>active plan</system-reminder>' },
        notification,
        snapshot,
      );
      const options = { excludeTaskNotifications: true };
      expect(isApiUserPrompt(delivered, options)).toBe(false);
      expect(
        isApiUserPrompt(
          content(
            'user',
            { text: 'inspect the result' },
            notification,
            snapshot,
          ),
          options,
        ),
      ).toBe(true);
      const rewindHistory = [
        userText('first prompt'),
        modelText('first answer'),
        delivered,
        modelText('notification answer'),
        userText('second prompt'),
      ];
      expect(countApiUserPrompts(rewindHistory, options)).toBe(2);
      expect(findApiRewindCutPoint(rewindHistory, 1, options)).toBe(4);
    });

    it('reactively compresses and retries once after a context overflow error', async () => {
      const compressedHistory = [
        userText('summary'),
        modelText('ack'),
        userText('latest'),
      ];
      const expectedRequestContents = structuredClone(compressedHistory);
      const compressSpy = reactiveCompaction(135_000, compressedHistory);
      mockRequests(
        new Error(
          "This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens.",
        ),
        textStream('answer after compact'),
      );

      const events = await sendCollect('latest', 'prompt-id-reactive-compact');

      expect(compressSpy).toHaveBeenCalledTimes(2);
      const reactiveOpts = compressSpy.mock.calls[1][1];
      expect(reactiveOpts.force).toBe(true);
      expect(reactiveOpts.trigger).toBe('auto');
      expect(reactiveOpts.originalTokenCount).toBe(135_000);
      expect(reactiveOpts.precomputedEffectiveTokens).toBe(135_000);
      // The ceiling is the error's FIRST number (`limitTokens`), not the
      // actual count: this is the only assertion covering the
      // producer→`tryCompress`→`compress()` hops, so dropping either forward
      // or swapping in `actualTokens` must turn it red (#13432).
      //
      // 日本語
      // 上限はエラーに含まれる最初の数値、limitTokens です。このテストだけが
      // 生成元から tryCompress を経て compress() に届くまでの値を検証します。
      // いずれかの段階で値の受け渡しを省いた場合も、
      // actualTokens に置き換えた場合もテストが失敗する必要があります（#13432）。
      expect(reactiveOpts.observedServerCeiling).toBe(128_000);
      // The kind travels on the same producer→`tryCompress`→`compress()`
      // hops: an input-bound ceiling must not size an output budget
      // downstream (#13876).
      //
      // 日本語
      // 上限の種類も、同じく生成元から tryCompress を経て compress() に渡ります。
      // 入力に対する上限を使って、後段で出力枠の大きさを
      // 決めないことを確認します（#13876）。
      expect(reactiveOpts.observedServerCeilingKind).toBe('total');
      // The route that reported the ceiling must travel with it, or the
      // service cannot tell a retry on that route from a side-query on another
      // one (#13876). Same producer→tryCompress→compress() hop.
      //
      // 日本語
      // 上限を報告したルートも、一緒に渡す必要があります。
      // そうすることでサービスは同じルートでの再試行と、別ルートへの
      // 補助問い合わせを区別できます（#13876）。生成元から tryCompress を経て compress() に伝わります。
      expect(reactiveOpts.requestRouteKey).toBe(
        mockConfig.getModelRouteIdentity(mockConfig.getModel()),
      );
      expectStreamCalls(2);
      expect(requestAt(1).contents).toEqual(expectedRequestContents);
      expect(events[0]?.type).toBe(StreamEventType.COMPRESSED);
      // The overflow message reports the actual count (135000), so the
      // published original count is provider-authoritative: no `~` marker.
      //
      // 日本語
      // 上限超過のメッセージに実際のトークン数（135000）があるので、公開する元のカウントは
      // プロバイダーの測定値です。推定を示す ~ は付きません。
      expect(infoOf(events[0]).originalTokenCountIsEstimated).toBe(false);
      expect(events[1]?.type).toBe(StreamEventType.RETRY);
      expect(events[1]).not.toHaveProperty('retryInfo');
      expect(hasChunkText(events, 'answer after compact')).toBe(true);
    });

    it('reactively compresses and retries once after a Kimi longer-than-context-length error', async () => {
      const compressedHistory = [
        userText('summary'),
        modelText('ack'),
        userText('latest'),
      ];
      const expectedRequestContents = structuredClone(compressedHistory);
      const compressSpy = reactiveCompaction(1_347_344, compressedHistory);
      mockRequests(
        new Error(
          "400 The input (1347344 tokens) is longer than the model's context length (1048576 tokens).",
        ),
        textStream('answer after compact'),
      );

      const events = await sendCollect(
        'latest',
        'prompt-id-reactive-compact-kimi',
      );

      expect(compressSpy).toHaveBeenCalledTimes(2);
      const reactiveOpts = compressSpy.mock.calls[1][1];
      expect(reactiveOpts.force).toBe(true);
      expect(reactiveOpts.trigger).toBe('auto');
      expect(reactiveOpts.originalTokenCount).toBe(1_347_344);
      expect(reactiveOpts.precomputedEffectiveTokens).toBe(1_347_344);
      expect(reactiveOpts.observedServerCeiling).toBe(1_048_576);
      expect(reactiveOpts.observedServerCeilingKind).toBe('total');
      expectStreamCalls(2);
      expect(requestAt(1).contents).toEqual(expectedRequestContents);
      expect(events[0]?.type).toBe(StreamEventType.COMPRESSED);
      expect(infoOf(events[0]).originalTokenCountIsEstimated).toBe(false);
      expect(events[1]?.type).toBe(StreamEventType.RETRY);
      expect(hasChunkText(events, 'answer after compact')).toBe(true);
    });

    it('suppresses retained catalogs in advisor and non-cache follow-up inputs without changing raw history', async () => {
      const { AdvisorTool } = await import('../tools/advisor.js');
      const { runWithAgentChat } = await import(
        '../agents/runtime/agent-context.js'
      );
      const forkedAgent = await import('../agents/forkedAgent.js');
      const { generatePromptSuggestion } = await import(
        '../followup/suggestionGenerator.js'
      );
      const CATALOG_SENTINEL = 'AUXILIARY_CATALOG_SENTINEL';
      let catalog: string = CATALOG_SENTINEL;
      mockConfig.getAutoMemoryContext = () => catalog;
      const snapshot = getAutoMemorySnapshot([], catalog)!;
      chat.setHistory([
        content('user', { text: 'inspect the package' }, snapshot),
        modelText('inspected'),
        userText('check the tests'),
        content('model', { text: 'checked' }, fnCall('advisor', {})),
      ]);
      const raw = chat.getHistory();
      const last = chat.peekLastHistoryEntry();
      expect(JSON.stringify(chat.getHistory(true))).toContain(CATALOG_SENTINEL);
      expect(JSON.stringify(chat.getHistoryTail(40, true))).toContain(
        CATALOG_SENTINEL,
      );
      catalog = '';

      mockConfig.getFastModel = () => undefined;
      mockConfig.getAdvisorModel = () => 'advisor-model';
      mockConfig.tryConsumeAdvisorUse = () => true;
      const reply = {
        status: 'completed' as const,
        filesTouched: [],
        text: 'Review the test results.',
        model: 'advisor-model',
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          cacheHitTokens: 0,
        },
      };
      const advisor = vi
        .spyOn(forkedAgent, 'runForkedAgent')
        .mockResolvedValue(reply);
      const result = await runWithAgentChat(chat, () =>
        new AdvisorTool(mockConfig)
          .build({})
          .execute(new AbortController().signal),
      );
      expect(result.error).toBeUndefined();
      expect(advisor).toHaveBeenCalledOnce();
      expect(advisor.mock.calls[0][0]).toHaveProperty(
        'userMessage',
        expect.stringContaining('inspect the package'),
      );
      expect(JSON.stringify(advisor.mock.calls[0][0])).not.toContain(
        CATALOG_SENTINEL,
      );

      const generateText = vi.fn().mockResolvedValue({ text: 'run the tests' });
      withBaseLlmClient(generateText);
      await generatePromptSuggestion(
        mockConfig,
        chat.getHistoryTail(40, true),
        new AbortController().signal,
        { enableCacheSharing: false },
      );
      expect(generateText).toHaveBeenCalledOnce();
      const outbound = JSON.stringify(generateText.mock.calls[0][0].contents);
      expect(outbound).toContain('check the tests');
      expect(outbound).not.toContain(CATALOG_SENTINEL);

      // The side queries strip marked snapshots unconditionally, so witness
      // them with the catalog ACTIVE: under suppression their strip and the
      // curated readers' conditional filter produce the same payload.
      //
      // 日本語
      // 補助問い合わせは印の付いたスナップショットを常に除くので、確認時は
      // カタログを有効にします。抑制中は補助問い合わせによる除去と
      // 選別済みの読み取りで行う条件付きの除去が、同じリクエスト内容になります。
      catalog = CATALOG_SENTINEL;
      expect(JSON.stringify(chat.getHistoryShallow())).toContain(
        CATALOG_SENTINEL,
      );
      const { generateSessionRecap } = await import(
        '../services/sessionRecap.js'
      );
      const { tryGenerateSessionTitle } = await import(
        '../services/sessionTitle.js'
      );
      mockConfig.getLlmClient = () =>
        ({
          getHistoryShallow: (curated = false) =>
            chat.getHistoryShallow(curated),
        }) as ReturnType<Config['getLlmClient']>;
      generateText.mockClear();
      generateText.mockResolvedValue({
        text: '<recap>Checked the package.</recap>',
      });
      expect(
        await generateSessionRecap(mockConfig, new AbortController().signal),
      ).toBe('Checked the package.');
      expect(generateText).toHaveBeenCalledOnce();
      expect(
        JSON.stringify(generateText.mock.calls[0][0].contents),
      ).not.toContain('memory catalog');
      expect(
        JSON.stringify(generateText.mock.calls[0][0].contents),
      ).not.toContain(CATALOG_SENTINEL);
      const generateJson = vi
        .fn()
        .mockResolvedValue({ title: 'Package checks' });
      mockConfig.getFastModel = () => 'fast-model';
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        generateJson,
      } as unknown as ReturnType<Config['getBaseLlmClient']>);
      await tryGenerateSessionTitle(mockConfig, new AbortController().signal);
      expect(generateJson).toHaveBeenCalledOnce();
      expect(JSON.stringify(generateJson.mock.calls[0][0].contents)).toContain(
        'check the tests',
      );
      expect(
        JSON.stringify(generateJson.mock.calls[0][0].contents),
      ).not.toContain('memory catalog');
      expect(
        JSON.stringify(generateJson.mock.calls[0][0].contents),
      ).not.toContain(CATALOG_SENTINEL);
      expect(chat.getHistory()).toEqual(raw);
      expect(chat.getHistoryTail(40)).toEqual(raw);
      expect(chat.getHistoryLength()).toBe(raw.length);
      expect(chat.peekLastHistoryEntry()).toBe(last);
    });

    it('re-issues the durability snapshot after reactive compaction', async () => {
      const compressedHistory = [
        userText('summary'),
        modelText('ack'),
        userText('latest'),
      ];
      // The fixture appends the answer to the same array, so freeze what the
      // retry must have captured before the send runs.
      //
      // 日本語
      // フィクスチャーは同じ配列に応答を追加するため、
      // 再試行で記録しておくべき内容を送信前に固定します。
      const expectedContents = structuredClone(compressedHistory);
      reactiveCompaction(135_000, compressedHistory);
      mockRequests(
        new Error(
          "This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens.",
        ),
        textStream('answer after compact'),
      );
      const snapshots: Content[][] = [];

      const stream = await chat.sendMessageStream(
        'test-model',
        { message: 'latest' },
        'prompt-id-recompress-resnapshot',
        undefined,
        {
          onPreparedRequest: async (prepared) => {
            snapshots.push(prepared.request.contents);
          },
        },
      );
      await drain(stream);

      // One capture per attempt. The retry must capture the compacted history:
      // its snapshot is what recovery re-sends, so replaying the captured
      // pre-compaction contents would durably persist the oversized request
      // that the provider just rejected.
      //
      // 日本語
      // 試行ごとに一回記録します。再試行で記録するのは圧縮後の履歴です。
      // 復旧ではその時のスナップショットを送り直します。圧縮前に記録した内容を再送すると、
      // プロバイダーが拒否したばかりの大きすぎるリクエストが
      // 永続化されてしまいます。
      expect(snapshots).toHaveLength(2);
      expect(snapshots[1]).not.toEqual(snapshots[0]);
      expect(snapshots[1]).toEqual(expectedContents);
    });

    /** Reactive overflow without an actual count: the baseline is a `~` projection. （実測値がない状態で上限超過に対処する場合、基準値は ~ を付けた推定値です。） */
    async function expectProjectedBaseline(
      message: string,
      promptId: string,
      tokens: number,
    ) {
      const compressSpy = reactiveCompaction(tokens);
      mockRequests(new Error(message), textStream('answer after compact'));
      const events = await sendCollect('latest', promptId);
      expect(compressSpy).toHaveBeenCalledTimes(2);
      expect(compressSpy.mock.calls[1][1].originalTokenCount).toBe(tokens);
      expect(
        infoOf(compressedEvent(events)).originalTokenCountIsEstimated,
      ).toBe(true);
    }

    it('uses the parsed context limit when reactive overflow lacks an actual token count', async () => {
      // No actual token count: the published original count is the parsed
      // limit, a projection that must keep the `~` estimated marker.
      //
      // 日本語
      // 実際のトークン数がないので、表示する圧縮前のカウントには解析できた上限を使います。
      // これは推定値であるため、~ を残します。
      await expectProjectedBaseline(
        "This model's maximum context length is 128000 tokens.",
        'prompt-id-reactive-limit-only',
        128_000,
      );
    });

    /** A mid-stream `error` must compact (first) instead of replaying. （ストリームの途中で error が届いた場合は、再送より先に圧縮する必要があります。） */
    async function expectCompactsInsteadOfReplay(
      error: Error,
      promptId: string,
    ) {
      const compressSpy = reactiveCompaction(128_000);
      mockStreamsOnce(
        streamThenThrow([], error),
        textStream('answer after compact'),
      );
      const events = await sendCollect('latest', promptId);
      // A replay would emit a plain RETRY with no COMPRESSED event at all
      // and never call compress.
      //
      // 日本語
      // 再送では通常の RETRY が出るだけで、COMPRESSED は一度も出ず、
      // compress も呼び出されません。
      expect(events[0]?.type).toBe(StreamEventType.COMPRESSED);
      expect(compressSpy).toHaveBeenCalledTimes(2);
      expect(events[1]?.type).toBe(StreamEventType.RETRY);
      expect(hasChunkText(events, 'answer after compact')).toBe(true);
    }

    it('compacts a status-less upstream overflow instead of replaying it', async () => {
      // A gateway relays an input-length rejection into an already-200 stream
      // (no status, a request id, `Range` unknown to the permanence list): a
      // retryable upstream failure. Re-sending cannot shrink it (continuation
      // grows it), so the gate must fall through to one-shot compaction.
      //
      // 日本語
      // ゲートウェイは、入力長の超過による拒否を、すでに HTTP 200 を返したストリームに送ります。
      // ステータスなしでリクエスト ID があり、Range は恒久エラーの一覧にないため、
      // 再試行可能な上流エラーになります。再送してもサイズは縮まず、途中からの続行ではむしろ増えるので、
      // 一度限りの圧縮に進む必要があります。
      await expectCompactsInsteadOfReplay(
        Object.assign(
          new Error(
            "This model's maximum context length is 128000 tokens. " +
              'However, your messages resulted in 135000 tokens.',
          ),
          { code: 'Range', requestID: 'req-1' },
        ),
        'prompt-statusless-overflow-compacts',
      );
    });

    it('compacts a status-less payload overflow instead of replaying it', async () => {
      // Byte-size sibling: a proxy's bare 413 reason phrase (no status, a
      // request id) is a retryable upstream failure; only the payload-overflow
      // exclusion keeps it out of the replay gate.
      //
      // 日本語
      // 同様の事例として、バイト数による拒否もあります。プロキシがステータスを付けず HTTP 413 の理由文と
      // リクエスト ID だけを返すと、再試行可能な上流エラーになります。
      // ペイロード超過を除外する判定だけが、このエラーを再送の対象から外します。
      await expectCompactsInsteadOfReplay(
        Object.assign(new Error('413 Request Entity Too Large'), {
          requestID: 'req-1',
        }),
        'prompt-statusless-payload-overflow-compacts',
      );
    });

    it('uses the configured context window when reactive overflow has no token counts', async () => {
      mockGeneratorConfig({ contextWindowSize: 262_144 });
      // Neither actual nor limit tokens parsed: the configured window is a
      // fallback projection and must keep the `~` estimated marker.
      //
      // 日本語
      // 実際のトークン数も上限も解析できないとき、設定されたコンテキスト枠を代替の推定値として使います。
      // 推定を示す ~ は残す必要があります。
      await expectProjectedBaseline(
        'context_length_exceeded',
        'prompt-id-reactive-window-fallback',
        262_144,
      );
    });

    describe('Omni overflow recovery on LlmChat', () => {
      beforeEach(() => {
        degradeOmniMediaMock.mockReset();
        Object.assign(mockConfig, {
          getOmniProcessingConfig: () => ({
            limits: { maxTransportPasses: 1 },
          }),
        });
      });

      const image = (fileUri: string): Part[] => [
        { fileData: { mimeType: 'image/png', fileUri } },
      ];

      it('rebuilds the request from degraded media before compressing history', async () => {
        const compress = mockCompress(noop());
        degradeOmniMediaMock.mockImplementation(
          async (_config, history: Content[]) => {
            history.at(-1)!.parts = image('oss://degraded');
            return { replacedParts: 1, degradedResources: 1 };
          },
        );
        mockRequests(
          new Error('context_length_exceeded'),
          textStream('recovered'),
        );
        const events = await sendCollect(
          image('oss://original'),
          'omni-recovery',
        );
        expect(degradeOmniMediaMock).toHaveBeenCalledOnce();
        expect(compress).toHaveBeenCalledTimes(1);
        const retry = JSON.stringify(requestAt(1));
        expect(retry).toContain('oss://degraded');
        expect(retry).not.toContain('oss://original');
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(1);
      });

      it('bounds degradation and then follows the existing compression failure path', async () => {
        mockCompress(noop());
        degradeOmniMediaMock.mockResolvedValue({
          replacedParts: 1,
          degradedResources: 1,
        });
        streamMock().mockRejectedValue(new Error('context_length_exceeded'));
        const stream = await send('latest', 'omni-bound');
        await expect(drain(stream)).rejects.toThrow('context_length_exceeded');
        expect(degradeOmniMediaMock).toHaveBeenCalledOnce();
        expectStreamCalls(2);
      });

      it('does not degrade media on a byte-only HTTP 413', async () => {
        mockCompress(noop());
        streamMock().mockRejectedValue(
          Object.assign(new Error('Request Entity Too Large'), { status: 413 }),
        );
        const stream = await send('latest', 'omni-413');
        await expect(drain(stream)).rejects.toThrow();
        expect(degradeOmniMediaMock).not.toHaveBeenCalled();
      });

      it('propagates cancellation during degradation without another model request', async () => {
        const controller = new AbortController();
        degradeOmniMediaMock.mockImplementation(async () => {
          controller.abort();
          controller.signal.throwIfAborted();
        });
        streamMock().mockRejectedValueOnce(
          new Error('context_length_exceeded'),
        );
        const stream = await chat.sendMessageStream(
          'test-model',
          { message: 'latest', config: { abortSignal: controller.signal } },
          'omni-cancel',
        );
        await expect(drain(stream)).rejects.toMatchObject({
          name: 'AbortError',
        });
        expect(
          mockContentGenerator.generateContentStream,
        ).toHaveBeenCalledOnce();
      });
    });

    it('does not attempt reactive compression more than once per send', async () => {
      const secondOverflow = new Error(
        'prompt is too long: 140000 tokens > 128000 maximum',
      );
      const compressSpy = reactiveCompaction(135_000);
      mockRequests(tooLong(), secondOverflow);

      const stream = await send('latest', 'prompt-id-reactive-once');
      await expect(drain(stream)).rejects.toThrow(secondOverflow);

      expect(compressSpy).toHaveBeenCalledTimes(2);
      expectStreamCalls(2);
    });

    it('does not emit a duplicate RETRY after reactive compression follows another retry', async () => {
      vi.useFakeTimers();
      reactiveCompaction(135_000, [
        userText('summary'),
        modelText('ack'),
        userText('latest'),
      ]);
      mockRequests(
        streamOf(textChunk('')),
        tooLong(),
        textStream('answer after compact'),
      );

      const stream = await send(
        'latest',
        'prompt-id-reactive-after-invalid-stream',
      );
      const eventTypes = (await collectStreamWithFakeTimers(stream)).map(
        (event) => event.type,
      );
      const compressedIndex = eventTypes.indexOf(StreamEventType.COMPRESSED);

      expect(compressedIndex).toBeGreaterThanOrEqual(0);
      expect(eventTypes.slice(compressedIndex)).toEqual([
        StreamEventType.COMPRESSED,
        StreamEventType.RETRY,
        StreamEventType.CHUNK,
      ]);
      expectStreamCalls(3);
    });

    it('surfaces the original context overflow when reactive compression is a NOOP', async () => {
      const overflow = tooLong();
      const compressSpy = mockCompressOnce(noop(), noop(135_000));
      streamMock().mockRejectedValue(overflow);

      const stream = await send('latest', 'prompt-id-reactive-noop');
      await expect(drain(stream)).rejects.toThrow(overflow);

      expect(compressSpy).toHaveBeenCalledTimes(2);
      expectStreamCalls(1);
    });

    it('marks failed reactive compression attempts for later auto-compaction', async () => {
      const overflow = tooLong();
      const compressSpy = mockCompressOnce(
        noop(),
        failed(CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY, 135_000),
        noop(),
      );
      mockRequests(overflow, textStream('next request ok'));

      const stream = await send('latest', 'prompt-id-reactive-failed-latch');
      await expect(drain(stream)).rejects.toThrow(overflow);
      await sendDrain('next', 'prompt-id-after-reactive-failed-latch');

      expect(compressSpy).toHaveBeenCalledTimes(3);
      // Reactive compression is force=true (tryCompress skips its increment);
      // the overflow handler bumps the counter by 1, so only repeated reactive
      // failures latch the breaker, not one transient error (R1.2).
      //
      // 日本語
      // 上限超過後の圧縮は force=true なので、tryCompress はカウンターを増やしません。
      // 上限超過の処理で 1 だけ増やし、一時エラー一回では止めず、
      // 何度も圧縮に失敗した場合に停止状態にします（R1.2）。
      expect(compressSpy.mock.calls[2][1].consecutiveFailures).toBe(1);
    });

    it('releases the send-lock when reactive compression throws', async () => {
      const overflow = tooLong();
      const compressSpy = vi
        .spyOn(ChatCompressionService.prototype, 'compress')
        .mockResolvedValueOnce(noop())
        .mockRejectedValueOnce(new Error('compression failed'))
        .mockResolvedValueOnce(noop());
      mockRequests(overflow, textStream('next request ok'));

      const stream = await send('latest', 'prompt-id-reactive-throws');
      await expect(drain(stream)).rejects.toThrow(overflow);
      const events = await sendCollect(
        'next',
        'prompt-id-after-reactive-throws',
      );

      expect(compressSpy).toHaveBeenCalledTimes(3);
      expect(hasChunkText(events, 'next request ok')).toBe(true);
    });
  });

  // Task 9 (P3): hard-tier rescue pulls overflow recovery BEFORE the API call.
  // Past `computeThresholds(window).hard`, sendMessageStream lets a latched
  // breaker recover and calls tryCompress with force=true, so
  // MAX_CONSECUTIVE_FAILURES never gates the attempt that saves the request.
  //
  // 日本語
  // タスク 9（P3）では、上限超過時の救済圧縮を API 呼び出しより前に行います。
  // computeThresholds(window).hard を超えた場合、sendMessageStream は停止状態でも
  // 復旧を試せるよう、tryCompress を force=true で呼び出します。
  // これにより、リクエストを救済する試行を MAX_CONSECUTIVE_FAILURES で止めません。
  describe('sendMessageStream hard-tier rescue', () => {
    /**
     * 200K raw window; thresholds use the FULL window (the output clamp
     * replaced the reservation): effective = 200K − 20K SUMMARY_RESERVE,
     * hard = max(180K − 3K, auto + 3K) = 177K; 176K + a message tips over.
     *
     * 日本語
     * コンテキスト枠の全体は 200K です。出力枠を事前に確保する方式から送信時に上限を調整する方式に変えたため、閾値の計算では枠全体を使います。実効枠は 200K − 20K（SUMMARY_RESERVE）で、hard = max(180K − 3K, auto + 3K) = 177K です。176K にメッセージを加えるとこれを超えます。
     */
    beforeEach(() => {
      mockGeneratorConfig({ contextWindowSize: 200_000 });
    });

    type CompressSpy = ReturnType<typeof mockCompress>;
    /** 720K chars: far over the hard threshold. （720K 文字は、上限到達時の閾値を大幅に超えます。） */
    const oversizedHistory = (): Content[] => [
      userText('x'.repeat(720_000)),
      modelText('ack'),
    ];
    const failedRescue = () =>
      failed(CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY, 178_000);

    function recordingChat() {
      const recordChatCompression = vi.fn();
      const target = newChat({
        recorder: { recordAssistantTurn: vi.fn(), recordChatCompression },
      });
      return { target, recordChatCompression };
    }

    /** The rescue rejected before any request and rolled the counts back. （救済処理はリクエスト送信前に失敗し、カウントを元に戻しました。） */
    function expectRolledBack(
      target: LlmChat,
      recordChatCompression: ReturnType<typeof vi.fn>,
      tokens: number,
      originalHistory: Content[],
    ) {
      expect(mockContentGenerator.generateContentStream).not.toHaveBeenCalled();
      expect(recordChatCompression).not.toHaveBeenCalled();
      expect(target.getLastPromptTokenCount()).toBe(tokens);
      expect(target.isLastPromptTokenCountEstimated()).toBe(false);
      expect(target.getHistory()[0].parts?.[0].text).toBe(
        originalHistory[0].parts?.[0].text,
      );
    }

    /** From 176,999 tokens, `count` sends each reject with `error`. （初期値を 176,999 トークンとし、count 回の送信を全て error で失敗させます。） */
    async function expectRescueRejections(
      count: number,
      messagePrefix: string,
      promptPrefix: string,
      error: RegExp | Error,
    ) {
      chat.setLastPromptTokenCount(176_999);
      for (let i = 0; i < count; i++) {
        await expect(
          send(`${messagePrefix}-${i}`, `${promptPrefix}-${i}`),
        ).rejects.toThrow(error);
      }
    }

    /** The bound held: MAX forced attempts, then one request and a logged skip. （上限が守られ、強制試行を MAX 回行った後、リクエストを一回送って圧縮のスキップをログに記録しました。） */
    function expectRescueSkipped(compressSpy: CompressSpy, promptId: string) {
      expect(compressSpy).toHaveBeenCalledTimes(MAX_CONSECUTIVE_FAILURES);
      expect(compressSpy.mock.calls.map(([, opts]) => opts.force)).toEqual(
        Array(MAX_CONSECUTIVE_FAILURES).fill(true),
      );
      expectStreamCalls(1);
      expect(mockDebugLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('hard-tier rescue skipped'),
      );
      expect(mockDebugLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining(`prompt_id=${promptId}`),
      );
    }

    /** The second compress call's force flag and 177K-threshold estimate. （compress の二回目の呼び出しに渡した force フラグと、177K の閾値の判定に使う推定値です。） */
    function expectFollowUp(compressSpy: CompressSpy, forced: boolean) {
      const opts = compressSpy.mock.calls[1][1];
      expect(opts.force).toBe(forced);
      if (forced) {
        expect(opts.precomputedEffectiveTokens).toBeGreaterThanOrEqual(177_000);
      } else {
        expect(opts.precomputedEffectiveTokens).toBeLessThan(177_000);
      }
    }

    /** Send 'hi' as `model` on a fresh chat seeded at `seed` tokens. （seed トークンを設定した新規チャットで、model を使って hi を送信します。） */
    async function sendHiOnFreshChat(
      promptId: string,
      seed?: number,
      model = 'test-model',
    ) {
      const chatInstance = newChat();
      if (seed !== undefined) chatInstance.setLastPromptTokenCount(seed);
      await drain(
        await chatInstance.sendMessageStream(
          model,
          { message: 'hi' },
          promptId,
        ),
      );
    }

    const sentMaxOutputTokens = () =>
      (requestAt(0).config as { maxOutputTokens?: number }).maxOutputTokens;

    it('forces compaction with force=true when estimated tokens cross hard threshold', async () => {
      const { target, recordChatCompression } = recordingChat();
      const compressSpy = mockCompressOnce(
        compressResult(
          CompressionStatus.COMPRESSED,
          summaryAck(),
          176_000,
          40_000,
          true,
        ),
      );
      mockStream(textStream('after rescue'));

      // Seed JUST under the 177K hard threshold; the pending message's few
      // estimate-tokens push it over, so the rescue must trigger.
      //
      // 日本語
      // 初期値を上限到達時の閾値 177K の直前に置きます。まだ送っていないメッセージの
      // 推定トークン数が数トークン加わるだけで閾値を超え、救済処理が必要になります。
      target.setLastPromptTokenCount(176_999);
      const userMessage = 'this is the next user message';
      await sendDrain(userMessage, 'prompt-id-hard-rescue-forces', target);

      expect(compressSpy).toHaveBeenCalledTimes(1);
      const passedOpts = compressSpy.mock.calls[0][1];
      expect(passedOpts.force).toBe(true);
      // trigger='auto' is the orphan-strip safety wire (C1): without it
      // force=true defaults compactTrigger to 'manual', stripping the trailing
      // model+functionCall mid tool-loop.
      //
      // 日本語
      // trigger='auto' は、対応する結果のないツール呼び出しが誤って除かれるのを防ぎます（C1）。
      // 指定しなければ force=true により compactTrigger が既定の 'manual' となり、
      // ツール処理の途中で末尾にある model と functionCall を取り除いてしまいます。
      expect(passedOpts.trigger).toBe('auto');
      expect(passedOpts.pendingUserMessage).toBeDefined();
      expect(passedOpts.pendingUserMessage?.role).toBe('user');
      expect(
        passedOpts.pendingUserMessage?.parts?.some(
          (part) => part.text === userMessage,
        ),
      ).toBe(true);
      expect(recordChatCompression).toHaveBeenCalledTimes(1);
      const recordPayload = recordChatCompression.mock.calls[0][0];
      expect(recordPayload.info).toEqual(
        expect.objectContaining({
          compressionStatus: CompressionStatus.COMPRESSED,
          newTokenCount: 40_000,
        }),
      );
      expect(recordPayload.info.newTokenCountIsEstimated).toBe(true);
      // The snapshot carries the pending turn the compression belongs to:
      // resume replaces history wholesale at the compression record, so a
      // snapshot without it would resurrect the answer with no question.
      //
      // 日本語
      // 圧縮に対応する送信待ちのターンを、スナップショットに含めます。
      // 再開時は圧縮の記録で履歴全体を置き換えるため、
      // スナップショットにこのターンがなければ、質問を欠いたまま回答が復元されます。
      expect(recordPayload.summaryPrefixLength).toBe(summaryAck().length);
      expect(recordPayload.compressedHistory).toEqual([
        ...summaryAck(),
        { role: 'user', parts: [{ text: userMessage }] },
      ]);
    });

    it('records only the synthetic prefix after hard rescue preserves an operation', async () => {
      const { target, recordChatCompression } = recordingChat();
      const retained = modelText('latest original response');
      const compressed = compressResult(
        CompressionStatus.COMPRESSED,
        [
          userText('summary'),
          modelText('Understood.'),
          userText('Recent operation follows.'),
          retained,
        ],
        176_000,
        40_000,
        true,
      );
      compressed.info.summaryPrefixLength = 3;
      mockCompressOnce(compressed);
      mockStream(textStream('after rescue'));
      target.setLastPromptTokenCount(176_999);

      await sendDrain(
        'continue with the next change',
        'retained-hard-rescue',
        target,
      );

      expect(recordChatCompression).toHaveBeenCalledTimes(1);
      expect(recordChatCompression.mock.calls[0][0]).toMatchObject({
        summaryPrefixLength: 3,
        compressedHistory: [
          userText('summary'),
          modelText('Understood.'),
          userText('Recent operation follows.'),
          retained,
          userText('continue with the next change'),
        ],
      });
    });

    it('rejects before request serialization when oversized resumed history cannot be compressed', async () => {
      chat.setHistory(oversizedHistory());
      expect(chat.getLastPromptTokenCount()).toBe(0);

      const compressSpy = mockCompressOnce(
        failed(CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY, 180_000),
      );
      streamMock().mockRejectedValue(new Error('Invalid string length'));

      await expect(
        send('continue', 'prompt-id-oversized-resume-guard'),
      ).rejects.toThrow(
        /compression status: COMPRESSION_FAILED_EMPTY_SUMMARY/i,
      );

      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(compressSpy.mock.calls[0][1].force).toBe(true);
      expect(mockContentGenerator.generateContentStream).not.toHaveBeenCalled();
      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(chat.getHistory()).toHaveLength(2);
    });

    it('rejects before request serialization and restores history when hard-rescue compression is still oversized', async () => {
      const originalHistory: Content[] = [
        userText('x'.repeat(720_000)),
        content('model', fnCall('update_goal', undefined, 'ended')),
        content('user', fnResponse('update_goal', {}, 'ended')),
      ];
      const { target, recordChatCompression } = recordingChat();
      target.setHistory(originalHistory, ['ended']);
      target.setLastPromptTokenCount(176_999);

      mockCompressOnce(
        compressed(180_000, 177_000, [
          userText('still large summary'),
          modelText('ack'),
        ]),
      );
      streamMock().mockRejectedValue(new Error('Invalid string length'));

      await expect(
        send('continue', 'prompt-id-oversized-after-compression', target),
      ).rejects.toThrow(/compression status: COMPRESSED/i);

      expectRolledBack(target, recordChatCompression, 176_999, originalHistory);
      expect(target.getCompletedToolCallIds()).toEqual(['ended']);
      expect(target.getHistoryForRecovery()).toEqual([]);
    });

    it('rejects when compressed history is below hard but the pending user message pushes it over', async () => {
      const originalHistory = oversizedHistory();
      const { target, recordChatCompression } = recordingChat();
      target.setHistory(originalHistory);
      target.setLastPromptTokenCount(175_500);

      mockCompressOnce(compressed(180_000, 176_000));
      mockStream(textStream('should not send'));

      await expect(
        send(
          'x'.repeat(8_000),
          'prompt-id-oversized-after-compression-and-user',
          target,
        ),
      ).rejects.toThrow(/Estimated prompt tokens: 178000; hard limit: 177000/i);

      expectRolledBack(target, recordChatCompression, 175_500, originalHistory);
    });

    it('does not treat the image token estimate as output tokens after hard-rescue compression', async () => {
      const { target, recordChatCompression } = recordingChat();
      target.setHistory(oversizedHistory());
      target.setLastPromptTokenCount(176_500);

      const compressSpy = mockCompressOnce(compressed(180_000, 176_000));
      mockStream(textStream('sent after compression'));

      await sendDrain(
        'x'.repeat(3_000),
        'prompt-id-hard-rescue-image-estimate-slot',
        target,
      );

      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(compressSpy.mock.calls[0][1].force).toBe(true);
      expectStreamCalls(1);
      expect(recordChatCompression).toHaveBeenCalledTimes(1);
      expect(target.getLastPromptTokenCount()).toBe(176_000);
    });

    // From a 50K seed, a first send primes the counters with `usage`, then a
    // small follow-up sends. `noopTokens` undefined: the follow-up's compress
    // is a hard-tier COMPRESSED rescue; otherwise every compress NOOPs there.
    //
    // 日本語
    // 初期値を 50K とし、一回目の送信の usage でカウンターを設定します。
    // 次に短いメッセージを送信します。noopTokens が undefined なら、
    // 二回目の送信は上限到達時の救済で COMPRESSED になり、それ以外では全ての compress が NOOP になります。
    it.each<
      [
        string,
        UsageMetadata,
        [string, string],
        string,
        number | undefined,
        boolean,
      ]
    >([
      [
        'includes previous response output tokens in the hard-tier estimate',
        {
          promptTokenCount: 176_000,
          candidatesTokenCount: 1_500,
          totalTokenCount: 177_500,
        },
        ['prime the token counters', 'prompt-prime-candidates'],
        'prompt-hard-rescue-candidates',
        undefined,
        true,
      ],
      [
        'does not double-count output tokens when prompt count falls back to total token count',
        { candidatesTokenCount: 1_500, totalTokenCount: 176_000 },
        ['prime fallback token counters', 'prompt-prime-total-token-fallback'],
        'prompt-total-token-fallback-follow-up',
        176_000,
        false,
      ],
      [
        'includes previous response thought tokens in the hard-tier estimate',
        {
          promptTokenCount: 176_000,
          candidatesTokenCount: 500,
          thoughtsTokenCount: 1_000,
          totalTokenCount: 177_500,
        },
        ['prime thought token counters', 'prompt-prime-thought-tokens'],
        'prompt-hard-rescue-thought-tokens',
        undefined,
        false,
      ],
      [
        'includes disjoint candidate and thought tokens when total token count is unavailable',
        {
          promptTokenCount: 176_000,
          candidatesTokenCount: 1_200,
          thoughtsTokenCount: 300,
        },
        [
          'prime disjoint output token counters',
          'prompt-prime-disjoint-output-tokens',
        ],
        'prompt-hard-rescue-disjoint-output-tokens',
        undefined,
        false,
      ],
      [
        'does not double-count OpenAI-compatible reasoning tokens already included in candidates',
        {
          promptTokenCount: 175_400,
          candidatesTokenCount: 1_000,
          thoughtsTokenCount: 500,
          totalTokenCount: 176_400,
        },
        [
          'prime OpenAI-compatible reasoning token counters',
          'prompt-prime-openai-reasoning-tokens',
        ],
        'prompt-openai-reasoning-follow-up',
        176_400,
        false,
      ],
    ])(
      '%s',
      async (
        _title,
        usage,
        [primeText, primeId],
        followUpId,
        noopTokens,
        pinsPrimeForce,
      ) => {
        const compressSpy = vi.spyOn(
          ChatCompressionService.prototype,
          'compress',
        );
        const rescue = noopTokens === undefined;
        if (rescue) {
          compressSpy
            .mockResolvedValueOnce(noop(50_000))
            .mockResolvedValueOnce(compressed(176_000, 40_000));
        } else {
          compressSpy.mockResolvedValue(noop(noopTokens));
        }
        mockStreamsOnce(
          textStream('first', usage),
          textStream(rescue ? 'after rescue' : 'second'),
        );

        chat.setLastPromptTokenCount(50_000);
        await sendDrain(primeText, primeId);
        await sendDrain('small follow-up', followUpId);

        expect(compressSpy).toHaveBeenCalledTimes(2);
        if (pinsPrimeForce) {
          expect(compressSpy.mock.calls[0][1].force).toBe(false);
        }
        expectFollowUp(compressSpy, rescue);
      },
    );

    it('resets previous response output tokens when seeding last prompt tokens externally', async () => {
      const compressSpy = mockCompress(noop(176_000));
      mockStreamsOnce(
        textStream('first', {
          promptTokenCount: 10_000,
          candidatesTokenCount: 5_000,
          totalTokenCount: 15_000,
        }),
        textStream('second'),
      );

      await sendDrain('collect candidates', 'prompt-collect-candidates');
      chat.setLastPromptTokenCount(176_000);
      await sendDrain('seeded follow-up', 'prompt-seeded-after-candidates');

      expect(compressSpy).toHaveBeenCalledTimes(2);
      expectFollowUp(compressSpy, false);
    });

    it('resets previous response output tokens after successful compression', async () => {
      const compressSpy = mockCompressOnce(
        noop(50_000),
        compressed(176_000, 40_000),
        noop(40_000),
      );
      mockStreamsOnce(
        textStream('first', {
          promptTokenCount: 176_000,
          candidatesTokenCount: 100_000,
          totalTokenCount: 276_000,
        }),
        textStream('after compression'),
        textStream('after reset'),
      );

      chat.setLastPromptTokenCount(50_000);
      await sendDrain('prime output tokens', 'prompt-prime-compression-reset');
      await sendDrain('trigger compression', 'prompt-compression-reset-rescue');
      await sendDrain(
        'after compression reset',
        'prompt-after-compression-reset',
      );

      expect(compressSpy).toHaveBeenCalledTimes(3);
      expect(compressSpy.mock.calls[1][1].force).toBe(true);
      expect(
        compressSpy.mock.calls[2][1].precomputedEffectiveTokens,
      ).toBeLessThan(100_000);
    });

    it.each([
      { catalog: 'c'.repeat(75_000), aborts: true },
      { catalog: '', aborts: false },
    ])(
      'counts the pending catalog in the post-compression hard-rescue decision (catalog=$aborts)',
      async ({ catalog, aborts }) => {
        mockConfig.getAutoMemoryContext = () => catalog;
        mockCompress(compressed(180_000, 175_000));
        streamMock().mockImplementation(async () => textStream('after rescue'));
        chat.setLastPromptTokenCount(176_999);

        const send = sendDrain(
          'next question',
          `prompt-catalog-hard-${aborts}`,
        );

        if (aborts) {
          await expect(send).rejects.toThrow(/hard limit/i);
          expect(
            mockContentGenerator.generateContentStream,
          ).not.toHaveBeenCalled();
        } else {
          await send;
          expectStreamCalls(1);
        }
      },
    );

    it('stops pre-send hard-rescue after repeated failed hard-tier compactions', async () => {
      const compressSpy = mockCompress(failedRescue());
      streamMock().mockImplementation(async () =>
        textStream('after failed rescue'),
      );

      await expectRescueRejections(
        MAX_CONSECUTIVE_FAILURES,
        'hard-rescue',
        'prompt-hard-rescue-bound',
        /compression status: COMPRESSION_FAILED_EMPTY_SUMMARY/i,
      );
      await sendDrain(
        'send after bounded hard-rescue failures',
        'prompt-hard-rescue-after-failures',
      );

      expectRescueSkipped(compressSpy, 'prompt-hard-rescue-after-failures');
    });

    it('falls back to reactive overflow recovery after the hard-rescue bound is exhausted', async () => {
      const failedRescueResult = failedRescue();
      const compressSpy = mockCompressOnce(
        failedRescueResult,
        failedRescueResult,
        failedRescueResult,
        compressed(180_000, 40_000, [
          userText('summary after overflow'),
          modelText('ack'),
        ]),
      );
      streamMock()
        .mockRejectedValueOnce(
          new Error('prompt is too long: 180000 tokens > 128000 maximum'),
        )
        .mockResolvedValueOnce(textStream('after reactive fallback'));

      await expectRescueRejections(
        MAX_CONSECUTIVE_FAILURES,
        'failed-hard-rescue',
        'prompt-hard-rescue-before-reactive',
        /compression status: COMPRESSION_FAILED_EMPTY_SUMMARY/i,
      );
      await sendDrain(
        'send after hard-rescue bound',
        'prompt-hard-rescue-reactive-fallback',
      );

      expect(compressSpy).toHaveBeenCalledTimes(MAX_CONSECUTIVE_FAILURES + 1);
      expect(
        compressSpy.mock.calls
          .slice(0, MAX_CONSECUTIVE_FAILURES)
          .map(([, opts]) => opts.force),
      ).toEqual(Array(MAX_CONSECUTIVE_FAILURES).fill(true));
      const reactiveOpts = compressSpy.mock.calls[MAX_CONSECUTIVE_FAILURES][1];
      expect(reactiveOpts.force).toBe(true);
      expect(reactiveOpts.originalTokenCount).toBe(180_000);
      expectStreamCalls(2);
    });

    it('does not count thrown hard-rescue attempts toward the retry bound', async () => {
      const compressionError = new Error('compression side-query failed');
      const compressSpy = vi
        .spyOn(ChatCompressionService.prototype, 'compress')
        .mockRejectedValue(compressionError);

      await expectRescueRejections(
        MAX_CONSECUTIVE_FAILURES + 1,
        'throwing-hard-rescue',
        'prompt-hard-rescue-throw',
        compressionError,
      );

      expect(compressSpy).toHaveBeenCalledTimes(MAX_CONSECUTIVE_FAILURES + 1);
      expect(mockContentGenerator.generateContentStream).not.toHaveBeenCalled();
    });

    it('stops hard-rescue after repeated NOOP results are still oversized', async () => {
      const compressSpy = mockCompress(noop(178_000));

      await expectRescueRejections(
        MAX_CONSECUTIVE_FAILURES,
        'noop-hard-rescue',
        'prompt-hard-rescue-noop',
        /compression status: NOOP/i,
      );
      mockStream(textStream('after bounded noop hard-rescue'));
      await sendDrain(
        'send after bounded noop hard-rescue',
        'prompt-hard-rescue-after-noop-bound',
      );

      expectRescueSkipped(compressSpy, 'prompt-hard-rescue-after-noop-bound');
    });

    it('does not replace token counters when usage reports zero prompt tokens', async () => {
      mockCompress(noop(123_456));
      mockStream(
        textStream('zero prompt count', {
          promptTokenCount: 0,
          totalTokenCount: 5000,
        }),
      );

      chat.setLastPromptTokenCount(123_456);
      await sendDrain(
        'zero prompt count should not reseed',
        'prompt-zero-count-no-reseed',
      );

      expect(chat.getLastPromptTokenCount()).toBe(123_456);
    });

    it('ignores previous response output tokens when the prompt token count is zero', () => {
      const history = [
        userText('history question'),
        modelText('history answer'),
      ];
      const userMessage = userText('follow-up question');

      expect(estimatePromptTokens(history, userMessage, 0, 9999)).toBe(
        estimateContentTokens([...history, userMessage]),
      );
    });

    it('forwards latched consecutiveFailures into hard-rescue (no pre-call reset); success recovers via the post-call branch', async () => {
      // force=true already bypasses the breaker (compress's `!force` check),
      // so a latched one needs no pre-call reset. A pre-reset would DEFEAT it
      // on persistent failures: hard-rescue failures don't increment (force
      // skips tryCompress's `if (!force)`), only the reactive handler does,
      // so zeroing each send would oscillate the counter 0↔1. Forward it
      // as-is; a COMPRESSED result resets it in the post-call handler.
      //
      // 日本語
      // compress の !force チェックにより、force=true で停止条件はすでに無視されます。
      // 停止状態でも呼び出し前のリセットは不要です。事前にリセットすると、繰り返し失敗する場合に
      // 停止が効かなくなります。上限到達時の救済が失敗しても force によって
      // tryCompress の if (!force) を通らないため、カウンターを増やすのは上限超過後の処理だけです。
      // 送信ごとにリセットすると 0 と 1 を行き来します。値をそのまま渡し、
      // COMPRESSED が返った後の処理でリセットします。
      const compressSpy = vi.spyOn(
        ChatCompressionService.prototype,
        'compress',
      );

      // 1: latch the breaker with MAX_CONSECUTIVE_FAILURES below-hard
      // failures (cheap-gate path, force=false).
      //
      // 日本語
      // 1 回目の手順では、上限未到達の状態で MAX_CONSECUTIVE_FAILURES 回失敗させ、
      // 自動圧縮を停止します。簡易判定の経路で、force=false です。
      compressSpy.mockResolvedValue(
        failed(
          CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
          100_000,
        ),
      );
      streamMock().mockImplementation(async () => textStream());
      chat.setLastPromptTokenCount(50_000);
      for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
        await sendDrain(`latch-${i}`, `prompt-latch-${i}`);
        expect(compressSpy.mock.calls[i][1].force).toBe(false);
      }
      // Pre-increment: the i-th call sees i; the chat's counter is now
      // MAX_CONSECUTIVE_FAILURES (latched).
      //
      // 日本語
      // 増加前の値を確認します。i 番目の呼び出しには i が渡り、現在のチャットのカウンターは
      // MAX_CONSECUTIVE_FAILURES に達して停止状態です。
      expect(compressSpy.mock.calls.at(-1)![1].consecutiveFailures).toBe(
        MAX_CONSECUTIVE_FAILURES - 1,
      );

      // 2: in the hard tier the rescue fires (force=true) and its COMPRESSED
      // result triggers the post-call reset.
      //
      // 日本語
      // 2 回目の手順では、上限到達時に救済処理（force=true）が実行されます。
      // 戻り値が COMPRESSED なので、呼び出し後にカウンターをリセットします。
      compressSpy.mockClear();
      compressSpy.mockResolvedValueOnce(compressed(178_000, 40_000));
      chat.setLastPromptTokenCount(176_999);
      await sendDrain('rescue me', 'prompt-hard-rescue-no-prereset');

      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(compressSpy.mock.calls[0][1].force).toBe(true);
      // Forwarded as-is: the LATCHED value, NOT zero.
      //
      // 日本語
      // 0 にせず、停止状態に達した値をそのまま渡します。
      expect(compressSpy.mock.calls[0][1].consecutiveFailures).toBe(
        MAX_CONSECUTIVE_FAILURES,
      );

      // 3: a below-hard follow-up (force=false) forwards 0, proving the
      // post-call reset ran on step 2's result.
      //
      // 日本語
      // 3 回目の手順では、上限未到達の次の送信（force=false）に 0 を渡します。
      // 手順 2 の結果を受けて、呼び出し後のリセットが実行されたことが分かります。
      compressSpy.mockClear();
      compressSpy.mockResolvedValueOnce(noop(40_000));
      chat.setLastPromptTokenCount(50_000);
      await sendDrain('after recovery', 'prompt-hard-rescue-after-recovery');
      expect(compressSpy.mock.calls[0][1].consecutiveFailures).toBe(0);
      expect(compressSpy.mock.calls[0][1].force).toBe(false);
    });

    it('does not force when tokens are below hard threshold (normal auto path)', async () => {
      const compressSpy = mockCompressOnce(noop());
      mockStream(textStream());

      chat.setLastPromptTokenCount(50_000); // well below the 177K hard threshold（上限到達時の閾値 177K を大幅に下回ります。）
      await sendDrain('small message', 'prompt-id-hard-rescue-below');

      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(compressSpy.mock.calls[0][1].force).toBe(false);
    });

    it('gates thresholds on the full window and clamps maxOutputTokens to the room left (issue #5950)', async () => {
      // claude-sonnet-4-6's 65,536 output limit clips to the 64K ceiling. The
      // old reservation hard-rescued a 170K prompt on 200K (hard ~111K); now
      // hard = 177K, so the cheap-gate path runs and the request is clamped:
      // maxOutputTokens = 200000 − ~170001 − 10000 (margin) ≈ 20K.
      //
      // 日本語
      // claude-sonnet-4-6 の出力上限 65,536 は、64K の上限に収めます。
      // 旧来の事前確保方式では 200K 枠で 170K のプロンプトを扱うと救済処理に入っていました（閾値は約 111K）。
      // 現在の閾値は 177K なので、簡易判定を通ってリクエストの出力枠を調整します。
      // maxOutputTokens = 200000 − 約 170001 − 10000（余裕）で、約 20K になります。
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 200_000,
      });
      const compressSpy = mockCompressOnce(noop(170_000));
      mockStream(textStream('clamped response'));

      await sendHiOnFreshChat(
        'prompt-window-clamp-taper',
        170_000,
        'claude-sonnet-4-6',
      );

      // 170K < hard (177K): cheap-gate, not rescue.
      //
      // 日本語
      // 170K は上限到達時の閾値 177K を下回るため、簡易判定を使います。
      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(compressSpy.mock.calls[0][1].force).toBe(false);
      // char/4("hi") = 1 token, ×1.5 safety factor (ceil'd) = 2: estimate
      // 170,002, room = 200,000 − 170,002 − 10,000.
      //
      // 日本語
      // hi の文字数を 4 で割ると 1 トークンと見積もり、1.5 倍の安全係数を掛けて切り上げると 2 です。
      // 推定値は 170,002 で、残りは 200,000 − 170,002 − 10,000 です。
      const maxOutputTokens = sentMaxOutputTokens();
      expect(maxOutputTokens).toBe(19_998);
      expect(170_000 + maxOutputTokens!).toBeLessThanOrEqual(200_000);
    });

    it.each([
      { name: 'changed', previous: 'a', current: 'b', seed: 150_000 },
      { name: 'unchanged', previous: 'a', current: 'a', seed: 150_000 },
      { name: 'first send', previous: 'a', current: 'b', seed: 0 },
    ])(
      'budgets $name catalog snapshots before compression and output clamping',
      async ({ previous, current, seed }) => {
        const oldSnapshot = getAutoMemorySnapshot([], previous.repeat(75_000))!;
        mockConfig.getAutoMemoryContext = () => current.repeat(75_000);
        const target = newChat({
          history: [{ role: 'user', parts: [oldSnapshot] }, modelText('ack')],
        });
        target.setLastPromptTokenCount(seed);
        const compressSpy = mockCompress(noop(seed));
        mockStream(textStream('answer'));
        await sendDrain('hi', `catalog-budget-${seed}-${current}`, target);
        const request = requestAt(0).contents as Content[];
        const pending = request.at(-1)!;
        const addedTokens = estimateContentTokens([pending]);
        expect(compressSpy.mock.calls[0][1].precomputedEffectiveTokens).toBe(
          seed > 0 ? seed + addedTokens : estimateContentTokens(request),
        );
        expect(
          request
            .flatMap((entry) => entry.parts ?? [])
            .filter(
              (part) =>
                part.partMetadata?.['qwen-code:memory-catalog-snapshot'] ===
                true,
            ),
        ).toHaveLength(previous === current ? 1 : 2);
        if (seed > 0) {
          expect(sentMaxOutputTokens()).toBe(
            Math.min(
              32_000,
              200_000 - seed - Math.ceil(addedTokens * 1.5) - 10_000,
            ),
          );
        }
      },
    );

    it.each(['same catalog', 'new workspace catalog'])(
      'budgets retained catalogs after suppressed usage and %s re-enables memory',
      async (mode) => {
        const oldCatalog = 'a'.repeat(75_000);
        let catalog = oldCatalog;
        mockConfig.getAutoMemoryContext = () => catalog;
        mockGeneratorConfig({ contextWindowSize: 128_000 });
        chat.setHistory([userText('dialog '.repeat(34_286)), modelText('ack')]);
        const compressSpy = mockCompress(noop());
        mockStream(
          textStream('seeded', {
            promptTokenCount: 80_000,
            totalTokenCount: 80_020,
          }),
        );
        await sendDrain('seed catalog', 'visibility-seed');
        catalog = '';
        mockStream(
          textStream('structured answer', {
            promptTokenCount: 60_000,
            totalTokenCount: 60_050,
            cachedContentTokenCount: 100,
          }),
        );
        await sendDrain('structured prompt', 'visibility-suppressed');
        expect(JSON.stringify(requestAt(1).contents)).not.toContain(oldCatalog);
        expect(chat.getLastPromptTokenCount()).toBe(60_000);
        const retained = chat.getHistory();
        catalog = mode === 'same catalog' ? oldCatalog : 'b'.repeat(75_000);
        compressSpy.mockClear();
        mockStream(textStream('reenabled answer'));
        await sendDrain('continue after cd', 'visibility-reenabled');
        const request = requestAt(2).contents as Content[];
        const estimated = estimateContentTokens(request);
        expect(compressSpy.mock.calls[0][1].precomputedEffectiveTokens).toBe(
          estimated,
        );
        expect(
          (requestAt(2).config as { maxOutputTokens?: number }).maxOutputTokens,
        ).toBe(
          Math.max(
            4_000,
            Math.min(32_000, 128_000 - estimated - 20_000 - 10_000),
          ),
        );
        expect(JSON.stringify(request)).toContain(oldCatalog);
        expect(JSON.stringify(request)).toContain(catalog);
        expect(chat.getHistory().slice(0, retained.length)).toEqual(retained);
      },
    );

    it.each([false, true])(
      'keeps resume usage while retained catalogs stay visible, reused=%s',
      (reused) => {
        let catalog = 'restored catalog';
        mockConfig.getAutoMemoryContext = () => catalog;
        const target = newChat({
          history: [
            content('user', getAutoMemorySnapshot([], catalog)!),
            modelText('answer'),
          ],
        });
        if (reused) {
          target.setLastPromptTokenCount(6000);
          expect(target.getLastPromptTokenCount()).toBe(6000);
        }
        target.seedResumeTokenCounts(5000, 50);
        expect(target.getLastPromptTokenCount()).toBe(5000);
        expect(target.getLastOutputTokenCount()).toBe(50);
        catalog = '';
        expect(target.getLastPromptTokenCount()).toBe(5000);
        catalog = 'restored catalog';
        expect(target.getLastPromptTokenCount()).toBe(0);
        expect(target.getLastOutputTokenCount()).toBe(0);
      },
    );

    it('charges a changed snapshot after an authoritative count when usage is missing', async () => {
      let catalog = 'catalog A';
      mockConfig.getAutoMemoryContext = () => catalog;
      mockStream(
        textStream('seeded', { promptTokenCount: 5000, totalTokenCount: 5010 }),
      );
      await sendDrain('seed', 'catalog-authoritative-seed');
      expect(chat.getLastPromptTokenCount()).toBe(5000);
      catalog = 'catalog B';
      mockStream(textStream('no usage'));
      await sendDrain('next', 'catalog-authoritative-missing-usage');
      expect(chat.getLastPromptTokenCount()).toBe(
        5000 +
          estimateContentTokens([
            content('user', getAutoMemorySnapshot([], 'catalog B')!),
          ]),
      );
    });

    it('keeps an aborted turn’s newly retained catalog in the next gate estimate', async () => {
      let catalog = 'catalog A';
      mockConfig.getAutoMemoryContext = () => catalog;
      mockStream(
        textStream('seeded', { promptTokenCount: 5000, totalTokenCount: 5010 }),
      );
      await sendDrain('seed', 'catalog-gate-abort-seed');
      expect(chat.getLastPromptTokenCount()).toBe(5000);

      catalog = 'catalog B';
      mockStream(
        streamThenThrow([textChunk('half')], new Error('stream blew up')),
      );
      const failed = await send('commit then fail', 'catalog-gate-abort-fail');
      await expect(drain(failed)).rejects.toThrow('stream blew up');
      // The failed turn charges nothing: ownership must survive into the next
      // turn's gate estimate even though the flag is authoritative — re-adding
      // the estimation conjunct at the gate must turn this red.
      //
      // 日本語
      // 失敗したターンのトークン数は計上しません。確定値フラグが有効でも、
      // 次のターンの判定に使う推定値まで、要素の所有元の情報を引き継ぐ必要があります。
      // 判定に推定値の場合だけに限定する条件を戻すと、このテストは失敗するはずです。
      expect(chat.getLastPromptTokenCount()).toBe(5000);

      const compressSpy = mockCompress(noop());
      mockStream(textStream('silent'));
      await sendDrain('after failure', 'catalog-gate-abort-after');
      expect(compressSpy.mock.calls[0][1].precomputedEffectiveTokens).toBe(
        5000 +
          estimateContentTokens([
            content('user', getAutoMemorySnapshot([], 'catalog B')!),
          ]) +
          10 +
          estimateContentTokens([userText('after failure')]),
      );
    });

    it.each(['same catalog', 'changed catalog', 'suppressed catalog'])(
      'budgets a pending replay snapshot once with %s',
      async (mode) => {
        const previous = 'v'.repeat(75_000);
        const current =
          mode === 'same catalog'
            ? previous
            : mode === 'changed catalog'
              ? 'w'.repeat(75_000)
              : '';
        mockConfig.getAutoMemoryContext = () => current;
        mockGeneratorConfig({ contextWindowSize: 128_000 });
        const target = newChat({
          history: [userText('dialog '.repeat(34_286)), modelText('ack')],
        });
        const compressSpy = mockCompress(noop());
        mockStream(textStream('replayed answer'));
        await sendDrain(
          [{ text: 'retry' }, getAutoMemorySnapshot([], previous)!],
          'catalog-pending-replay',
          target,
        );
        const request = requestAt(0).contents as Content[];
        const estimated = estimateContentTokens(request);
        expect(compressSpy.mock.calls[0][1].precomputedEffectiveTokens).toBe(
          estimated,
        );
        expect(sentMaxOutputTokens()).toBe(
          Math.max(
            4_000,
            Math.min(32_000, 128_000 - estimated - 20_000 - 10_000),
          ),
        );
        expect(
          request
            .flatMap((entry) => entry.parts ?? [])
            .filter(
              (part) =>
                part.partMetadata?.['qwen-code:memory-catalog-snapshot'],
            ),
        ).toHaveLength(
          mode === 'same catalog' ? 1 : mode === 'changed catalog' ? 2 : 0,
        );
      },
    );

    it('charges a replay-carried unchanged snapshot once', async () => {
      mockConfig.getAutoMemoryContext = () => 'replay catalog';
      const retained = getAutoMemorySnapshot([], 'replay catalog')!;
      // A distinct part object with the same text: dedup compares text, so
      // only the replayed copy is newly owned.
      //
      // 日本語
      // 同じテキストを持つ別の要素オブジェクトです。重複判定はテキストを比較するため、
      // 再送したコピーだけに新たな所有元を記録します。
      const replayed = { ...retained };
      const target = newChat({
        history: [content('user', retained), modelText('ack')],
      });
      target.setLastPromptTokenCount(5000, true);
      mockStream(textStream('replayed again'));
      // Dedup returns undefined here (the catalog text already matches), so
      // the marking loop is the only thing that owns the replayed part.
      //
      // 日本語
      // カタログのテキストはすでに同じなので、重複判定はここで undefined を返します。
      // 再送した要素の所有元を記録するのは、このループだけです。
      await sendDrain(
        [{ text: 'retry' }, replayed],
        'catalog-replay-carried',
        target,
      );
      expect(target.getLastPromptTokenCount()).toBe(
        5000 + estimateContentTokens([content('user', replayed)]),
      );
    });

    it.each([
      { language: 'latin', retry: 'strip' },
      { language: 'cjk', retry: 'strip' },
      { language: 'latin', retry: 'retain' },
      { language: 'latin', retry: 'retain suppressed' },
      { language: 'latin', retry: 'retain through rescue' },
      { language: 'latin', retry: 'detector clone' },
      { language: 'latin', retry: 'partial tool' },
      { language: 'latin', retry: 'retain with shallow writeback' },
    ])(
      'keeps reseeded catalog count coverage across missing usage and rollback: $language / $retry',
      async ({ language, retry }) => {
        const { buildAutoMemoryIndexContext } = await import(
          '../memory/prompt.js'
        );
        const phrase =
          language === 'cjk'
            ? '部署之前核对服务依赖并记录回滚步骤。'
            : 'Check service dependencies and document rollback before deployment. ';
        const index = Array.from({ length: 160 }, (_, i) =>
          `- [Operational note ${i}](notes/note-${i}.md) — ${phrase.repeat(8)}`.slice(
            0,
            145,
          ),
        ).join('\n');
        const catalog = buildAutoMemoryIndexContext(
          '/fixture/project',
          index,
          { memoryDir: '/fixture/user', indexContent: index },
          { memoryDir: '/fixture/team', indexContent: index },
        );
        mockConfig.getAutoMemoryContext = () => catalog;
        mockGeneratorConfig({
          authType: AuthType.USE_OPENAI,
          model: 'gpt-4o',
          contextWindowSize: 128000,
        });
        vi.mocked(mockConfig.getModel).mockReturnValue('gpt-4o');
        vi.mocked(mockConfig.getModelRouteIdentity).mockReturnValue(
          'gpt-4o@catalog-coverage',
        );
        const target = newChat({
          history: Array.from({ length: 12 }, (_, i) =>
            i % 2 === 0
              ? userText(
                  `Task ${i}: ${'Review deployment prerequisites. '.repeat(20)}`,
                )
              : modelText('Reviewed.'),
          ),
        });
        const compressSpy = vi.spyOn(
          ChatCompressionService.prototype,
          'compress',
        );
        const summary =
          '<state_snapshot><overall_goal>Review deployment prerequisites</overall_goal><current_state>Prerequisites reviewed; continue with the next user instruction.</current_state></state_snapshot>';
        const coldSpy = vi
          .spyOn(sideQueryModule, 'runSideQuery')
          .mockResolvedValue({ text: summary } as never);
        vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
          generateText: vi.fn().mockResolvedValue({ text: summary }),
        } as never);
        let supplyUsage = false;
        let abortResponse = false;
        const controller = new AbortController();
        streamMock().mockImplementation(async () =>
          (async function* () {
            if (abortResponse) {
              if (retry === 'partial tool') {
                yield modelChunk([
                  {
                    functionCall: {
                      name: 'read_file',
                      id: 'catalog-tool',
                      args: { path: '/tmp/input' },
                    },
                  },
                ]);
                throw new Error('terminal partial tool failure');
              }
              controller.abort();
              controller.signal.throwIfAborted();
            }
            if (retry === 'retain with shallow writeback') {
              const previous = target.peekLastHistoryEntry()!;
              const copied = target.getHistoryShallow();
              expect(copied.at(-1)).toEqual(previous);
              for (const [index, part] of previous.parts!.entries()) {
                expect(copied.at(-1)!.parts![index]).not.toBe(part);
              }
              target.setHistory(copied, target.getCompletedToolCallIds());
            }
            yield textChunk(
              'READY',
              'STOP',
              supplyUsage
                ? {
                    promptTokenCount: 43210,
                    candidatesTokenCount: 1,
                    totalTokenCount: 43211,
                  }
                : undefined,
            );
          })(),
        );
        const run = async (message: string | Part[]) =>
          drain(
            await target.sendMessageStream(
              'gpt-4o',
              {
                message,
                ...(abortResponse
                  ? { config: { abortSignal: controller.signal } }
                  : {}),
              },
              `catalog-coverage-${message}`,
            ),
          );
        await run('Establish catalog.');
        const info = await target.tryCompress(
          'catalog-coverage-compress',
          true,
        );
        expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
        expect(info.newTokenCountIsEstimated).toBe(true);
        expect(coldSpy).toHaveBeenCalledOnce();
        const count = target.getLastPromptTokenCount();
        const snapshot = getAutoMemorySnapshot(target.getHistory(), catalog)!;
        expect(snapshot).toBeDefined();
        const snapshotTokens = estimateContentTokens([
          content('user', snapshot),
        ]);
        expect(snapshotTokens).toBeGreaterThan(10000);
        await run('Reseed catalog.');
        expect(
          getAutoMemorySnapshot(target.getHistory(), catalog),
        ).toBeUndefined();
        expect(target.getLastPromptTokenCount()).toBe(count + snapshotTokens);
        expect(
          uiTelemetryService.setLastPromptTokenCount,
        ).toHaveBeenLastCalledWith(count + snapshotTokens);
        expect(target.isLastPromptTokenCountEstimated()).toBe(true);
        const callsBefore = compressSpy.mock.calls.length;
        await run('Next request.');
        expect(
          compressSpy.mock.calls[callsBefore][1].precomputedEffectiveTokens,
        ).toBe(
          count +
            snapshotTokens +
            estimateContentTokens([userText('Next request.')]),
        );
        expect(target.getLastPromptTokenCount()).toBe(count + snapshotTokens);
        supplyUsage = true;
        await run('Refresh usage.');
        expect(target.getLastPromptTokenCount()).toBe(43210);
        expect(target.isLastPromptTokenCountEstimated()).toBe(false);
        expect(target.stripOrphanedUserEntriesFromHistory()).toEqual([]);
        expect(
          getAutoMemorySnapshot(target.getHistory(), catalog),
        ).toBeUndefined();
        const recompressed = await target.tryCompress(
          'catalog-before-abort',
          true,
        );
        expect(recompressed.compressionStatus).toBe(
          CompressionStatus.COMPRESSED,
        );
        const abortCount = target.getLastPromptTokenCount();
        abortResponse = true;
        await expect(run('Abort this pending turn.')).rejects.toThrow();
        const interruption = detectTurnInterruption(target.getHistory());
        expect(interruption.kind).toBe(
          retry === 'partial tool' ? 'interrupted_turn' : 'interrupted_prompt',
        );
        if (
          retry !== 'partial tool' &&
          interruption.kind !== 'interrupted_prompt'
        )
          throw new Error('missing retry parts');
        if (!retry.startsWith('retain') && retry !== 'partial tool') {
          const stripped = target.stripOrphanedUserEntriesFromHistory();
          expect(stripped.flatMap((entry) => entry.parts ?? [])).toContainEqual(
            snapshot,
          );
          expect(
            getAutoMemorySnapshot(target.getHistory(), catalog),
          ).toBeDefined();
        }
        expect(target.getLastPromptTokenCount()).toBe(abortCount);
        const retryParts =
          retry === 'detector clone' &&
          interruption.kind === 'interrupted_prompt'
            ? interruption.parts
            : retry === 'partial tool'
              ? [
                  {
                    functionResponse: {
                      name: 'read_file',
                      id: 'catalog-tool',
                      response: { content: 'read' },
                    },
                  },
                ]
              : [{ text: 'Retry pending turn.' }];
        const expectedPending =
          retry === 'strip' ? [...retryParts, snapshot] : retryParts;
        abortResponse = false;
        supplyUsage = false;
        if (retry === 'retain through rescue') {
          const beforeRescue = target.getHistory();
          mockGeneratorConfig({
            authType: AuthType.USE_OPENAI,
            model: 'gpt-4o',
            contextWindowSize: 40000,
          });
          const rescueCall = compressSpy.mock.calls.length;
          await expect(run('Rescue cannot fit.')).rejects.toThrow();
          expect(
            (await compressSpy.mock.results[rescueCall].value).info
              .compressionStatus,
          ).toBe(CompressionStatus.COMPRESSED);
          expect(target.getHistory()).toEqual(beforeRescue);
          expect(target.getLastPromptTokenCount()).toBe(abortCount);
          mockGeneratorConfig({
            authType: AuthType.USE_OPENAI,
            model: 'gpt-4o',
            contextWindowSize: 128000,
          });
        }
        const snapshotVisible = retry !== 'retain suppressed';
        if (!snapshotVisible) {
          const { Config: RuntimeConfig } = await import('../config/config.js');
          Object.assign(mockConfig, {
            memoryRecallMode: 'legacy',
            autoMemoryContext: catalog,
            autoMemoryPrompt: 'Legacy policy',
            getAutoMemoryContext: RuntimeConfig.prototype.getAutoMemoryContext,
            getAutoMemoryPrompt: RuntimeConfig.prototype.getAutoMemoryPrompt,
          });
          expect(mockConfig.getAutoMemoryContext()).toBe(catalog);
          RuntimeConfig.prototype.commitMemoryRecallTransition.call(
            mockConfig,
            {
              from: 'legacy',
              to: 'structured',
              revision: 'ready-revision',
              autoMemoryPrompt: 'Structured policy',
              previousRevision: 'legacy-revision',
              previousAutoMemoryPrompt: 'Legacy policy',
            },
          );
          expect(mockConfig.getAutoMemoryContext()).toBe('');
          expect(target.getLastPromptTokenCount()).toBe(abortCount);
        }
        const retryCallIndex = compressSpy.mock.calls.length;
        const requestIndex = streamMock().mock.calls.length;
        await run(retryParts);
        if (!snapshotVisible) {
          expect(
            target.getHistory().flatMap((entry) => entry.parts ?? []),
          ).toContainEqual(snapshot);
          expect(
            (requestAt(requestIndex).contents as Content[])
              .flatMap((entry) => entry.parts ?? [])
              .some((part) => part.text === snapshot.text),
          ).toBe(false);
        }
        expect(
          compressSpy.mock.calls[retryCallIndex][1].precomputedEffectiveTokens,
        ).toBe(
          abortCount +
            estimateContentTokens([content('user', ...expectedPending)]) +
            (snapshotVisible &&
            (retry.startsWith('retain') || retry === 'partial tool')
              ? snapshotTokens
              : 0),
        );
        expect(target.getLastPromptTokenCount()).toBe(
          abortCount + (snapshotVisible ? snapshotTokens : 0),
        );
      },
    );

    it('budgets reseeding when compression removes an unchanged catalog snapshot', async () => {
      const catalog = 'a'.repeat(75_000);
      mockConfig.getAutoMemoryContext = () => catalog;
      const target = newChat({
        history: [
          { role: 'user', parts: [getAutoMemorySnapshot([], catalog)!] },
          modelText('ack'),
        ],
      });
      target.setLastPromptTokenCount(150_000);
      const compressSpy = mockCompressOnce(
        compressed(150_000, 120_000, [userText('summary'), modelText('ok')]),
      );
      mockStream(textStream('answer'));
      await sendDrain('hi', 'catalog-budget-reseed', target);
      expect(compressSpy.mock.calls[0][1].precomputedEffectiveTokens).toBe(
        150_001,
      );
      const pending = (requestAt(0).contents as Content[]).at(-1)!;
      // The catalog leads the pending turn now: injected context sits ahead of
      // the user's own text so the instruction stays last (#16259).
      //
      // 日本語
      // 送信待ちのターンはカタログから始まるようになりました。挿入するコンテキストを
      // ユーザーのテキストより前に置き、依頼が末尾に来るようにします（#16259）。
      expect(
        pending.parts?.some(
          (part) =>
            part.partMetadata?.['qwen-code:memory-catalog-snapshot'] === true,
        ),
      ).toBe(true);
      expect(pending.parts?.at(-1)?.text).toBe('hi');
      expect(sentMaxOutputTokens()).toBe(
        200_000 -
          120_000 -
          Math.ceil(estimateContentTokens([pending]) * 1.5) -
          20_000 -
          10_000,
      );
    });

    it('sends the default ceiling when the window has room (unknown model → 32K)', async () => {
      mockGeneratorConfig({ contextWindowSize: 200_000 });
      mockCompress(noop(50_000));
      mockStream(textStream('roomy response'));

      await sendHiOnFreshChat('prompt-window-clamp-ceiling', 50_000);

      // Room = 200K − ~50K − 10K = ~140K; the 32K default ceiling binds.
      //
      // 日本語
      // 残りは 200K − 約 50K − 10K で約 140K ですが、既定の上限 32K が適用されます。
      expect(sentMaxOutputTokens()).toBe(32_000);
    });

    it('uses QWEN_CODE_MAX_OUTPUT_TOKENS as the ceiling when set', async () => {
      process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'] = '12000';
      try {
        mockGeneratorConfig({ contextWindowSize: 200_000 });
        mockCompress(noop(50_000));
        mockStream(textStream('env ceiling response'));

        await sendHiOnFreshChat('prompt-window-clamp-env-ceiling', 50_000);

        expect(sentMaxOutputTokens()).toBe(12_000);
      } finally {
        delete process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'];
      }
    });

    it('pads the first-send clamp estimate for unseen system/tool overhead', async () => {
      // At lastPromptTokenCount 0 the char/4 estimate misses ~15-20K of
      // system-prompt + tool-schema overhead: unpadded, a 40K window would
      // grant ~30K against a real ~18K+ prompt (E2E dry-run: 18,359 + 26,764
      // = 45,123 > 40,000). The 20K pad drops the grant to ~10K.
      //
      // 日本語
      // lastPromptTokenCount が 0 の場合、文字数を 4 で割る推定では
      // システムプロンプトとツールスキーマの約 15K～20K を見落とします。余裕を加えなければ、
      // 40K の枠で実際のプロンプトが約 18K 以上あるのに約 30K を割り当てます。
      // E2E の試行では 18,359 + 26,764 = 45,123 が 40,000 を超えました。20K の余裕により割り当ては約 10K に下がります。
      mockGeneratorConfig({ contextWindowSize: 40_000 });
      mockCompress(noop());
      mockStream(textStream('first send'));

      await sendHiOnFreshChat('prompt-first-send-clamp-pad'); // fresh: count 0（新規の状態なので、カウントは 0 です。）

      // 40000 − (1-token estimate + 20000 pad) − 10000 margin = 9,999,
      // NOT the ~30K an unpadded estimate would produce.
      //
      // 日本語
      // 40000 −（推定 1 トークン + 余裕 20000）− 余裕 10000 = 9,999 です。
      // 余裕を足さない推定で算出される約 30K より小さくなります。
      expect(sentMaxOutputTokens()).toBe(9_999);
    });

    it('keeps the overhead pad after compression uses an estimated baseline', async () => {
      mockGeneratorConfig({ contextWindowSize: 40_000 });
      mockCompressOnce(
        compressed(1000, 79, [userText('summary'), modelText('ok')]),
        noop(79),
      );
      mockStream(textStream('first send after compression'));

      const chatInstance = newChat({
        history: [userText('history without usage'), modelText('response')],
      });
      await chatInstance.tryCompress('prompt-estimated-compression', true);
      expect(chatInstance.isLastPromptTokenCountEstimated()).toBe(true);

      await sendDrain('hi', 'prompt-estimated-clamp-pad', chatInstance);

      expect(sentMaxOutputTokens()).toBe(9_919);
    });

    /** A fresh 40K-window chat seeded with an estimated 79-token count. （40K の枠と、79 トークンという推定の初期値を持つ新しいチャットです。） */
    function estimatedSeedChat(text: string, usage: UsageMetadata) {
      mockGeneratorConfig({ contextWindowSize: 40_000 });
      mockCompress(noop(79));
      mockStream(textStream(text, usage));
      const chatInstance = newChat();
      chatInstance.seedResumeTokenCounts(79, 0, true);
      return chatInstance;
    }

    it('clears estimated provenance when provider usage is received', async () => {
      const chatInstance = estimatedSeedChat('usage received', {
        promptTokenCount: 123,
        candidatesTokenCount: 7,
        totalTokenCount: 130,
      });
      expect(chatInstance.isLastPromptTokenCountEstimated()).toBe(true);

      await sendDrain(
        'hi',
        'prompt-provider-usage-clears-estimate',
        chatInstance,
      );

      expect(chatInstance.getLastPromptTokenCount()).toBe(123);
      expect(chatInstance.isLastPromptTokenCountEstimated()).toBe(false);
    });

    it('keeps estimated provenance when provider usage has no usable count', async () => {
      const chatInstance = estimatedSeedChat('usage omitted', {
        promptTokenCount: 0,
        totalTokenCount: 0,
      });

      await sendDrain(
        'hi',
        'prompt-provider-usage-keeps-estimate',
        chatInstance,
      );

      expect(chatInstance.getLastPromptTokenCount()).toBe(79);
      expect(chatInstance.isLastPromptTokenCountEstimated()).toBe(true);
    });

    it('keeps a sane input budget on small custom windows (issue #6144)', async () => {
      // 65,536-token local model: the old flat 64K reservation left 1,536
      // input tokens and rejected a ~6K prompt. Now it sends normally with the
      // model's 32,768 limit (room 65,536 − ~6,280 − 10,000 ≈ 49K).
      //
      // 日本語
      // 65,536 トークンのローカルモデルでは、従来は一律に 64K を事前確保していたため、
      // 入力に 1,536 トークンしか使えず、約 6K のプロンプトが拒否されました。現在は
      // 残りが 65,536 − 約 6,280 − 10,000 で約 49K となり、モデルの上限 32,768 で正常に送信できます。
      mockGeneratorConfig({
        model: 'qwen3coder-64k',
        contextWindowSize: 65_536,
      });
      const compressSpy = mockCompressOnce(noop(6_276));
      mockStream(textStream('normal response'));

      await sendHiOnFreshChat(
        'prompt-small-window-clamp',
        6_276,
        'qwen3coder-64k',
      );

      // Normal auto-path cheap-gate (force=false), NOT hard-tier rescue.
      //
      // 日本語
      // 上限到達時の救済に入らず、通常の自動圧縮の簡易判定（force=false）を使います。
      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(compressSpy.mock.calls[0][1].force).toBe(false);
      expect(sentMaxOutputTokens()).toBe(32_768);
    });
  });

  /** Make every `structuredClone` call throw; returns the spy. （structuredClone が呼び出されるたびに例外を投げるようにし、スパイを返します。） */
  const forbidDeepClone = () =>
    vi.spyOn(globalThis, 'structuredClone').mockImplementation(() => {
      throw new Error('unexpected deep clone');
    });

  describe('directory context recovery', () => {
    it.each([false, true])(
      'only replays context after a structural reminder when real input is pending (%s)',
      (realInput) => {
        const input = realInput ? [userText('Unanswered real input')] : [];
        const contexts = [
          markApiHistoryDirectoryContext(userText('Directory changed.')),
          markApiHistoryDirectoryContext(userText('Directory structure.')),
        ];
        const history = [
          userText('review'),
          modelText('done'),
          userText('<system-reminder>\nNew MCP tools.\n</system-reminder>'),
          ...input,
          ...contexts,
        ];
        const serialized = JSON.stringify(history);
        chat.setHistory(history);
        expect(detectTurnInterruption(chat.getHistory())).toEqual(
          realInput
            ? {
                kind: 'interrupted_prompt',
                parts: [...input, ...contexts].flatMap(
                  (entry) => entry.parts ?? [],
                ),
              }
            : { kind: 'none' },
        );
        expect(JSON.stringify(chat.getHistory())).toBe(serialized);
      },
    );

    it.each(['before', 'after'])(
      'replays exactly the entries strip removes when real input is %s directory context',
      (position) => {
        const contexts = [
          markApiHistoryDirectoryContext(userText('Directory changed.')),
          markApiHistoryDirectoryContext(userText('Directory structure.')),
        ];
        const input = userText('Unanswered real input');
        const entries =
          position === 'before' ? [input, ...contexts] : [...contexts, input];
        const kept = [
          userText('review'),
          modelText('done'),
          userText('<system-reminder>\nNew MCP tools.\n</system-reminder>'),
        ];
        chat.setHistory([...kept, ...entries]);
        const interruption = detectTurnInterruption(chat.getHistory());
        expect(interruption.kind).toBe('interrupted_prompt');
        const stripped = chat.stripOrphanedUserEntriesFromHistory();
        expect(stripped).toEqual(entries);
        if (interruption.kind === 'interrupted_prompt') {
          expect(interruption.parts).toEqual(
            stripped.flatMap((entry) => entry.parts ?? []),
          );
        }
        expect(chat.getHistory()).toEqual(kept);
      },
    );

    it('recovers tool results repaired into a directory entry without duplicating them', () => {
      chat.setHistory([
        userText('review'),
        content('model', fnCall('read_file', {}, 'pending')),
        markApiHistoryDirectoryContext(userText('Directory changed.')),
        markApiHistoryDirectoryContext(userText('Directory structure.')),
      ]);
      expect(chat.repairOrphanedToolUseTurns().injected).toHaveLength(1);
      const interruption = detectTurnInterruption(chat.getHistory());
      expect(interruption.kind).toBe('interrupted_prompt');
      if (interruption.kind === 'interrupted_prompt') {
        expect(
          interruption.parts.filter((part) => part.functionResponse),
        ).toEqual([
          expect.objectContaining({
            functionResponse: expect.objectContaining({ id: 'pending' }),
          }),
        ]);
      }
      expect(chat.repairOrphanedToolUseTurns().injected).toEqual([]);
    });

    it.each([false, true])(
      'only keeps a merged context marker when all entries are internal (%s)',
      (realInput) => {
        const following = userText('Following text');
        if (!realInput) markApiHistoryDirectoryContext(following);
        chat.setHistory([
          userText('review'),
          modelText('done'),
          markApiHistoryDirectoryContext(userText('Directory context')),
          following,
        ]);
        expect(detectTurnInterruption(chat.getHistory(true)).kind).toBe(
          realInput ? 'interrupted_prompt' : 'none',
        );
      },
    );

    it.each(['clean', 'prompt-before', 'prompt-after', 'tool'] as const)(
      'preserves the %s verdict through recovery copies without changing history',
      (scenario) => {
        const directories = Array.from({ length: 60 }, (_, index) =>
          markApiHistoryDirectoryContext(
            userText(`Directory context ${index}`),
          ),
        );
        const input = userText('Unanswered real input');
        const history = [userText('review'), modelText('done')];
        if (scenario === 'prompt-before') history.push(input);
        if (scenario === 'tool') {
          history.push(content('model', fnCall('read_file', {}, 'pending')));
        }
        history.push(...directories);
        if (scenario === 'prompt-after') history.push(input);
        const serialized = JSON.stringify(history);
        chat.setHistory(history);

        for (const [index, copy] of [
          chat.getHistory(),
          chat.getHistoryShallow(),
          chat.getHistoryForRecovery(50),
        ].entries()) {
          const boundedPrompt = index === 2 && scenario === 'prompt-after';
          expect(JSON.stringify(copy)).toBe(
            boundedPrompt ? JSON.stringify(history.slice(-50)) : serialized,
          );
          const result = detectTurnInterruption(copy);
          if (scenario === 'clean') {
            expect(result.kind).toBe('none');
          } else if (scenario === 'tool') {
            expect(result).toEqual({
              kind: 'interrupted_turn',
              danglingCalls: [{ callId: 'pending', name: 'read_file' }],
            });
          } else {
            expect(result).toEqual({
              kind: 'interrupted_prompt',
              parts: history
                .slice(boundedPrompt ? -50 : 2)
                .flatMap((entry) => entry.parts ?? []),
            });
          }
        }
      },
    );

    it('keeps real input recoverable even if it reuses a marked entry', () => {
      const input = markApiHistoryDirectoryContext(
        userText('Directory context'),
      );
      markApiHistoryPrompt(input, 'real-prompt');
      chat.setHistory([userText('review'), modelText('done'), input]);
      expect(detectTurnInterruption(chat.getHistory())).toEqual({
        kind: 'interrupted_prompt',
        parts: input.parts,
      });
    });
  });

  describe('completed tool boundary', () => {
    const result = content('user', fnResponse('update_goal', {}, 'ended'));
    const fresh = () => structuredClone(result);

    it.each([
      [0, 0, undefined],
      [1, 1, 69],
      [49, 49, 21],
      [50, 50, 20],
      [100, 70, 0],
    ] as const)(
      'windows meaningful history with count %s without crossing the completed boundary',
      (count, length, first) => {
        const history = [
          userText('Completed goal.'),
          content('model', fnCall('update_goal', {}, 'ended')),
          fresh(),
          ...Array.from({ length: 70 }, (_, i) =>
            i % 2 ? modelText(`Entry ${i}`) : userText(`Entry ${i}`),
          ),
        ];
        chat.setHistory(history, ['ended']);
        const window = chat.getHistoryForRecovery(count);
        expect(window).toHaveLength(length);
        expect(window[0]?.parts).toEqual(
          first === undefined ? undefined : [{ text: `Entry ${first}` }],
        );
        expect(window.at(-1)?.parts).toEqual(
          length ? [{ text: 'Entry 69' }] : undefined,
        );
        expect(chat.getHistory()).toEqual(history);
      },
    );

    it.each(['summary', 'fast'] as const)(
      'preserves and records completed boundaries through %s compression',
      async (mode) => {
        const ended = fnCall('update_goal', undefined, 'ended');
        const call = content('model', ended);
        const thinking = { text: 'reasoning '.repeat(100), thought: true };
        const recordChatCompression = vi.fn();
        const recordingChat = newChat({ recorder: { recordChatCompression } });
        recordingChat.setHistory(
          [userText('work'), content('model', thinking, ended), fresh()],
          ['ended'],
        );
        if (mode === 'summary') {
          mockCompressOnce(compressed(1000, 100, [call, fresh()]));
        }

        const info =
          mode === 'summary'
            ? await recordingChat.tryCompress('completed-boundary', true)
            : recordingChat.compressFast().info;

        expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
        expect(recordingChat.getCompletedToolCallIds()).toEqual(['ended']);
        expect(recordingChat.getHistoryForRecovery()).toEqual([]);
        expect(recordChatCompression).toHaveBeenCalledWith(
          expect.objectContaining({
            completedToolCallIds: ['ended'],
            compressedHistory: recordingChat.getHistory(),
          }),
        );
      },
    );

    it('restores the earlier completed boundary when rewind removes a later one', () => {
      const later = content('user', fnResponse('update_goal', {}, 'later'));
      chat.setHistory(
        [fresh(), userText('next goal'), later],
        ['ended', 'later'],
      );
      expect(chat.getHistoryForRecovery()).toEqual([]);
      chat.truncateHistory(1);
      expect(chat.getCompletedToolCallIds()).toEqual(['ended']);
      expect(chat.getHistoryForRecovery()).toEqual([]);
      const input = userText('unanswered');
      chat.addHistory(input);
      expect(chat.stripOrphanedUserEntriesFromHistory()).toEqual([input]);
      expect(chat.getHistory()).toEqual([result]);
    });

    it('keeps completed results out of recovery and retry without altering model history', () => {
      chat.setHistory([fresh()]);
      chat.setCompletedToolCallIds(['ended']);
      expect(chat.getHistory()).toEqual([result]);
      expect(chat.getHistory(true)).toEqual([result]);
      expect(chat.getHistoryForRecovery()).toEqual([]);
      const input = userText('next request');
      chat.addHistory(input);
      expect(chat.getHistoryForRecovery()).toEqual([input]);
      expect(chat.stripOrphanedUserEntriesFromHistory()).toEqual([input]);
      expect(chat.getHistory()).toEqual([result]);
    });

    it('preserves the boundary through deliberate history transforms and invalidates removed IDs', () => {
      chat.setHistory([fresh()], ['ended']);
      chat.setHistory(
        [userText('startup'), ...chat.getHistory()],
        chat.getCompletedToolCallIds(),
      );
      chat.stripThoughtsFromHistory();
      expect(chat.getHistoryForRecovery()).toEqual([]);
      chat.truncateHistory(1);
      expect(chat.getCompletedToolCallIds()).toEqual([]);
      chat.addHistory(fresh());
      expect(chat.getHistoryForRecovery()).toHaveLength(2);
      chat.setCompletedToolCallIds(['ended']);
      chat.setHistory([fresh()]);
      expect(chat.getCompletedToolCallIds()).toEqual([]);
    });

    it('rejects ambiguous imported IDs and clears the boundary on clear', () => {
      chat.setHistory([fresh(), fresh()], ['ended']);
      expect(chat.getCompletedToolCallIds()).toEqual([]);
      chat.setHistory([fresh()], ['ended']);
      chat.clearHistory();
      chat.addHistory(fresh());
      expect(chat.getCompletedToolCallIds()).toEqual([]);
      expect(chat.getHistoryForRecovery()).toEqual([result]);
    });
  });

  describe('addHistory', () => {
    it('should add a new content item to the history', () => {
      const newContent = userText('A new message');
      chat.addHistory(newContent);
      const history = chat.getHistory();
      expect(history.length).toBe(1);
      expect(history[0]).toEqual(newContent);
    });

    it('should add multiple items correctly', () => {
      const content1 = userText('Message 1');
      const content2 = modelText('Message 2');
      chat.addHistory(content1);
      chat.addHistory(content2);
      const history = chat.getHistory();
      expect(history.length).toBe(2);
      expect(history[0]).toEqual(content1);
      expect(history[1]).toEqual(content2);
    });
  });

  describe('getHistoryReplacementRevision', () => {
    it.each(['same array', 'new array retaining the same entries'] as const)(
      'invalidates a captured revision when %s keeps the same raw tail and length',
      (kind) => {
        const history: Content[] = [userText('saved'), modelText('pending')];
        chat.setHistory(history);
        const tail = chat.peekLastHistoryEntry();
        const length = chat.getHistoryLength();
        const revision = chat.getHistoryReplacementRevision();

        chat.setHistory(kind === 'same array' ? history : [...history]);

        expect(chat.peekLastHistoryEntry()).toBe(tail);
        expect(chat.getHistoryLength()).toBe(length);
        expect(chat.getHistoryReplacementRevision()).toBe(revision + 1);
      },
    );

    it.each([
      'setHistory',
      'clearHistory',
      'truncateHistory',
      'stripThoughtsFromHistory',
    ] as const)('advances for every %s, including a no-op repeat', (method) => {
      const history: Content[] = [userText('saved'), modelText('pending')];
      chat.setHistory(history);
      const revision = chat.getHistoryReplacementRevision();
      const mutate = () => {
        switch (method) {
          case 'setHistory':
            chat.setHistory(history);
            break;
          case 'clearHistory':
            chat.clearHistory();
            break;
          case 'truncateHistory':
            chat.truncateHistory(chat.getHistoryLength());
            break;
          case 'stripThoughtsFromHistory':
            chat.stripThoughtsFromHistory();
            break;
          default:
            throw new Error(`Unexpected history operation: ${method}`);
        }
      };

      mutate();
      expect(chat.getHistoryReplacementRevision()).toBe(revision + 1);
      mutate();
      expect(chat.getHistoryReplacementRevision()).toBe(revision + 2);
    });

    it('advances only when stripping orphaned users actually removes an entry', () => {
      const kept = modelText('kept');
      const orphan = userText('not delivered');
      chat.setHistory([userText('saved'), kept, orphan]);
      const revision = chat.getHistoryReplacementRevision();

      expect(chat.stripOrphanedUserEntriesFromHistory()).toEqual([orphan]);
      expect(chat.getHistoryReplacementRevision()).toBe(revision + 1);
      expect(chat.peekLastHistoryEntry()).toBe(kept);
      expect(chat.getHistoryLength()).toBe(2);
      expect(chat.stripOrphanedUserEntriesFromHistory()).toEqual([]);
      expect(chat.getHistoryReplacementRevision()).toBe(revision + 1);
    });

    it('keeps the replacement revision on append while the raw tail and length change', () => {
      const initial = userText('saved');
      chat.setHistory([initial]);
      const revision = chat.getHistoryReplacementRevision();
      const tail = chat.peekLastHistoryEntry();
      const length = chat.getHistoryLength();
      const appended = modelText('append');

      chat.addHistory(appended);

      expect(chat.getHistoryReplacementRevision()).toBe(revision);
      expect(chat.peekLastHistoryEntry()).toBe(appended);
      expect(chat.peekLastHistoryEntry()).not.toBe(tail);
      expect(chat.getHistoryLength()).toBe(length + 1);
      expect(chat.getHistory()).toEqual([initial, appended]);
    });
  });

  describe('getHistoryLength', () => {
    it('returns 0 for an empty history', () => {
      expect(chat.getHistoryLength()).toBe(0);
    });

    it('reflects entries added via addHistory', () => {
      chat.addHistory(userText('a'));
      chat.addHistory(modelText('b'));
      expect(chat.getHistoryLength()).toBe(2);
    });

    it('matches getHistory().length without paying the structuredClone cost', () => {
      chat.addHistory(userText('a'));
      chat.addHistory(modelText('b'));
      chat.addHistory(userText('c'));
      expect(chat.getHistoryLength()).toBe(chat.getHistory().length);
    });
  });

  describe('getHistoryFunctionResponseIds', () => {
    // Walk-only accessor for `useLlmStream.handleCompletedTools`' dedup pass,
    // skipping getHistory()'s multi-ms structuredClone on long sessions.
    // Contract: every user-turn fr id, deduped; other parts and turns ignored.
    //
    // 日本語
    // useLlmStream.handleCompletedTools の重複除去で使う、走査専用のアクセサーです。
    // 長いセッションで数ミリ秒かかる getHistory() の structuredClone を省きます。
    // ユーザーターンの全ての functionResponse ID を重複なく返し、ほかの要素やターンは無視します。
    const frTurn = (output: string, id: string) =>
      content('user', fnResponse('read_file', { output }, id));

    it('returns an empty Set for empty history', () => {
      expect(chat.getHistoryFunctionResponseIds()).toEqual(new Set());
    });

    it('collects fr ids from user turns and ignores non-fr parts', () => {
      chat.setHistory([
        userText('go'),
        content('model', fnCall('read_file', {}, 'cid_a')),
        content('user', fnResponse('read_file', { output: 'a' }, 'cid_a'), {
          text: 'follow up',
        }),
      ]);

      expect(chat.getHistoryFunctionResponseIds()).toEqual(new Set(['cid_a']));
    });

    it('skips functionCall parts in model turns (only user[fr] counts)', () => {
      // Walking every turn would pull in (and double-count) functionCall ids.
      //
      // 日本語
      // 全てのターンを走査すると、functionCall の ID まで拾い、二重に数えることになります。
      chat.setHistory([
        content('model', fnCall('read_file', {}, 'cid_model')),
        frTurn('u', 'cid_user'),
      ]);

      const ids = chat.getHistoryFunctionResponseIds();
      expect(ids).toEqual(new Set(['cid_user']));
      expect(ids.has('cid_model')).toBe(false);
    });

    it('collapses duplicate fr ids across multiple user turns to one Set entry', () => {
      // Dedup callers only ask "is this id paired anywhere", so a Set fits.
      //
      // 日本語
      // 重複除去の呼び出し元は、その ID に対応する結果がどこかにあるかだけを調べるので、Set が適しています。
      chat.setHistory([frTurn('1', 'cid_dup'), frTurn('2', 'cid_dup')]);

      const ids = chat.getHistoryFunctionResponseIds();
      expect(ids.size).toBe(1);
      expect(ids.has('cid_dup')).toBe(true);
    });

    it('handles entries with no parts and parts with no functionResponse', () => {
      // Malformed history (missing parts, empty parts) must not crash.
      //
      // 日本語
      // 履歴が壊れて要素が省略されたり空になったりしても、処理はクラッシュしてはいけません。
      chat.setHistory([
        { role: 'user', parts: undefined as unknown as Part[] },
        { role: 'user', parts: [] },
        frTurn('ok', 'cid_ok'),
      ]);

      expect(chat.getHistoryFunctionResponseIds()).toEqual(new Set(['cid_ok']));
    });

    it('does not deep-clone history (returns a fresh Set, not aliased to internal state)', () => {
      // Mutating the returned Set must not bleed into the next call.
      //
      // 日本語
      // 返された Set を変更しても、次の呼び出しには影響しません。
      chat.setHistory([frTurn('v', 'cid_immut')]);

      const first = chat.getHistoryFunctionResponseIds();
      first.add('cid_FAKE');
      first.delete('cid_immut');

      const second = chat.getHistoryFunctionResponseIds();
      expect(second.has('cid_immut')).toBe(true);
      expect(second.has('cid_FAKE')).toBe(false);
    });
  });

  describe('getHistoryToolCallFingerprints', () => {
    const readCall = (id: string, file_path: string) =>
      fnCall('read_file', { file_path }, id);

    it('returns an empty Map for empty history', () => {
      expect(chat.getHistoryToolCallFingerprints()).toEqual(new Map());
    });

    it('maps only responded functionCall ids to (name, args) fingerprints', () => {
      chat.setHistory([
        userText('go'),
        content(
          'model',
          readCall('cid_a', 'a.ts'),
          readCall('cid_unanswered', 'b.ts'),
        ),
        content('user', fnResponse('read_file', { output: 'a' }, 'cid_a')),
      ]);

      const fingerprints = chat.getHistoryToolCallFingerprints();
      expect([...fingerprints.keys()]).toEqual(['cid_a']);
      expect(fingerprints.get('cid_a')).toBe(
        getToolCallFingerprint('read_file', { file_path: 'a.ts' }),
      );
    });

    it.each(['marked', 'legacy'])(
      'excludes %s loop-stopped calls until the provider id is handled',
      (format) => {
        const stoppedResponse = (id: string): Part => ({
          ...fnResponse('read_file', { error: TOOL_LOOP_SKIPPED_MESSAGE }, id),
          ...(format === 'marked'
            ? { partMetadata: { [TOOL_LOOP_SKIPPED_METADATA]: true } }
            : {}),
        });
        const stoppedHistory = [
          content('model', readCall('handled', 'handled.ts')),
          content(
            'user',
            fnResponse(
              'read_file',
              { error: TOOL_LOOP_SKIPPED_MESSAGE },
              'handled',
            ),
          ),
          content(
            'model',
            readCall('fresh', 'fresh.ts'),
            readCall('loop-end', 'handled.ts'),
          ),
          content('user', stoppedResponse('fresh')),
          content('user', stoppedResponse('loop-end')),
        ];
        const endIds = format === 'legacy' ? ['loop-end'] : [];
        chat.setHistory(stoppedHistory, endIds);
        expect(chat.getHistoryFunctionResponseIds()).toContain('fresh');
        expect([...chat.getHistoryToolCallFingerprints().keys()]).toEqual([
          'handled',
        ]);

        const [retried] = normalizeModelToolCallIds(
          [readCall('fresh', 'retry.ts')],
          new Set(['fresh']),
          new Set(),
        );
        const id = retried.functionCall!.id!;
        const history = [
          ...stoppedHistory,
          content('model', redactStructuredOutputArgsForRecording(retried)!),
          content('user', fnResponse('read_file', { output: 'retried' }, id)),
        ];
        chat.setHistory(JSON.parse(JSON.stringify(history)), endIds);
        const fingerprints = chat.getHistoryToolCallFingerprints();
        const fingerprint = getToolCallFingerprint('read_file', {
          file_path: 'retry.ts',
        });
        expect(fingerprints.get('fresh')).toBe(fingerprint);
        expect(fingerprints.get(id)).toBe(fingerprint);
        expect(fingerprints.has('loop-end')).toBe(false);
        expect(chat.getHistoryToolCallFingerprints(new Set([id]))).toEqual(
          new Map([
            [id, fingerprint],
            ['fresh', fingerprint],
          ]),
        );
        expect(
          chat.getHistoryToolCallFingerprints(new Set(['fresh', 'loop-end'])),
        ).toEqual(new Map());

        chat.setHistory(JSON.parse(JSON.stringify(history.slice(-2))));
        expect(chat.getHistoryToolCallFingerprints()).toEqual(
          new Map([
            [id, fingerprint],
            ['fresh', fingerprint],
          ]),
        );
      },
    );

    it('chooses a retained provider alias before filtering to retry results', () => {
      const rawId = 'reused';
      const usedIds = new Set([rawId]);
      const pair = (file: string, response: Record<string, unknown>) => {
        const [call] = normalizeModelToolCallIds(
          [readCall(rawId, file)],
          usedIds,
          new Set(),
        );
        return [
          content('model', call),
          content(
            'user',
            fnResponse('read_file', response, call.functionCall!.id),
          ),
        ];
      };
      const firstResult = pair('first.ts', { output: 'first' });
      const secondResult = pair('second.ts', { output: 'second' });
      const firstId = firstResult[0].parts![0].functionCall!.id!;
      const secondId = secondResult[0].parts![0].functionCall!.id!;
      const history = [...firstResult, ...secondResult];
      const firstFingerprint = getToolCallFingerprint('read_file', {
        file_path: 'first.ts',
      });
      const secondFingerprint = getToolCallFingerprint('read_file', {
        file_path: 'second.ts',
      });

      chat.setHistory(history);
      expect(chat.getHistoryToolCallFingerprints().get(rawId)).toBe(
        firstFingerprint,
      );
      expect(chat.getHistoryToolCallFingerprints(new Set([secondId]))).toEqual(
        new Map([[secondId, secondFingerprint]]),
      );

      chat.setHistory([
        ...history,
        content('model', readCall(rawId, 'original.ts')),
        content('user', fnResponse('read_file', { output: 'original' }, rawId)),
      ]);
      expect(chat.getHistoryToolCallFingerprints().get(rawId)).toBe(
        getToolCallFingerprint('read_file', { file_path: 'original.ts' }),
      );
      expect(chat.getHistoryToolCallFingerprints(new Set([firstId]))).toEqual(
        new Map([[firstId, firstFingerprint]]),
      );

      chat.setHistory([
        firstResult[0],
        content(
          'user',
          fnResponse(
            'read_file',
            { error: ORPHAN_TOOL_USE_REPAIR_REASON },
            firstId,
          ),
        ),
        ...secondResult,
      ]);
      expect(chat.getHistoryToolCallFingerprints().get(rawId)).toBe(
        secondFingerprint,
      );
    });

    it('keeps the first answered call for an id reused across turns and skips orphan response ids', () => {
      // The fingerprint is the replay oracle: a reused id keeps naming the
      // call first executed under it; an orphan functionResponse adds nothing.
      //
      // 日本語
      // 再送は指紋で判定します。ID を再利用しても、その ID で最初に実行した呼び出しを指し続けます。
      // 対応する呼び出しのない functionResponse では指紋を追加しません。
      chat.setHistory([
        content('model', readCall('cid_reused', 'a.ts')),
        content(
          'user',
          fnResponse('read_file', { output: 'a' }, 'cid_reused'),
          fnResponse('read_file', { output: 'x' }, 'cid_orphan'),
        ),
        content('model', readCall('cid_reused', 'b.ts')),
        content('user', fnResponse('read_file', { output: 'b' }, 'cid_reused')),
      ]);

      const fingerprints = chat.getHistoryToolCallFingerprints();
      expect([...fingerprints.keys()]).toEqual(['cid_reused']);
      expect(fingerprints.get('cid_reused')).toBe(
        getToolCallFingerprint('read_file', { file_path: 'a.ts' }),
      );
    });
  });

  describe('getHistoryTail', () => {
    it('returns only the requested recent entries as a deep copy', () => {
      const recentContent = modelText('recent');
      chat.addHistory(userText('old'));
      chat.addHistory(recentContent);

      const tail = chat.getHistoryTail(1);

      expect(tail).toEqual([recentContent]);
      expect(tail[0]).not.toBe(recentContent);
      tail[0]!.parts![0]!.text = 'mutated';
      expect(chat.getHistory()[1]!.parts![0]!.text).toBe('recent');
    });

    it('returns an empty tail for non-positive counts', () => {
      chat.addHistory(userText('a'));
      expect(chat.getHistoryTail(0)).toEqual([]);
      expect(chat.getHistoryTail(-1)).toEqual([]);
    });
  });

  describe('getHistoryShallow', () => {
    it('preserves raw indexes and writeback while suppressing curated snapshots', () => {
      mockConfig.getAutoMemoryContext = () => '';
      const snapshot = getAutoMemorySnapshot([], 'RETAINED_CATALOG')!;
      const history = [
        userText('<system-reminder>startup context</system-reminder>'),
        userText('first prompt'),
        modelText('first answer'),
        content('user', snapshot),
        modelText('continued answer'),
        userText('second prompt'),
      ];
      chat.setHistory(history);
      const raw = chat.getHistoryShallow();
      expect(raw).toEqual(history);
      expect(chat.getHistoryShallow(false)).toEqual(history);
      expect(JSON.stringify(chat.getHistoryShallow(true))).not.toContain(
        'RETAINED_CATALOG',
      );
      const cut = findApiRewindCutPoint(raw, 1);
      expect(cut).toBe(5);
      chat.setHistory(raw);
      expect(chat.getHistory()).toEqual(history);
      chat.truncateHistory(cut);
      expect(chat.getHistory()).toEqual(history.slice(0, 5));
    });

    it('copies Part containers without cloning large leaf payloads', () => {
      const payload = { output: 'x'.repeat(128 * 1024) };
      const topInlineData = { mimeType: 'image/png', data: 'top-level-image' };
      const nestedInlineData = { mimeType: 'image/png', data: 'nested-image' };
      const topLevelPart: Part = { inlineData: topInlineData };
      const nestedPart: Part = { inlineData: nestedInlineData };
      const functionResponsePart: Part = {
        functionResponse: {
          id: 'call-1',
          name: 'read_file',
          response: payload,
          parts: [nestedPart],
        },
      };
      const topRecovery = {
        persistedOutputFiles: ['/tmp/tool-results/top.output'],
      };
      const responseRecovery = {
        persistedOutputFiles: ['/tmp/tool-results/response.output'],
      };
      setToolOutputRecovery(topLevelPart, topRecovery);
      setToolOutputRecovery(functionResponsePart, responseRecovery);
      const entry = content('user', topLevelPart, functionResponsePart);
      chat.addHistory(entry);
      const structuredCloneSpy = forbidDeepClone();

      const history = chat.getHistoryShallow();

      expect(structuredCloneSpy).not.toHaveBeenCalled();
      expect(history).toEqual([entry]);
      expect(JSON.stringify(history)).not.toContain('/tmp/tool-results/');
      expect(history[0]).not.toBe(entry);
      expect(history[0]!.parts).not.toBe(entry.parts);
      expect(history[0]!.parts![0]).not.toBe(topLevelPart);
      expect(history[0]!.parts![0]!.inlineData).toBe(topInlineData);
      expect(getToolOutputRecovery(history[0]!.parts![0]!)).toBe(topRecovery);
      const copiedFunctionResponsePart = history[0]!.parts![1]!;
      expect(copiedFunctionResponsePart).not.toBe(functionResponsePart);
      expect(getToolOutputRecovery(copiedFunctionResponsePart)).toBe(
        responseRecovery,
      );
      expect(copiedFunctionResponsePart.functionResponse).not.toBe(
        functionResponsePart.functionResponse,
      );
      const copiedNested = copiedFunctionResponsePart.functionResponse
        ?.parts as Part[];
      expect(copiedNested).not.toBe(
        functionResponsePart.functionResponse?.parts,
      );
      expect(copiedNested[0]).not.toBe(nestedPart);
      expect(copiedNested[0]!.inlineData).toBe(nestedInlineData);
      delete history[0]!.parts![0]!.inlineData;
      delete copiedNested[0]!.inlineData;
      expect(topLevelPart.inlineData).toBe(topInlineData);
      expect(nestedPart.inlineData).toBe(nestedInlineData);
      const response = copiedFunctionResponsePart as {
        functionResponse: { response: typeof payload };
      };
      expect(response.functionResponse.response).toBe(payload);
    });
  });

  describe('getHistoryForForkWindow', () => {
    it('removes startup context before curating adjacent user turns', () => {
      const startup = userText(
        '<system-reminder>\nstartup context\n</system-reminder>',
      );
      const firstTurn = content(
        'user',
        { text: '<system-reminder>\nturn context\n</system-reminder>' },
        { text: 'first question' },
      );
      const answer = modelText('first answer');
      chat.setHistory([startup, firstTurn, answer]);

      expect(chat.getHistoryForForkWindow()).toEqual([firstTurn, answer]);
    });
  });

  describe('getHistoryTailShallow', () => {
    it('copies only recent containers without cloning payloads', () => {
      const recentContent = modelText('recent');
      chat.addHistory(userText('old'));
      chat.addHistory(recentContent);
      const structuredCloneSpy = forbidDeepClone();

      const tail = chat.getHistoryTailShallow(1);

      expect(structuredCloneSpy).not.toHaveBeenCalled();
      expect(tail).toEqual([recentContent]);
      expect(tail[0]).not.toBe(recentContent);
      expect(tail[0]!.parts).not.toBe(recentContent.parts);
    });

    it('omits marked snapshots from curated tails only while the catalog is suppressed', () => {
      let catalog = '';
      mockConfig.getAutoMemoryContext = () => catalog;
      chat.addHistory(
        content(
          'user',
          { text: 'question' },
          getAutoMemorySnapshot([], 'TAIL_CATALOG')!,
        ),
      );
      chat.addHistory(modelText('answer'));

      expect(JSON.stringify(chat.getHistoryTailShallow(2, true))).not.toContain(
        'TAIL_CATALOG',
      );
      expect(JSON.stringify(chat.getHistoryTailShallow(2))).toContain(
        'TAIL_CATALOG',
      );
      catalog = 'TAIL_CATALOG';
      expect(JSON.stringify(chat.getHistoryTailShallow(2, true))).toContain(
        'TAIL_CATALOG',
      );
    });
  });

  describe('getLastHistoryEntry', () => {
    it('returns undefined for an empty history', () => {
      expect(chat.getLastHistoryEntry()).toBeUndefined();
    });

    it('returns a defensive copy of only the last raw history entry', () => {
      chat.addHistory(userText('a'));
      chat.addHistory(modelText('b'));

      const last = chat.getLastHistoryEntry();
      expect(last).toEqual(modelText('b'));

      last!.parts![0] = { text: 'mutated' };
      expect(chat.getLastHistoryEntry()).toEqual(modelText('b'));
    });
  });

  describe('peekLastHistoryEntry', () => {
    it('returns the last entry without structured-cloning the full history', () => {
      const last = modelText('b');
      chat.addHistory(userText('a'));
      chat.addHistory(last);
      const structuredCloneSpy = forbidDeepClone();

      expect(chat.peekLastHistoryEntry()).toBe(last);
      expect(structuredCloneSpy).not.toHaveBeenCalled();
    });
  });

  describe('getLastModelMessageText', () => {
    it('returns text from the latest model message without cloning history', () => {
      chat.addHistory(modelText('older'));
      chat.addHistory(userText('question'));
      chat.addHistory(content('model', { text: 'new' }, { text: ' answer' }));
      const structuredCloneSpy = forbidDeepClone();

      expect(chat.getLastModelMessageText()).toBe('new answer');
      expect(structuredCloneSpy).not.toHaveBeenCalled();
    });

    it('filters out thought parts from the last model message', () => {
      chat.addHistory(
        content(
          'model',
          { text: 'internal reasoning...', thought: true },
          { text: 'visible response' },
        ),
      );

      expect(chat.getLastModelMessageText()).toBe('visible response');
    });

    it('returns undefined when all text parts are thoughts', () => {
      chat.addHistory(
        content('model', { text: 'only thinking', thought: true }),
      );

      expect(chat.getLastModelMessageText()).toBeUndefined();
    });
  });
  describe('sendMessageStream with retries', () => {
    const inline = (mimeType: string, data: string): Part => ({
      inlineData: { mimeType, data },
    });

    /** The TPM-throttling 429 that makes the primary eligible for fallback. （1 分あたりのトークン数の制限による 429 で、主モデルがフォールバック対象になります。） */
    const tpmCapacityError = () =>
      Object.assign(
        new StreamContentError(
          '{"error":{"code":"429","message":"Throttling: TPM(1/1)"}}',
        ),
        { status: 429 },
      );

    /** A primary stream that reports usage and then fails with `error`. （使用量を報告した後に error で失敗する主モデルのストリームです。） */
    const usageThenThrow = (error: unknown) =>
      streamThenThrow(
        [
          {
            usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 },
          } as unknown as GenerateContentResponse,
        ],
        error,
      );

    /** Serve `resolveForModel` through `getBaseLlmClient`; returns it. （getBaseLlmClient 経由で resolveForModel を提供し、同じ resolveForModel を返します。） */
    function mockResolver(resolveForModel: ReturnType<typeof vi.fn>) {
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        resolveForModel,
      } as unknown as ReturnType<typeof mockConfig.getBaseLlmClient>);
      return resolveForModel;
    }

    /** No primary retries and `fallbacks` resolved by `resolveForModel`. （主モデルの再試行は行わず、fallbacks は resolveForModel で解決します。） */
    function wireFallbacks(
      fallbacks: string[],
      resolveForModel: ReturnType<typeof vi.fn> = vi.fn(),
      generatorConfig: Partial<
        ReturnType<Config['getContentGeneratorConfig']>
      > = {},
    ) {
      mockGeneratorConfig({ maxRetries: 0, ...generatorConfig });
      vi.mocked(mockConfig.getModelFallbacks).mockReturnValue(fallbacks);
      // The ledger keys fallbacks by resolved route identity; give each model
      // a distinct identity so the fallback tests discriminate routes (the
      // constant default would collapse every fallback onto one key). Include
      // the route's authType when a fallback config carries one, so the helper
      // can also express same-model different-route health (R15).
      //
      // 日本語
      // 可用性の記録は、解決済みルートの識別情報を代替モデルのキーに使います。
      // フォールバックのテストでルートを区別できるよう、モデルに個別の識別情報を割り当てます。
      // 既定の固定値では全ての代替モデルが同じキーになるためです。
      // 代替モデルの設定に authType がある場合はルートに含めます。
      // 同じモデルでも異なるルートで可用性が異なる状態を表せます（R15）。
      vi.mocked(mockConfig.getModelRouteIdentity).mockImplementation(
        (model?: string, config?: { authType?: string }) =>
          model
            ? `${model}@${config?.authType ?? 'test0001'}`
            : 'gemini-pro@test0001',
      );
      return mockResolver(resolveForModel);
    }

    /** A `resolveForModel` result serving `model` from `generateContentStream`. （generateContentStream から model を提供する resolveForModel の結果です。） */
    const fallbackRoute = (
      model: string,
      generateContentStream: unknown,
      contentGeneratorConfig?: Record<string, unknown>,
    ) => ({
      contentGenerator: makeContentGenerator(generateContentStream),
      ...(contentGeneratorConfig ? { contentGeneratorConfig } : {}),
      retryAuthType: AuthType.USE_GEMINI,
      retryErrorCodes: undefined,
      model,
    });

    /** Fallbacks `fallback-a` then `fallback-b`, each on its own stream mock. （fallback-a、fallback-b の順に試し、それぞれに個別のストリームのモックを使います。） */
    function wireTwoFallbacks(
      configA?: Record<string, unknown>,
      configB?: Record<string, unknown>,
    ) {
      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      const resolveForModel = wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockResolvedValueOnce(
            fallbackRoute('fallback-a', fallbackA, configA),
          )
          .mockResolvedValueOnce(
            fallbackRoute('fallback-b', fallbackB, configB),
          ),
      );
      return { fallbackA, fallbackB, resolveForModel };
    }

    /** Resolve the exact vision-agent image route; returns `resolveForModel`. （画像用エージェントの画像ルートを厳密に解決し、resolveForModel を返します。） */
    const mockVisionRoute = (
      generateContentStream: unknown,
      maxRetries: number,
    ) =>
      mockResolver(
        vi.fn().mockResolvedValue({
          contentGenerator: {
            ...mockContentGenerator,
            generateContentStream,
          } as ContentGenerator,
          contentGeneratorConfig: {
            model: 'vision-agent',
            authType: AuthType.USE_OPENAI,
            maxRetries,
            modalities: { image: true },
          },
          retryAuthType: AuthType.USE_OPENAI,
          model: 'vision-agent',
        }),
      );

    const fallbackEvents = (events: StreamEvent[]) =>
      eventsOfType(events, StreamEventType.MODEL_FALLBACK);

    const fallbackEvent = (
      fromModel: string,
      toModel: string,
      fallbackIndex: number,
    ) => ({
      type: StreamEventType.MODEL_FALLBACK,
      info: { fromModel, toModel, statusCode: 429, fallbackIndex },
    });

    it('resolves a fallback prompt without inheriting the generated primary prompt', async () => {
      const fallback = vi
        .fn()
        .mockImplementation(async () => textStream('fallback answer'));
      wireFallbacks(
        ['fallback-model'],
        vi.fn().mockResolvedValue(
          fallbackRoute('fallback-model', fallback, {
            authType: AuthType.USE_GEMINI,
            model: 'fallback-model',
          }),
        ),
      );
      chat.setSystemInstructionResolver((model) => `prompt for ${model}`);
      streamMock().mockRejectedValueOnce(tpmCapacityError());
      const stream = await chat.sendMessageStream(
        'test-model',
        { message: 'hello' },
        'fallback-prompt',
      );
      await drain(stream);
      expect(streamMock().mock.calls[0][0].config?.systemInstruction).toBe(
        'prompt for test-model',
      );
      expect(fallback.mock.calls[0][0].config?.systemInstruction).toBe(
        'prompt for fallback-model',
      );
      expect(
        streamMock().mock.calls[0][0].config?.maxOutputTokens,
      ).toBeGreaterThan(0);
      expect(fallback.mock.calls[0][0].config?.maxOutputTokens).toBe(
        streamMock().mock.calls[0][0].config?.maxOutputTokens,
      );
      expect(chat.getDispatchedGenerationConfig().systemInstruction).toBe(
        'prompt for fallback-model',
      );
      expect(chat.getGenerationConfig().systemInstruction).toBe(
        'prompt for gemini-pro',
      );
    });

    /** The primary fails with `error`; the fallback chain stays untouched. （主モデルは error で失敗し、代替モデルは一つも試しません。） */
    async function expectNoFallback(
      error: Error,
      promptId: string,
      options?: Parameters<LlmChat['sendMessageStream']>[4],
    ) {
      const resolveForModel = wireFallbacks(['fallback-model']);
      streamMock().mockRejectedValueOnce(error);
      const stream = await chat.sendMessageStream(
        'test-model',
        { message: 'test' },
        promptId,
        undefined,
        options,
      );
      await expect(drain(stream)).rejects.toBe(error);
      expect(resolveForModel).not.toHaveBeenCalled();
    }

    /**
     * A read_file tool_use attempt throws `error` and the retry answers `text`:
     * history must end [user, model(text)] with no functionCall anywhere.
     *
     * 日本語
     * read_file の tool_use を含む試行が error を投げ、再試行は text を返します。履歴の末尾は [user, model(text)] となり、functionCall はどこにも残りません。
     */
    async function expectPartialRolledBack(
      callId: string,
      path: string,
      error: unknown,
      text: string,
      promptId: string,
      stepMs: number,
    ) {
      mockStreamsOnce(
        streamThenThrow(
          [modelChunk([fnCall('read_file', { path }, callId)])],
          error,
        ),
        textStream(text),
      );
      const iterator = (await send('test', promptId))[Symbol.asyncIterator]();
      for (;;) {
        const next = iterator.next();
        await vi.advanceTimersByTimeAsync(stepMs);
        if ((await next).done) break;
      }
      const history = chat.getHistory();
      expect(history.length).toBe(2);
      expect(history[0]!.role).toBe('user');
      expect(history[1]!.role).toBe('model');
      expect(history[1]!.parts!.find((p) => p.text)?.text).toBe(text);
      expect(history.some((h) => h.parts?.some((p) => p.functionCall))).toBe(
        false,
      );
    }

    it('should retry on invalid content, succeed, and report metrics', async () => {
      vi.useFakeTimers();
      // A fresh generator per attempt: invalid empty text, then valid.
      //
      // 日本語
      // 試行ごとに新しいジェネレーターを使い、初回は無効な空のテキスト、次は有効なテキストを出力します。
      streamMock()
        .mockImplementationOnce(async () => streamOf(textChunk('')))
        .mockImplementationOnce(async () => textStream('Successful response'));

      const stream = await send('test', 'prompt-id-retry-success');
      const chunks = await collectStreamWithFakeTimers(stream);

      expect(mockLogContentRetry).toHaveBeenCalledTimes(1);
      expect(mockLogContentRetryFailure).not.toHaveBeenCalled();
      expectStreamCalls(2);
      expect(chunks.some((c) => c.type === StreamEventType.RETRY)).toBe(true);
      expect(hasChunkText(chunks, 'Successful response')).toBe(true);
      // History recorded once, with no duplicates.
      //
      // 日本語
      // 履歴には一回だけ記録され、重複はありません。
      const history = chat.getHistory();
      expect(history.length).toBe(2);
      expect(history[0]).toEqual(userText('test'));
      expect(history[1]).toEqual(modelText('Successful response'));
      expect(uiTelemetryService.setLastPromptTokenCount).not.toHaveBeenCalled();
    });

    it('retries a split degraded placeholder without yielding or persisting it', async () => {
      vi.useFakeTimers();
      mockStreamsOnce(
        streamOf(textChunk('(request '), stopResponse([{ text: 'timeout)' }])),
        streamOf(stopResponse([{ text: 'Recovered response' }])),
      );

      const stream = await send('test', 'prompt-id-degraded-placeholder');
      const events = await collectStreamWithFakeTimers(stream);

      expect(chunkTexts(events)).toEqual(['Recovered response']);
      expectStreamCalls(2);
      expect(mockLogContentRetry).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          error_type: 'UPSTREAM_DEGRADED_RESPONSE',
        }),
      );
      expect(chat.getHistory()).toEqual([
        userText('test'),
        modelText('Recovered response'),
      ]);
    });

    it('passes through longer text that mentions the placeholder', async () => {
      const text = 'The endpoint returned (request timeout) once.';
      mockStream(streamOf(stopResponse([{ text }])));

      const events = await sendCollect('test', 'prompt-id-placeholder-mention');

      expect(hasChunkText(events, text)).toBe(true);
      expectStreamCalls(1);
    });

    it('does not reject a placeholder turn that contains a function call', async () => {
      mockStream(
        streamOf(
          stopResponse([
            { text: '(request timeout)' },
            fnCall('read_file', {}, 'call-1'),
          ]),
        ),
      );

      const events = await sendCollect(
        'test',
        'prompt-id-placeholder-tool-call',
      );

      expect(
        someChunk(events, (parts) =>
          parts.some((part) => part.functionCall?.id === 'call-1'),
        ),
      ).toBe(true);
      expectStreamCalls(1);
    });

    it('should fail after all retries on persistent invalid content and report metrics', async () => {
      vi.useFakeTimers();
      streamMock().mockImplementation(async () => streamOf(textChunk('')));

      await expectStreamExhaustion(await send('test', 'prompt-id-retry-fail'));

      // 1 initial + 4 transient retries.
      //
      // 日本語
      // 初回 1 回と、一時エラーによる再試行 4 回です。
      expectStreamCalls(5);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(4);
      expect(mockLogContentRetryFailure).toHaveBeenCalledTimes(1);
      expect(mockLogContentRetryFailure).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          total_attempts: 5,
          final_error_type: 'NO_FINISH_REASON',
          model: 'test-model',
        }),
      );
      const history = chat.getHistory();
      expect(history.length).toBe(1);
      expect(history[0]).toEqual(userText('test'));
    });

    it('should recover after four consecutive invalid streams', async () => {
      vi.useFakeTimers();
      mockStreamsOnce(
        ...Array.from({ length: 4 }, () => streamOf(modelChunk([], 'STOP'))),
        textStream('Recovered response'),
      );

      const stream = await send('test', 'prompt-id-four-invalid-streams');
      const events = await collectStreamWithFakeTimers(stream, 25_000);

      expectStreamCalls(5);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(4);
      for (const [index, retryDelayMs] of [2000, 4000, 6000, 8000].entries()) {
        expect(mockLogContentRetry).toHaveBeenNthCalledWith(
          index + 1,
          mockConfig,
          expect.objectContaining({
            attempt_number: index,
            error_type: 'NO_RESPONSE_TEXT',
            retry_delay_ms: retryDelayMs,
            model: 'test-model',
          }),
        );
      }
      expect(mockLogContentRetryFailure).not.toHaveBeenCalled();
      expect(hasChunkText(events, 'Recovered response')).toBe(true);
      expect(chat.getHistory()).toEqual([
        userText('test'),
        modelText('Recovered response'),
      ]);
    });

    it.each([
      {
        name: 'protocol tag leaks',
        errorType: 'PROTOCOL_TAG_LEAK',
        delta: {
          reasoning_content: 'hidden reasoning',
          content: '</think> leaked visible reasoning',
        },
        finishReason: 'stop',
        retryCount: 2,
      },
      {
        name: 'malformed tool calls',
        errorType: 'MALFORMED_TOOL_CALL',
        delta: {
          tool_calls: [
            {
              index: 0,
              id: 'call_without_name',
              type: 'function',
              function: { arguments: '{}' },
            },
          ],
        },
        finishReason: 'tool_calls',
        retryCount: 4,
      },
    ] as const)(
      'should retry $name through the OpenAI pipeline',
      fakeTimers(async ({ delta, finishReason, errorType, retryCount }) => {
        const create = vi.fn();
        create.mockImplementation(async () =>
          streamOf(openaiChunk('protocol-tag-leak', delta, finishReason)),
        );
        useOpenAIPipeline(create);

        await expectStreamExhaustion(
          await send('test', `prompt-id-${errorType.toLowerCase()}-budget`),
        );

        expect(create).toHaveBeenCalledTimes(retryCount + 1);
        expect(mockLogContentRetry).toHaveBeenCalledTimes(retryCount);
        expect(mockLogContentRetryFailure).toHaveBeenCalledWith(
          mockConfig,
          expect.objectContaining({
            total_attempts: retryCount + 1,
            final_error_type: errorType,
            model: 'test-model',
          }),
        );
      }),
    );

    it('keeps invalid stream retry budgets independent across error types', async () => {
      vi.useFakeTimers();
      mockStreamsOnce(
        streamOf(stopResponse([])),
        streamOf(stopResponse([])),
        streamOf(
          stopResponse([
            { text: '<analysis>hidden</analysis><summary>leaked</summary>' },
          ]),
        ),
        streamOf(stopResponse([{ text: 'Recovered response' }])),
      );

      const stream = await send('test', 'prompt-id-mixed-invalid-streams');
      const events = await collectStreamWithFakeTimers(stream, 15_000);

      expectStreamCalls(4);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(3);
      expect(mockLogContentRetry).toHaveBeenLastCalledWith(
        mockConfig,
        expect.objectContaining({
          attempt_number: 0,
          error_type: 'PROTOCOL_TAG_LEAK',
          retry_delay_ms: 2000,
          model: 'test-model',
        }),
      );
      expect(hasChunkText(events, 'Recovered response')).toBe(true);
    });

    it('surfaces an abort fired during the invalid-stream retry delay without retrying again', async () => {
      vi.useFakeTimers();
      streamMock().mockImplementation(async () => streamOf(stopResponse([])));
      const { controller, stream } = await sendAbortable(
        'prompt-id-invalid-stream-abort-delay',
      );

      const iterator = stream[Symbol.asyncIterator]();
      let next = await iterator.next();
      while (!next.done && next.value.type !== StreamEventType.RETRY) {
        next = await iterator.next();
      }
      if (next.done) throw new Error('Expected invalid stream retry event.');
      expect(next.value.type).toBe(StreamEventType.RETRY);

      const nextPromise = iterator.next();
      controller.abort();
      await expect(nextPromise).rejects.toThrow();

      expectStreamCalls(1);
    });

    it('should retry usage-only empty streams without recording failed attempts', async () => {
      vi.useFakeTimers();
      const recordAssistantTurn = vi.fn();
      const chatWithRecording = chatWithRecorder(recordAssistantTurn);
      streamMock()
        .mockImplementationOnce(async () =>
          streamOf({
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 0,
              totalTokenCount: 10,
            },
          } as unknown as GenerateContentResponse),
        )
        .mockImplementationOnce(async () =>
          textStream('Recovered after empty stream'),
        );

      const events = await collectStreamWithFakeTimers(
        await send('test', 'prompt-id-empty-usage-retry', chatWithRecording),
      );

      expectStreamCalls(2);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(1);
      expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
      expect(recordAssistantTurn.mock.calls[0]?.[0].message).toEqual([
        { text: 'Recovered after empty stream' },
      ]);
      expect(hasChunkText(events, 'Recovered after empty stream')).toBe(true);
    });

    it('rolls back the partial assistant turn when a retryable error fires after a tool_use chunk', async () => {
      vi.useFakeTimers();
      // The functionCall triggers the partial push, then a TPM 429 fires; the
      // retry must drop the partial first, or it is a second consecutive
      // `model` entry with an orphan tool_use (invalid alternation + a 400).
      //
      // 日本語
      // functionCall により途中までの内容が履歴に入り、その後でトークン数の制限による 429 が発生します。
      // 再試行前に途中までの項目を取り除く必要があります。残すと二つの model 項目が続き、
      // 対応する結果のない tool_use が残って役割の交互順が崩れ、HTTP 400 になります。
      await expectPartialRolledBack(
        'call_failed_retry_attempt',
        '/tmp/a.txt',
        new StreamContentError(
          '{"error":{"code":"429","message":"Throttling: TPM(1/1)"}}',
        ),
        'Success after retry',
        'prompt-rollback-on-retry',
        60_000,
      );
    });

    it('rolls back the partial assistant turn when an InvalidStreamError fires after a tool_use chunk on the transient-stream retry budget', async () => {
      vi.useFakeTimers();
      // The transient budget (NO_FINISH_REASON / NO_RESPONSE_TEXT) has its own
      // popPendingPartialAssistantTurn call site the rate-limit case cannot
      // pin; this cut retries after the initial 2000 ms delay.
      //
      // 日本語
      // 一時エラー用の再試行枠（NO_FINISH_REASON と NO_RESPONSE_TEXT）には、
      // レート制限のテストでは確認できない独自の popPendingPartialAssistantTurn の呼び出しがあります。
      // この切断では最初の 2000 ms の待機後に再試行します。
      await expectPartialRolledBack(
        'call_transient_retry_partial',
        '/tmp/t.txt',
        new InvalidStreamError(
          'Model stream ended without a finish reason.',
          'NO_FINISH_REASON',
        ),
        'Recovered on retry',
        'prompt-rollback-transient',
        5_000,
      );
    });

    it('keeps a captured fallback request outside persistent retry on replay', async () => {
      const mode = new WorkflowModeContext();
      mode.setRequested(true);
      const context = {
        surface: 'withheld',
        bridgeWorkflowTool: false,
        nameOnly: true,
      } as const;
      const token = mode.prepare(context, null);
      const handoffs = vi.fn(token.onModelRequestDispatched);
      const fallbackGenerate = vi
        .fn()
        .mockImplementation(async () => textStream('fallback answer'));
      const fallbackConfig = {
        model: 'fallback-model',
        authType: AuthType.USE_GEMINI,
      };
      const resolver = wireFallbacks(
        ['fallback-model'],
        vi
          .fn()
          .mockResolvedValue(
            fallbackRoute('fallback-model', fallbackGenerate, fallbackConfig),
          ),
      );
      streamMock().mockRejectedValue(tpmCapacityError());
      const saved: LlmPreparedRequest[] = [];
      vi.stubEnv('QWEN_CODE_UNATTENDED_RETRY', 'false');
      try {
        await drain(
          await chat.sendMessageStream(
            'test-model',
            { message: 'original' },
            'fallback-replay',
            undefined,
            {
              onModelRequestDispatched: handoffs,
              onPreparedRequest: async (prepared) => {
                saved.push(prepared);
              },
            },
          ),
        );
        const fallback = saved.find(
          (prepared) => prepared.request.model === 'fallback-model',
        );
        expect(handoffs).toHaveBeenCalledTimes(2);
        expect(mode.snapshot().turns).toBe(0);
        expect(mode.prepare(context, null).reminder).toBeUndefined();
        expect(fallback).toBeDefined();
        expect(fallback!.allowPersistentRetry).toBe(false);
        vi.stubEnv('QWEN_CODE_UNATTENDED_RETRY', 'true');
        mockRetryWithBackoff.mockClear();
        resolver.mockClear();
        await drain(
          await newChat().sendPreparedMessageStream(
            fallback!,
            'fallback-replay',
            new AbortController().signal,
          ),
        );
        expect(mockRetryWithBackoff).toHaveBeenCalledOnce();
        expect(mockRetryWithBackoff.mock.calls[0]?.[1].persistentMode).toBe(
          false,
        );
        expect(mockRetryWithBackoff.mock.calls[0]?.[1]).not.toHaveProperty(
          'heartbeatFn',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('does not enter the fallback chain in unattended retry mode', async () => {
      vi.stubEnv('QWEN_CODE_UNATTENDED_RETRY', '1');
      try {
        await expectNoFallback(
          tpmCapacityError(),
          'prompt-unattended-no-fallback',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('disables model fallback without disabling compression', async () => {
      const tryCompress = vi.spyOn(chat, 'tryCompress');
      await expectNoFallback(
        Object.assign(new Error('temporarily unavailable'), { status: 503 }),
        'prompt-no-model-fallback',
        { disableModelFallbacks: true },
      );
      expect(tryCompress).toHaveBeenCalled();
    });

    it('uses one exact image route across retries and filters history for the next target', async () => {
      const capacityError = Object.assign(
        new Error('temporarily unavailable'),
        { status: 503 },
      );
      const routeGenerateContentStream = vi
        .fn()
        .mockRejectedValueOnce(capacityError)
        .mockResolvedValueOnce(
          textStream('seen', { promptTokenCount: 99_999 }),
        );
      const routeSelector =
        'openai:vision-agent\0https://vision.example.com/v1';
      const resolveForModel = mockVisionRoute(routeGenerateContentStream, 1);
      vi.mocked(mockConfig.getModelRouteIdentity).mockImplementation((model) =>
        model ? `${model}@route` : 'gemini-pro@test0001',
      );
      vi.mocked(mockConfig.getEffectiveInputModalities).mockReturnValue({
        pdf: true,
      });
      chat = newChat({
        history: [
          content(
            'user',
            { text: 'prior question' },
            inline('application/pdf', 'prior-pdf'),
          ),
          modelText('prior answer'),
        ],
      });
      const tryCompress = vi.spyOn(chat, 'tryCompress');
      mockRetryWithBackoff.mockImplementation(async (apiCall, options) => {
        try {
          return await apiCall();
        } catch (error) {
          expect(options?.shouldRetryOnError?.(error)).toBe(true);
          return apiCall();
        }
      });

      await drain(
        await chat.sendMessageStream(
          `${routeSelector}\0`,
          {
            message: [
              { text: 'inspect' },
              inline('image/png', 'private-image'),
            ],
          },
          'prompt-exact-route-retry',
        ),
      );
      expect(chat.getLastPromptTokenCount()).toBe(0);

      expect(resolveForModel).toHaveBeenCalledOnce();
      expect(resolveForModel).toHaveBeenCalledWith(routeSelector, {
        failClosed: true,
      });
      expect(tryCompress).not.toHaveBeenCalled();
      expect(routeGenerateContentStream).toHaveBeenCalledTimes(2);
      expect(mockContentGenerator.generateContentStream).not.toHaveBeenCalled();
      const routeRequest = JSON.stringify(
        routeGenerateContentStream.mock.calls.at(-1)?.[0],
      );
      expect(routeRequest).toContain('"model":"vision-agent"');
      expect(routeRequest).toContain('private-image');
      expect(routeRequest).toContain('[document: application/pdf]');
      expect(routeRequest).not.toContain('prior-pdf');

      streamMock().mockResolvedValueOnce(textStream('primary follow-up'));
      await sendDrain(
        [
          { text: 'continue on primary' },
          inline('application/pdf', 'current-pdf'),
        ],
        'prompt-after-exact-route',
      );

      const primaryRequest = JSON.stringify(streamMock().mock.calls[0]?.[0]);
      expect(primaryRequest).toContain('[image: image/png]');
      expect(primaryRequest).not.toContain('private-image');
      expect(primaryRequest).toContain('prior-pdf');
      expect(primaryRequest).toContain('current-pdf');
      const history = JSON.stringify(chat.getHistory());
      expect(history).toContain('private-image');
      expect(history).toContain('prior-pdf');
      expect(history).toContain('current-pdf');
    });

    it('fails an exact image route without entering the fallback chain', async () => {
      const capacityError = Object.assign(new Error('vision unavailable'), {
        status: 503,
      });
      const resolveForModel = mockVisionRoute(
        vi.fn().mockRejectedValue(capacityError),
        0,
      );
      vi.mocked(mockConfig.getModelFallbacks).mockReturnValue([
        'ordinary-fallback',
      ]);

      const stream = await chat.sendMessageStream(
        'openai:vision-agent\0https://vision.example.com/v1\0',
        { message: [inline('image/png', 'private-image')] },
        'prompt-exact-route-failure',
      );
      await expect(drain(stream)).rejects.toBe(capacityError);

      expect(resolveForModel).toHaveBeenCalledOnce();
      expect(mockContentGenerator.generateContentStream).not.toHaveBeenCalled();
    });

    it('continues fallback after usage and preparation metadata', async () => {
      vi.mocked(mockConfig.getEffectiveInputModalities).mockReturnValue({
        image: true,
      });
      const { fallbackA, fallbackB } = wireTwoFallbacks(
        { modalities: {} },
        { modalities: { image: true } },
      );
      vi.mocked(mockConfig.getModelRouteIdentity).mockImplementation((model) =>
        model ? `${model}@route` : 'gemini-pro@test0001',
      );

      const capacityError = tpmCapacityError();
      streamMock().mockResolvedValueOnce(usageThenThrow(capacityError));
      const preparationResponse = modelChunk([]);
      setToolCallPreparations(preparationResponse, [
        { callId: 'call-fallback-a', toolName: 'read_file' },
      ]);
      fallbackA.mockResolvedValueOnce(
        streamThenThrow([preparationResponse], capacityError),
      );
      fallbackB.mockResolvedValueOnce(
        textStream('fallback-b ok', { promptTokenCount: 99_999 }),
      );

      const events = await sendCollect(
        [{ text: 'test' }, inline('image/png', 'fallback-image')],
        'prompt-two-fallbacks',
      );

      expect(fallbackEvents(events)).toHaveLength(2);
      expect(
        events.some(
          (event) =>
            event.type === StreamEventType.CHUNK &&
            event.value.usageMetadata?.promptTokenCount === 10,
        ),
      ).toBe(true);
      expect(fallbackEvents(events)).toEqual([
        fallbackEvent('test-model', 'fallback-a', 1),
        fallbackEvent('fallback-a', 'fallback-b', 2),
      ]);
      expectStreamCalls(1);
      expect(JSON.stringify(fallbackA.mock.calls[0]?.[0])).not.toContain(
        'fallback-image',
      );
      expect(JSON.stringify(fallbackB.mock.calls[0]?.[0])).toContain(
        'fallback-image',
      );
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).toHaveBeenCalledTimes(1);
      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(hasChunkText(events, 'fallback-b ok')).toBe(true);
    });

    it('stamps fallback-served counts under the request route key (#9454)', async () => {
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-b'],
        vi.fn().mockResolvedValue({
          contentGenerator: {
            generateContent: vi.fn(),
            generateContentStream: fallbackB,
            countTokens: vi.fn(),
            embedContent: vi.fn(),
            batchEmbedContents: vi.fn(),
            useSummarizedThinking: vi.fn().mockReturnValue(false),
          } as unknown as ContentGenerator,
          contentGeneratorConfig: { modalities: {} },
          retryAuthType: AuthType.USE_GEMINI,
          retryErrorCodes: undefined,
          model: 'fallback-b',
        }),
      );
      vi.mocked(mockConfig.getModelRouteIdentity).mockImplementation((model) =>
        model ? `${model}@route` : 'gemini-pro@test0001',
      );
      streamMock().mockResolvedValueOnce(usageThenThrow(tpmCapacityError()));
      fallbackB.mockResolvedValueOnce(
        textStream('fallback-b ok', { promptTokenCount: 99_999 }),
      );

      await sendDrain([{ text: 'test' }], 'prompt-fallback-route-stamp');

      // The session-token-limit gate reads the count keyed by the REQUEST
      // route; a fallback serves the same request (the session model never
      // changes), so the count must survive that read (#9454).
      //
      // 日本語
      // セッションのトークン上限の判定は、リクエスト側のルートをキーにカウントを読みます。
      // 代替モデルも同じリクエストに応答し、セッションのモデルは変わらないので、
      // カウントはこの読み取りでも有効な必要があります（#9454）。
      expect(chat.getLastPromptTokenCount('test-model@route')).toBe(99_999);
      // It still belongs to the request route: other routes invalidate it.
      //
      // 日本語
      // カウントは引き続きリクエスト側のルートに属し、別のルートから読み取ると無効になります。
      expect(chat.getLastPromptTokenCount('other-model@route')).toBe(0);
    });

    it('skips a fallback alias that resolves to the current model', async () => {
      const duplicate = vi.fn();
      const fallbackB = vi.fn();
      const resolveForModel = wireFallbacks(
        ['primary-alias', 'fallback-b'],
        vi
          .fn()
          .mockResolvedValueOnce(
            fallbackRoute('resolved-primary-model', duplicate),
          )
          .mockResolvedValueOnce(fallbackRoute('fallback-b', fallbackB)),
        { model: 'resolved-primary-model' },
      );
      streamMock().mockRejectedValueOnce(tpmCapacityError());
      fallbackB.mockResolvedValueOnce(textStream('fallback-b ok'));

      const events = await collect(
        await chat.sendMessageStream(
          'requested-primary-model',
          { message: 'test' },
          'prompt-skip-resolved-duplicate-fallback',
        ),
      );

      expect(resolveForModel).toHaveBeenCalledTimes(2);
      expect(duplicate).not.toHaveBeenCalled();
      expect(fallbackB).toHaveBeenCalledTimes(1);
      expect(fallbackEvents(events)).toEqual([
        fallbackEvent('requested-primary-model', 'fallback-b', 1),
      ]);
    });

    it('skips an unresolvable fallback model and tries the next fallback', async () => {
      const fallbackB = vi.fn();
      const resolveForModel = wireFallbacks(
        ['bad-fallback', 'fallback-b'],
        vi
          .fn()
          .mockRejectedValueOnce(new Error('unknown fallback alias'))
          .mockResolvedValueOnce(fallbackRoute('fallback-b', fallbackB)),
      );
      streamMock().mockRejectedValueOnce(tpmCapacityError());
      fallbackB.mockResolvedValueOnce(textStream('fallback-b ok'));

      const events = await sendCollect('test', 'prompt-skip-bad-fallback');

      expect(resolveForModel).toHaveBeenCalledTimes(2);
      expect(resolveForModel).toHaveBeenNthCalledWith(1, 'bad-fallback', {
        failClosed: true,
      });
      expect(resolveForModel).toHaveBeenNthCalledWith(2, 'fallback-b', {
        failClosed: true,
      });
      expect(fallbackEvents(events)).toHaveLength(1);
      expect(fallbackB).toHaveBeenCalledTimes(1);
      expect(hasChunkText(events, 'fallback-b ok')).toBe(true);
    });

    it('skips a fallback exhausted earlier in the same turn when tracking is on', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      fallbackA.mockRejectedValue(capacityError);
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      // Request 1: primary exhausts, fallback-a exhausts, fallback-b serves.
      //
      // 日本語
      // リクエスト 1 では主モデルと fallback-a が再試行枠を使い切り、fallback-b が応答します。
      const events1 = await sendSessionCollect('test', 'prompt-availability');
      expect(hasChunkText(events1, 'fallback-b ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).toHaveBeenCalledTimes(1);

      // Request 2, same turn: fallback-a is skipped, fallback-b serves again.
      //
      // 日本語
      // 同じターンのリクエスト 2 では fallback-a を除き、再び fallback-b が応答します。
      const events2 = await sendSessionCollect('test', 'prompt-availability');
      expect(hasChunkText(events2, 'fallback-b ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).toHaveBeenCalledTimes(2);

      // Request 3, new turn: fallback-a is re-probed once (and exhausts again).
      //
      // 日本語
      // 新しいターンのリクエスト 3 では fallback-a の可用性を一度確認し、再び枠を使い切ります。
      const events3 = await sendSessionCollect(
        'test',
        'prompt-availability-turn-2',
      );
      expect(hasChunkText(events3, 'fallback-b ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(2);
      expect(fallbackB).toHaveBeenCalledTimes(3);
    });

    it('still attempts the primary each request even when the ledger marks it unavailable (R8-F9)', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );
      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      // The ledger gates only fallback selection. The primary is still attempted
      // each request (it may have recovered), even when the ledger marks it
      // unavailable; a mutant gating the primary on the ledger would skip it.
      // fallback-a is marked unavailable so request 2 also exercises the skip read.
      // Marks use the resolved route key the ledger keys on (wireFallbacks mock).
      //
      // 日本語
      // 可用性の記録で制御するのは代替モデルの選択だけです。主モデルは毎回試します。
      // 記録上は利用不可でも、回復している可能性があるためです。
      // 主モデルにも記録を適用するように変えると、ここで主モデルが飛ばされます。
      // fallback-a を利用不可と記録し、リクエスト 2 でその記録を読み取って飛ばす処理も検証します。
      // 可用性の記録が参照する解決済みルートのキーを使って印を付けます（wireFallbacks のモック）。
      service.markTerminal('test-model@test0001', 'quota');
      service.markTerminal('fallback-a@test0001', 'quota');

      // Request 1: the primary serves despite being marked unavailable.
      //
      // 日本語
      // リクエスト 1 では、利用不可と記録した主モデルが応答します。
      streamMock().mockImplementationOnce(async () => textStream('primary ok'));
      const events1 = await sendSessionCollect(
        'test',
        'prompt-primary-unavailable',
      );
      expect(hasChunkText(events1, 'primary ok')).toBe(true);
      expect(fallbackEvents(events1)).toHaveLength(0);

      // Request 2, same turn: the primary is attempted again (now fails), the
      // ledger skips fallback-a, and fallback-b serves.
      //
      // 日本語
      // 同じターンのリクエスト 2 でも主モデルを試し、今度は失敗します。
      // 可用性の記録に従って fallback-a を飛ばし、fallback-b が応答します。
      streamMock().mockRejectedValueOnce(tpmCapacityError());
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));
      const events2 = await sendSessionCollect(
        'test',
        'prompt-primary-unavailable',
      );
      expect(hasChunkText(events2, 'fallback-b ok')).toBe(true);
      expect(fallbackA).not.toHaveBeenCalled();
      expect(fallbackB).toHaveBeenCalledTimes(1);
      // The primary was attempted on both requests despite the terminal mark.
      //
      // 日本語
      // 利用不可の印があっても、両方のリクエストで主モデルを試しました。
      expectStreamCalls(2);
    });

    it('counts only attempted fallbacks in the MODEL_FALLBACK ordinal across a ledger skip (R8-F10)', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );
      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      fallbackA.mockRejectedValue(capacityError);
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      // Request 1: primary exhausts, fallback-a exhausts (ordinal 1), fallback-b
      // serves (ordinal 2).
      //
      // 日本語
      // リクエスト 1 では、主モデルと 1 番目の fallback-a が再試行枠を使い切り、
      // 2 番目の fallback-b が応答します。
      const events1 = await sendSessionCollect('test', 'prompt-ordinal');
      expect(fallbackEvents(events1)).toEqual([
        fallbackEvent('test-model', 'fallback-a', 1),
        fallbackEvent('fallback-a', 'fallback-b', 2),
      ]);

      // Request 2, same turn: fallback-a is skipped by the ledger BEFORE the
      // ordinal increments, so fallback-b's ordinal is 1, not 2. A mutant moving
      // the skip below fallbackIndex++ would report 2 here.
      //
      // 日本語
      // 同じターンのリクエスト 2 では、順番を増やす前に可用性の記録を読み、fallback-a を飛ばします。
      // そのため、fallback-b は 1 番目になります。
      // スキップを fallbackIndex++ の後に移すと、ここで 2 番目と報告してしまいます。
      const events2 = await sendSessionCollect('test', 'prompt-ordinal');
      expect(fallbackEvents(events2)).toEqual([
        fallbackEvent('test-model', 'fallback-b', 1),
      ]);
    });

    it('an explicit Retry re-probes fallbacks consumed earlier in the turn', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      fallbackA.mockRejectedValue(capacityError);
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      // Request 1: fallback-a exhausts and is marked unavailable for the turn.
      //
      // 日本語
      // リクエスト 1 では fallback-a が再試行枠を使い切り、このターンでは利用不可と記録します。
      const events1 = await sendSessionCollect('test', 'prompt-retry');
      expect(hasChunkText(events1, 'fallback-b ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).toHaveBeenCalledTimes(1);

      // Request 2 reuses the prompt id but is an explicit Retry: it is a turn
      // boundary, so fallback-a is re-probed instead of staying skipped.
      //
      // 日本語
      // リクエスト 2 は同じプロンプト ID を使う明示的な再試行です。
      // ターンの境界となるため、fallback-a を飛ばさず、再度利用できるか確認します。
      const events2 = await sendSessionCollect('test', 'prompt-retry', true);
      expect(hasChunkText(events2, 'fallback-b ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(2);
      expect(fallbackB).toHaveBeenCalledTimes(2);
    });

    it('a subagent send does not wipe the live turn consumed fallback state', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      fallbackA.mockRejectedValue(capacityError);
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      // Live turn 1: fallback-a exhausts and is consumed for this turn.
      //
      // 日本語
      // 実行中のターン 1 では fallback-a が再試行枠を使い切り、このターンでは利用済みになります。
      await sendSessionCollect('test', 'turn-1');
      expect(fallbackA).toHaveBeenCalledTimes(1);

      // A subagent send shares the Config (deriveConfig) but is not a session
      // turn and uses an id no prompt-id blacklist would match. It must not
      // rotate the live turn's key (which would un-consume fallback-a); it keeps
      // the gate-off behaviour and tries fallback-a itself.
      //
      // 日本語
      // サブエージェントの送信は deriveConfig で Config を共有しますが、セッションのターンには属しません。
      // 送信の ID は、除外対象のプロンプト ID 一覧には一致しません。実行中のターンのキーを切り替えてはいけません。
      // キーを切り替えると fallback-a が未使用に戻ります。この送信では記録による判定を無効のままにし、
      // fallback-a を試します。
      await sendCollect('test', 'session-1#agent-1#0');
      expect(fallbackA).toHaveBeenCalledTimes(2);

      // Back on live turn 1: fallback-a is still consumed, so it stays skipped.
      //
      // 日本語
      // 実行中のターン 1 に戻ると fallback-a は使い切ったままなので、引き続き飛ばします。
      const events3 = await sendSessionCollect('test', 'turn-1');
      expect(hasChunkText(events3, 'fallback-b ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(2);
      expect(fallbackB).toHaveBeenCalledTimes(3);
    });

    it('a shared-loop background round does not wipe the live turn ledger', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      // Primary: 429 on live request 1, serves the background round, 429 on
      // live request 2.
      //
      // 日本語
      // 主モデルは通常のリクエスト 1 で 429 を返し、バックグラウンドのラウンドでは応答し、
      // 通常のリクエスト 2 で再び 429 を返します。
      streamMock()
        .mockRejectedValueOnce(capacityError)
        .mockResolvedValueOnce(textStream('background ok'))
        .mockRejectedValueOnce(capacityError);
      fallbackA.mockRejectedValue(capacityError);
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      // Live turn 1 consumes fallback-a.
      //
      // 日本語
      // 実行中のターン 1 で fallback-a を使い切ります。
      await sendSessionCollect('test', 'turn-1');
      expect(fallbackA).toHaveBeenCalledTimes(1);

      // A background round driven through turnModelRound (the subagent shared
      // loop / unified-loop speculation shape) shares the Config but is not a
      // session turn; it must not rotate the live turn's key.
      //
      // 日本語
      // turnModelRound 経由のバックグラウンドラウンドは、サブエージェントの共有ループや
      // 統合ループでの先行処理の形を取り、Config を共有します。セッションのターンに属さないため、
      // 実行中のターンのキーを切り替えてはいけません。
      const background = turnModelRound(chat, 'test-model');
      const iterator = background.sendRound(
        {
          parts: [{ text: 'bg' }],
          promptId: 'speculation',
          options: { type: SendMessageType.UserQuery },
        },
        new AbortController().signal,
      );
      let step = await iterator.next();
      while (!step.done) {
        step = await iterator.next();
      }
      expect(fallbackA).toHaveBeenCalledTimes(1);

      // Live turn 1's next request still skips fallback-a.
      //
      // 日本語
      // 実行中のターン 1 の次のリクエストでも、引き続き fallback-a を飛ばします。
      const events2 = await sendSessionCollect('test', 'turn-1');
      expect(hasChunkText(events2, 'fallback-b ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).toHaveBeenCalledTimes(2);
    });

    it('two consecutive forked sends re-probe a transiently exhausted fallback', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      wireFallbacks(
        ['fallback-a'],
        vi
          .fn()
          .mockImplementation(async () =>
            fallbackRoute('fallback-a', fallbackA),
          ),
      );
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      // fallback-a 429s once, then recovers.
      //
      // 日本語
      // fallback-a は一度 429 を返した後に回復します。
      fallbackA
        .mockRejectedValueOnce(capacityError)
        .mockResolvedValueOnce(textStream('fallback-a ok'));

      // First forked send: fallback-a exhausts; the request fails. The internal
      // send must not mark fallback-a consumed in the shared ledger.
      //
      // 日本語
      // 分岐した最初の送信では fallback-a が再試行枠を使い切り、リクエストは失敗します。
      // この内部の送信では、共有の可用性記録に fallback-a を利用済みとして登録してはいけません。
      await expect(sendCollect('test', 'forked_query')).rejects.toThrow();
      expect(fallbackA).toHaveBeenCalledTimes(1);

      // Second forked send: fallback-a has recovered and must be tried again,
      // not skipped because a prior forked send consumed it.
      //
      // 日本語
      // 分岐した二回目の送信では fallback-a が回復しているので、改めて試行する必要があります。
      // 先の分岐で再試行枠を使い切ったことを理由に飛ばしてはいけません。
      const events2 = await sendCollect('test', 'forked_query');
      expect(hasChunkText(events2, 'fallback-a ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(2);
    });

    it('a background send leaves the live turn’s consumed fallback mark untouched', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      wireFallbacks(
        ['fallback-a'],
        vi
          .fn()
          .mockImplementation(async () =>
            fallbackRoute('fallback-a', fallbackA),
          ),
      );
      const capacityError = tpmCapacityError();
      // Primary 429s on the live turn, then recovers for the background send.
      //
      // 日本語
      // 主モデルは通常のターンで 429 を返し、バックグラウンド送信までに回復します。
      streamMock()
        .mockRejectedValueOnce(capacityError)
        .mockResolvedValueOnce(textStream('primary ok'));
      fallbackA.mockRejectedValue(capacityError);

      // Live turn: fallback-a exhausts and is consumed for the turn.
      //
      // 日本語
      // 通常のターンでは fallback-a が枠を使い切り、そのターンの利用済みとして記録されます。
      await expect(
        sendSessionCollect('test', 'prompt-live-mark'),
      ).rejects.toThrow();
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(service.snapshot('fallback-a@test0001')).toEqual({
        available: false,
        reason: 'retry_once_per_turn',
      });

      // A background send (no isSessionTurn) served by the recovered primary
      // must not rotate the turn key or clear the live turn's consumed mark —
      // not merely be skipped itself. Observe the write half directly: the
      // background send issues no ledger write or turn-boundary call at all.
      //
      // 日本語
      // isSessionTurn を付けないバックグラウンド送信に回復した主モデルが応答しても、
      // ターンのキーを切り替えたり、通常のターンの利用済みの印を消したりしてはいけません。
      // この送信自体が判定から外れたことに加え、書き込み側を直接確認します。
      // バックグラウンド送信は、可用性の記録の更新もターンの境界処理の呼び出しも一切行いません。
      const ledgerWrites = [
        vi.spyOn(service, 'markRetryOncePerTurn'),
        vi.spyOn(service, 'consumeStickyAttempt'),
        vi.spyOn(service, 'markHealthy'),
        vi.spyOn(service, 'markTerminal'),
        vi.spyOn(service, 'resetTurn'),
        vi.spyOn(service, 'beginTurn'),
      ];
      const events = await sendCollect('test', 'forked_query');
      expect(hasChunkText(events, 'primary ok')).toBe(true);
      for (const write of ledgerWrites) {
        expect(write).not.toHaveBeenCalled();
      }
      expect(service.snapshot('fallback-a@test0001')).toEqual({
        available: false,
        reason: 'retry_once_per_turn',
      });
    });

    it('an explicit Retry served by the primary still re-probes consumed fallbacks', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      // Primary: 429 on request 1, recovered on the Retry, 429 again on request 3.
      //
      // 日本語
      // 主モデルはリクエスト 1 で 429 を返し、明示的な再試行で回復して、リクエスト 3 で再び 429 を返します。
      streamMock()
        .mockRejectedValueOnce(capacityError)
        .mockResolvedValueOnce(textStream('primary ok'))
        .mockRejectedValueOnce(capacityError);
      fallbackA.mockRejectedValue(capacityError);
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      // Request 1: fallback-a exhausts and is consumed for the turn.
      //
      // 日本語
      // リクエスト 1 で fallback-a が再試行枠を使い切り、このターンの利用済みとして記録されます。
      await sendSessionCollect('test', 'prompt-retry-primary');
      expect(fallbackA).toHaveBeenCalledTimes(1);

      // Request 2 is an explicit Retry that the recovered primary serves. The
      // turn boundary must still reset the ledger even though no fallback runs.
      //
      // 日本語
      // リクエスト 2 は明示的な再試行で、回復した主モデルが応答します。
      // フォールバックを行わなくても、ターンの境界で可用性の記録をリセットする必要があります。
      const retryEvents = await sendSessionCollect(
        'test',
        'prompt-retry-primary',
        true,
      );
      expect(hasChunkText(retryEvents, 'primary ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(1);

      // Request 3 (a continuation, not a Retry) hits a capacity error again:
      // fallback-a was re-probed by the Retry's reset, so it is attempted.
      //
      // 日本語
      // リクエスト 3 は同じ処理の続きで、再び処理容量のエラーになります。
      // 明示的な再試行で記録がリセットされた fallback-a が候補に戻り、試行されます。
      await sendSessionCollect('test', 'prompt-retry-primary');
      expect(fallbackA).toHaveBeenCalledTimes(2);
    });

    it('the gate off keeps the fallback chain stateless even with a service present', async () => {
      const service = new ModelAvailabilityService();
      // Gate OFF, but a real service is injected: the gate must short-circuit
      // before the getter, and the chain must not skip exhausted fallbacks.
      //
      // 日本語
      // 実際のサービスを注入しますが、可用性の判定は無効です。ゲッターを呼ぶ前に判定を打ち切り、
      // フォールバックの連鎖では再試行枠を使い切った候補も飛ばさず試します。
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        false,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      fallbackA.mockRejectedValue(capacityError);
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      await sendSessionCollect('test', 'prompt-gate-off');
      await sendSessionCollect('test', 'prompt-gate-off');

      // With the gate off the exhausted fallback-a is retried on request 2.
      //
      // 日本語
      // 判定が無効なので、リクエスト 2 は再試行枠を使い切った fallback-a を再度試します。
      expect(fallbackA).toHaveBeenCalledTimes(2);
      expect(fallbackB).toHaveBeenCalledTimes(2);
      expect(mockConfig.getModelAvailabilityService).not.toHaveBeenCalled();
    });

    it('skips a fallback that failed after emitting output earlier in the turn', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      // fallback-a emits a chunk, then exhausts its budget on a capacity error.
      //
      // 日本語
      // fallback-a はチャンクを送った後、処理容量のエラーで再試行枠を使い切ります。
      fallbackA.mockResolvedValue(
        streamThenThrow([textChunk('fallback-a partial')], capacityError),
      );
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      // Request 1: fallback-a emits output then fails; the chain stops (no
      // fallback-b) but the ledger must still record fallback-a as consumed.
      //
      // 日本語
      // リクエスト 1 で fallback-a が出力を送った後に失敗し、連鎖はそこで止まって fallback-b を試しません。
      // それでも可用性の記録では fallback-a を利用済みとして扱う必要があります。
      await expect(
        sendSessionCollect('test', 'prompt-output-then-fail'),
      ).rejects.toThrow();
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).not.toHaveBeenCalled();

      // Request 2, same turn: fallback-a is skipped, so fallback-b serves.
      //
      // 日本語
      // 同じターンのリクエスト 2 では fallback-a を飛ばし、fallback-b が応答します。
      const events2 = await sendSessionCollect(
        'test',
        'prompt-output-then-fail',
      );
      expect(hasChunkText(events2, 'fallback-b ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).toHaveBeenCalledTimes(1);
    });

    it('does not record a fallback that failed after output on a non-eligible error', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      const authError = Object.assign(
        new StreamContentError(
          '{"error":{"code":"401","message":"Unauthorized"}}',
        ),
        { status: 401 },
      );
      streamMock().mockRejectedValue(capacityError);
      // fallback-a emits a chunk, then fails on a non-eligible auth error. A
      // fresh generator per call (mockImplementation, not mockResolvedValue) so
      // request 2 genuinely replays the post-output 401 rather than reading an
      // already-drained stream.
      //
      // 日本語
      // fallback-a はチャンクを送った後、フォールバック対象外の認証エラーで失敗します。
      // mockImplementation を使い、呼び出しごとに新しいジェネレーターを作ります。
      // これにより、リクエスト 2 でも出力後に 401 が発生する状況を再現できます。
      // mockResolvedValue では、読み取り済みのストリームを再利用することになります。
      fallbackA.mockImplementation(async () =>
        streamThenThrow([textChunk('fallback-a partial')], authError),
      );
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      // Request 1: fallback-a emits output then fails on auth; the chain stops
      // and the ledger must NOT record fallback-a (auth is not capacity).
      //
      // 日本語
      // リクエスト 1 で fallback-a は出力を送った後、認証エラーで失敗し、連鎖が止まります。
      // 認証エラーは処理容量のエラーではないため、可用性の記録に fallback-a を登録しません。
      await expect(
        sendSessionCollect('test', 'prompt-output-auth'),
      ).rejects.toThrow();
      expect(fallbackA).toHaveBeenCalledTimes(1);

      // Request 2, same turn: fallback-a was not recorded, so it is attempted
      // again rather than skipped. Capture the stream to pin that the fresh
      // generator genuinely replays the post-output chunk — a shared,
      // already-drained stream (mockResolvedValue) would emit nothing here.
      //
      // 日本語
      // 同じターンのリクエスト 2 では利用済みの記録がないので、fallback-a をもう一度試します。
      // 新しいジェネレーターから出力のチャンクが再び届くことを検証できるよう、ストリームを記録します。
      // mockResolvedValue で読み取り済みのストリームを共有すると、
      // この時点では何も出力されません。
      const stream2 = await chat.sendMessageStream(
        'test-model',
        { message: 'test' },
        'prompt-output-auth',
        undefined,
        { isSessionTurn: true },
      );
      const events2: StreamEvent[] = [];
      await expect(
        (async () => {
          for await (const event of stream2) events2.push(event);
        })(),
      ).rejects.toThrow();
      expect(hasChunkText(events2, 'fallback-a partial')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(2);
      expect(fallbackB).not.toHaveBeenCalled();
    });

    it('real HTTP: the ledger skips an exhausted fallback on the next same-turn request', async () => {
      // Real-scenario witness: a real local OpenAI-compatible server answers
      // 429 capacity for the primary and fallback-a and streams a completion
      // for fallback-b. The real OpenAI SDK + fetch path drives the real
      // fallback chain and the real ModelAvailabilityService over real sockets.
      //
      // 日本語
      // 実際の通信経路を確かめます。ローカルの OpenAI 互換サーバーが主モデルと
      // fallback-a には処理容量のエラー 429 を返し、fallback-b には応答を
      // ストリーミングします。本物の OpenAI SDK と fetch がソケット通信を通じて、
      // 実際のフォールバックの連鎖と ModelAvailabilityService を動かします。
      const { preloadRuntimeFetchModule } = await import(
        '../utils/runtimeFetchOptions.js'
      );
      await preloadRuntimeFetchModule();
      const requests: string[] = [];
      const server: Server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const model = (
            JSON.parse(Buffer.concat(chunks).toString()) as { model: string }
          ).model;
          requests.push(model);
          if (model === 'fallback-b') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(
              `data: ${JSON.stringify({
                id: 'chunk-1',
                object: 'chat.completion.chunk',
                model,
                choices: [
                  {
                    index: 0,
                    delta: { role: 'assistant', content: 'real-ok' },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                id: 'chunk-1',
                object: 'chat.completion.chunk',
                model,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: 'Throttling: TPM(1/1)', code: '429' },
            }),
          );
        });
      });
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}/v1`;
      const generatorCliConfig = {
        getCliVersion: () => '0.0.0-test',
        getProxy: () => undefined,
        getSessionId: () => 'test-session-id',
      } as unknown as Config;
      const realGenerator = (model: string): OpenAIContentGenerator => {
        const contentGeneratorConfig: ContentGeneratorConfig = {
          model,
          apiKey: 'test-key',
          baseUrl,
          authType: AuthType.USE_OPENAI,
          maxRetries: 0,
        };
        return new OpenAIContentGenerator(
          contentGeneratorConfig,
          generatorCliConfig,
          new DefaultOpenAICompatibleProvider(
            contentGeneratorConfig,
            generatorCliConfig,
          ),
        );
      };
      try {
        const service = new ModelAvailabilityService();
        vi.mocked(
          mockConfig.isModelAvailabilityTrackingEnabled,
        ).mockReturnValue(true);
        vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
          service,
        );
        // Distinct route identity per fallback model so the ledger discriminates
        // them (the constant default would collapse both onto one key).
        //
        // 日本語
        // 可用性の記録で区別できるように、代替モデルごとに異なるルート識別情報を設定します。
        // 既定の固定値では、どちらも同じキーになります。
        vi.mocked(mockConfig.getModelRouteIdentity).mockImplementation(
          (model?: string) => (model ? `${model}@real` : 'gemini-pro@test0001'),
        );
        vi.mocked(mockConfig.getContentGenerator).mockReturnValue(
          realGenerator('test-model'),
        );
        mockGeneratorConfig({
          model: 'test-model',
          authType: AuthType.USE_OPENAI,
          apiKey: 'test-key',
          baseUrl,
          maxRetries: 0,
        });
        vi.mocked(mockConfig.getModelFallbacks).mockReturnValue([
          'fallback-a',
          'fallback-b',
        ]);
        mockResolver(
          vi.fn().mockImplementation(async (modelId: string) => ({
            contentGenerator: realGenerator(modelId),
            contentGeneratorConfig: {
              model: modelId,
              authType: AuthType.USE_OPENAI,
              apiKey: 'test-key',
              baseUrl,
              maxRetries: 0,
            },
            retryAuthType: AuthType.USE_OPENAI,
            model: modelId,
          })),
        );

        // Request 1: primary 429 -> fallback-a 429 (recorded) -> fallback-b serves.
        //
        // 日本語
        // リクエスト 1 では主モデルが 429 を返し、fallback-a も 429 を返して記録され、fallback-b が応答します。
        const events1 = await sendSessionCollect(
          'test',
          'real-http-ledger-turn',
        );
        expect(hasChunkText(events1, 'real-ok')).toBe(true);
        expect(requests).toContain('fallback-a');

        // Request 2, same turn: the ledger skips the exhausted fallback-a.
        //
        // 日本語
        // 同じターンのリクエスト 2 では、可用性の記録に従い再試行枠を使い切った fallback-a を飛ばします。
        requests.length = 0;
        const events2 = await sendSessionCollect(
          'test',
          'real-http-ledger-turn',
        );
        expect(hasChunkText(events2, 'real-ok')).toBe(true);
        expect(requests).toContain('test-model');
        expect(requests).toContain('fallback-b');
        expect(requests).not.toContain('fallback-a');

        // Request 3, a fresh ledger turn key (the headless runtime Goal run's
        // boundary, R10-4): same base prompt id, but the new ledgerTurnKey
        // resets the consumed mark, so the exhausted fallback-a is re-probed
        // over the real socket instead of staying skipped.
        //
        // 日本語
        // リクエスト 3 では、ヘッドレスランタイムでのゴール実行の境界を表す新規ターンキーを使います（R10-4）。
        // 元のプロンプト ID は同じですが、新しい ledgerTurnKey が
        // 利用済みの印をリセットします。再試行枠を使い切った fallback-a も候補に戻り、
        // 実際のソケットを通じてもう一度試します。
        requests.length = 0;
        const events3 = await collect(
          await chat.sendMessageStream(
            'test-model',
            { message: 'test' },
            'real-http-ledger-turn',
            undefined,
            {
              isSessionTurn: true,
              ledgerTurnKey: 'real-http-ledger-turn/goal/goal-runtime:g1',
            },
          ),
        );
        expect(hasChunkText(events3, 'real-ok')).toBe(true);
        expect(requests).toContain('test-model');
        expect(requests).toContain('fallback-a');
        expect(requests).toContain('fallback-b');
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });

    it('skips by the resolved model id when resolution rewrites the entry', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      // Two configured entries alias the SAME resolved model; a third is
      // healthy. Keying the ledger by the configured id would let the second
      // alias re-probe the exhausted resolved model on the next request, while
      // resolved-id keying skips both aliases. (Within request 1 the second
      // alias is caught by the same-model guard, so the discrimination is the
      // second request, where it is reached with the primary still current.)
      //
      // 日本語
      // 設定内の二つの項目は解決後に同じモデルを指し、三つ目は利用可能です。
      // 設定上の ID を可用性の記録のキーにすると、次のリクエストでは二つ目の別名から
      // 再試行枠を使い切った同じモデルを再度試してしまいます。
      // 解決後の ID をキーにすれば、どちらの別名も飛ばします。
      // リクエスト 1 では二つ目の別名を同一モデルの判定が除きます。
      // 主モデルがまだ現在のモデルであるリクエスト 2 で、この違いを検証します。
      const aliasA = vi.fn();
      const aliasB = vi.fn();
      const healthy = vi.fn();
      wireFallbacks(
        ['alias-a', 'alias-b', 'fallback-c'],
        vi.fn().mockImplementation(async (modelId: string) => {
          if (modelId === 'alias-a') return fallbackRoute('model-x', aliasA);
          if (modelId === 'alias-b') return fallbackRoute('model-x', aliasB);
          return fallbackRoute('fallback-c', healthy);
        }),
      );
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      aliasA.mockRejectedValue(capacityError);
      aliasB.mockRejectedValue(capacityError);
      healthy.mockImplementation(async () => textStream('fallback-c ok'));

      // Request 1: alias-a exhausts model-x; alias-b is the same resolved model
      // (same-model guard); fallback-c serves.
      //
      // 日本語
      // リクエスト 1 では alias-a 経由で model-x の再試行枠を使い切ります。
      // alias-b は同じモデルに解決されるため同一モデルの判定で飛ばし、fallback-c が応答します。
      const events1 = await sendSessionCollect('test', 'prompt-resolved-id');
      expect(hasChunkText(events1, 'fallback-c ok')).toBe(true);
      expect(aliasA).toHaveBeenCalledTimes(1);
      expect(aliasB).toHaveBeenCalledTimes(0);

      // Request 2, same turn: model-x is consumed under its RESOLVED id, so
      // both aliases skip it. Configured-id keying would re-probe via alias-b.
      //
      // 日本語
      // 同じターンのリクエスト 2 では、解決後の ID で model-x が利用済みなので、どちらの別名でも飛ばします。
      // 設定上の ID を使うと、alias-b 経由で再び試行してしまいます。
      const events2 = await sendSessionCollect('test', 'prompt-resolved-id');
      expect(hasChunkText(events2, 'fallback-c ok')).toBe(true);
      expect(aliasA).toHaveBeenCalledTimes(1);
      expect(aliasB).toHaveBeenCalledTimes(0);
      expect(healthy).toHaveBeenCalledTimes(2);
    });

    it('keys the ledger by resolved route so same-model different-route fallbacks keep separate health (P2)', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );
      const openaiShared = vi.fn();
      const bridge = vi.fn();
      const anthropicShared = vi.fn();
      wireFallbacks(
        ['openai-shared', 'bridge', 'anthropic-shared'],
        vi.fn().mockImplementation(async (modelId: string) => {
          if (modelId === 'openai-shared') {
            return fallbackRoute('shared', openaiShared, {
              authType: 'openai',
            });
          }
          if (modelId === 'bridge') {
            return fallbackRoute('bridge', bridge, { authType: 'openai' });
          }
          return fallbackRoute('shared', anthropicShared, {
            authType: 'anthropic',
          });
        }),
      );
      // wireFallbacks keys route identity by model + authType, so the two
      // routes resolving to the same model id ('shared') keep separate health.
      //
      // 日本語
      // wireFallbacks はモデルと authType の組でルートを識別するため、
      // 同じモデル ID shared に解決される二つのルートも、可用性を個別に記録します。
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      openaiShared.mockRejectedValue(capacityError);
      bridge.mockRejectedValue(capacityError);
      anthropicShared.mockImplementation(async () =>
        textStream('anthropic ok'),
      );

      // primary 429 -> openai:shared 429 (recorded) -> bridge 429 (intervening
      // model resets the same-model guard) -> anthropic:shared resolves to the
      // SAME model id 'shared' but a different route. It must be re-probed and
      // serve, not skipped by the openai route's consumed mark.
      //
      // 日本語
      // 主モデルは 429、openai:shared も 429 で利用不可を記録し、間に入る bridge も 429 を返します。
      // bridge によって同一モデルの判定がリセットされ、次に anthropic:shared を試します。
      // 同じモデル ID shared に解決しますが、ルートは別です。
      // openai の利用済みの印では除かれず、試行すると応答します。
      const events = await sendSessionCollect('test', 'prompt-route-key');
      expect(hasChunkText(events, 'anthropic ok')).toBe(true);
      expect(openaiShared).toHaveBeenCalledTimes(1);
      expect(bridge).toHaveBeenCalledTimes(1);
      expect(anthropicShared).toHaveBeenCalledTimes(1);
    });

    it('keeps the ledger turn key stable across a continuation prompt-id rewrite', async () => {
      const service = new ModelAvailabilityService();
      vi.mocked(mockConfig.isModelAvailabilityTrackingEnabled).mockReturnValue(
        true,
      );
      vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
        service,
      );

      const fallbackA = vi.fn();
      const fallbackB = vi.fn();
      wireFallbacks(
        ['fallback-a', 'fallback-b'],
        vi
          .fn()
          .mockImplementation(async (modelId: string) =>
            modelId === 'fallback-a'
              ? fallbackRoute('fallback-a', fallbackA)
              : fallbackRoute('fallback-b', fallbackB),
          ),
      );
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValue(capacityError);
      fallbackA.mockRejectedValue(capacityError);
      fallbackB.mockImplementation(async () => textStream('fallback-b ok'));

      // Request 1 under the turn's base prompt id consumes fallback-a.
      //
      // 日本語
      // ターンの元のプロンプト ID を使うリクエスト 1 で、fallback-a の試行枠を使い切ります。
      await sendSessionCollect('test', 'turn-base');
      expect(fallbackA).toHaveBeenCalledTimes(1);

      // A mid-turn continuation rewrites the prompt id but passes the base
      // ledger key, so it must not reset the turn's consumed marks. Without
      // ledgerTurnKey the suffixed id would rotate the key and re-probe.
      //
      // 日本語
      // ターン途中からの続行ではプロンプト ID を変更しても、元の可用性記録のキーを渡します。
      // このため、ターンの利用済みの印をリセットしてはいけません。
      // ledgerTurnKey がなければ、接尾辞を付けた ID にキーが切り替わり、利用可否を再び確認してしまいます。
      const events2 = await collect(
        await chat.sendMessageStream(
          'test-model',
          { message: 'test' },
          'turn-base_todo_stop_guard_1',
          undefined,
          { isSessionTurn: true, ledgerTurnKey: 'turn-base' },
        ),
      );
      expect(hasChunkText(events2, 'fallback-b ok')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).toHaveBeenCalledTimes(2);
    });

    it('does not try the next fallback after a fallback emits output', async () => {
      const { fallbackA, fallbackB, resolveForModel } = wireTwoFallbacks();
      const capacityError = tpmCapacityError();
      streamMock().mockRejectedValueOnce(capacityError);
      fallbackA.mockResolvedValueOnce(
        streamThenThrow([textChunk('fallback-a partial')], capacityError),
      );
      fallbackB.mockResolvedValueOnce(textStream('fallback-b ok'));

      const { events, caughtError } = await drainCollecting(
        await send('test', 'prompt-fallback-output-then-error'),
      );
      expect(caughtError).toBe(capacityError);

      expect(fallbackEvents(events)).toHaveLength(1);
      expect(hasChunkText(events, 'fallback-a partial')).toBe(true);
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).not.toHaveBeenCalled();
      expect(resolveForModel).not.toHaveBeenCalledWith('fallback-b', {
        failClosed: true,
      });
      const history = chat.getHistory();
      expect(history).toHaveLength(1);
      expect(history[0]!.role).toBe('user');
      expect(
        history.some((entry) =>
          entry.parts?.some((part) => part.text === 'fallback-a partial'),
        ),
      ).toBe(false);
    });

    it('surfaces an abort raised while resolving a fallback model', async () => {
      const abortError = new DOMException('Aborted', 'AbortError');
      const resolveForModel = wireFallbacks(
        ['fallback-a'],
        vi.fn().mockRejectedValueOnce(abortError),
      );
      streamMock().mockRejectedValueOnce(tpmCapacityError());

      const stream = await send('test', 'prompt-fallback-resolve-abort');
      await expect(drain(stream)).rejects.toBe(abortError);

      expect(resolveForModel).toHaveBeenCalledTimes(1);
    });

    it('surfaces an abort raised by a fallback stream without trying later fallbacks', async () => {
      const abortError = new DOMException('Aborted', 'AbortError');
      const { fallbackA, fallbackB, resolveForModel } = wireTwoFallbacks();
      fallbackA.mockRejectedValueOnce(abortError);
      streamMock().mockRejectedValueOnce(tpmCapacityError());

      const stream = await send('test', 'prompt-fallback-stream-abort');
      await expect(drain(stream)).rejects.toBe(abortError);

      expect(resolveForModel).toHaveBeenCalledTimes(1);
      expect(fallbackA).toHaveBeenCalledTimes(1);
      expect(fallbackB).not.toHaveBeenCalled();
    });

    it('retains tool calls and recording when a fallback is cancelled with an ACP reason', async () => {
      const controller = new AbortController();
      const abortError = new DOMException(
        'The operation was aborted.',
        'AbortError',
      );
      const record = vi.fn();
      const chatWithRecording = chatWithRecorder(record);
      streamMock().mockRejectedValueOnce(
        Object.assign(new Error('capacity'), { status: 503 }),
      );
      const fallback = {
        ...mockContentGenerator,
        generateContentStream: vi.fn().mockResolvedValue(
          (async function* () {
            yield modelChunk([
              { text: 'thinking', thought: true },
              fnCall('read_file', { path: 'foo' }, 'call-1'),
            ]);
            controller.abort('qwen:user-cancel');
            throw abortError;
          })(),
        ),
      };
      wireFallbacks(
        ['fallback-a'],
        vi.fn().mockResolvedValue({
          contentGenerator: fallback,
          model: 'fallback-a',
          retryAuthType: AuthType.USE_GEMINI,
        }),
      );
      const stream = await chatWithRecording.sendMessageStream(
        'test-model',
        { message: 'test', config: { abortSignal: controller.signal } },
        'test',
      );
      await expect(drain(stream)).rejects.toBe(abortError);
      expect(chatWithRecording.getHistory()).toEqual([
        expect.objectContaining({ role: 'user' }),
        expect.objectContaining({
          role: 'model',
          parts: expect.arrayContaining([
            expect.objectContaining({
              functionCall: expect.objectContaining({ id: 'call-1' }),
            }),
          ]),
        }),
      ]);
      expect(record).toHaveBeenCalledOnce();
    });

    it('does not fallback on non-eligible primary auth errors', async () => {
      await expectNoFallback(
        Object.assign(
          new StreamContentError(
            '{"error":{"code":"401","message":"Unauthorized"}}',
          ),
          { status: 401 },
        ),
        'prompt-primary-auth-no-fallback',
      );
    });

    it('preserves primary partial tool calls when fallback is skipped after output', async () => {
      vi.useFakeTimers();
      const resolveForModel = wireFallbacks(['test-model']);
      const capacityError = tpmCapacityError();
      const call = fnCall(
        'read_file',
        { path: '/tmp/primary.txt' },
        'call_failed_primary_attempt',
      );
      mockStreamsOnce(streamThenThrow([modelChunk([call])], capacityError));

      const stream = await send('test', 'prompt-skipped-fallback-failure');
      await expect(drain(stream)).rejects.toBe(capacityError);
      await vi.advanceTimersByTimeAsync(0);

      expect(resolveForModel).not.toHaveBeenCalled();
      const history = chat.getHistory();
      expect(history).toHaveLength(2);
      expect(history[0]!.role).toBe('user');
      expect(history[1]!.role).toBe('model');
      expect(history[1]!.parts?.some((part) => part.functionCall)).toBe(true);
    });

    // `socketCut` is the canonical retryable UND_ERR_SOCKET cut; the per-code
    // drift guard and non-retryable shapes stay inline on purpose.
    //
    // 日本語
    // socketCut は再試行できる標準的な UND_ERR_SOCKET の切断を表します。
    // エラーコードごとの回帰を検出するケースと再試行不能のケースは、意図的にテスト内に直接記述します。
    const socketCut = () =>
      Object.assign(new TypeError('terminated'), {
        cause: Object.assign(new Error('other side closed'), {
          code: 'UND_ERR_SOCKET',
        }),
      });

    /** Stream that yields `chunks` and then dies from a socket cut. （chunks を出力してから、ソケット切断で失敗するストリームです。） */
    const cutAfter = (chunks: GenerateContentResponse[]) =>
      streamThenThrow(chunks, socketCut());

    /** Collect all events from `stream`, catching the terminal error. （stream の全イベントを集め、最後のエラーがあれば捕捉します。） */
    async function drainCollecting(stream: AsyncGenerator<StreamEvent>) {
      const events: StreamEvent[] = [];
      let caughtError: unknown;
      try {
        for await (const event of stream) events.push(event);
      } catch (error) {
        caughtError = error;
      }
      return { events, caughtError };
    }

    /** Assert `calls` stream requests and `retries` RETRY events. （ストリームへのリクエストが calls 回、RETRY イベントが retries 回であることを検証します。） */
    function expectAttempts(
      events: StreamEvent[],
      calls: number,
      retries: number,
    ) {
      expectStreamCalls(calls);
      expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(retries);
    }

    /** One retry (two requests) and, when given, a chunk carrying `text`. （再試行は一回で、リクエストは二回です。text を指定した場合は、それを含むチャンクも検証します。） */
    function expectRecovered(events: StreamEvent[], text?: string) {
      expectAttempts(events, 2, 1);
      if (text !== undefined) expect(hasChunkText(events, text)).toBe(true);
    }

    /** Attempt 1 yields `chunks`, throws `error`; the retry streams `text`. （一回目は chunks を出した後に error を投げ、再試行は text をストリーミングします。） */
    async function recoverFrom(
      error: unknown,
      promptId: string,
      text: string,
      chunks: GenerateContentResponse[] = [],
    ) {
      mockStreamsOnce(streamThenThrow(chunks, error), textStream(text));
      return collectStreamWithFakeTimers(await send('test', promptId), 5_000);
    }

    /** `drainCollecting` while advancing fake timers by each of `steps`. （steps の各値に従って偽タイマーを進めながら、drainCollecting でイベントを集めます。） */
    async function drainAdvancing(
      stream: AsyncGenerator<StreamEvent>,
      ...steps: number[]
    ) {
      const collecting = drainCollecting(stream);
      for (const ms of steps) await vi.advanceTimersByTimeAsync(ms);
      return collecting;
    }

    /** Pull the next event while advancing fake timers by `ms`. （偽タイマーを ms ミリ秒進めながら、次のイベントを取得します。） */
    async function nextAfter(stream: AsyncGenerator<StreamEvent>, ms: number) {
      const next = stream.next();
      await vi.advanceTimersByTimeAsync(ms);
      return next;
    }

    /** `send('test', promptId)` carrying an abort signal. （中断用シグナル付きの send('test', promptId) です。） */
    async function sendAbortable(promptId: string) {
      const controller = new AbortController();
      const stream = await chat.sendMessageStream(
        'test-model',
        { message: 'test', config: { abortSignal: controller.signal } },
        promptId,
      );
      return { controller, stream };
    }

    const expectWarned = (message: string, fields: Record<string, unknown>) =>
      expect(mockDebugLoggerWarn).toHaveBeenCalledWith(
        message,
        expect.objectContaining(fields),
      );

    /** A single attempt from `source` rejects with `message`, no retry. （source を使った一回の試行が message で失敗し、再試行しないことを確認します。） */
    async function expectRejectedWithoutRetry(
      source: AsyncGenerator<GenerateContentResponse>,
      promptId: string,
      message: string,
    ) {
      mockStream(source);
      const stream = await send('test', promptId);
      const events: StreamEvent[] = [];
      await expect(async () => {
        for await (const event of stream) events.push(event);
      }).rejects.toThrow(message);
      expectAttempts(events, 1, 0);
    }

    describe('server stream retry', () => {
      const providerError = {
        code: 'server_error',
        message: 'Upstream inference unavailable',
      };

      function convertedError(event: ResponsesSSEEvent): Error {
        try {
          convertResponsesEventToGemini(
            event,
            'test-model',
            new ResponsesStreamState(),
          );
        } catch (error) {
          if (error instanceof Error) return error;
          throw error;
        }
        throw new Error('Expected a Responses stream error');
      }

      const serverError = () =>
        convertedError({ event: 'error', data: { error: providerError } });

      async function* failStream(error: Error, parts: Part[] = []) {
        if (parts.length > 0) {
          yield {
            candidates: [{ content: { parts } }],
          } as GenerateContentResponse;
        }
        throw error;
      }

      /** `first` fails, then a `Recovered` answer; collected under fake timers. （first が失敗した後に Recovered という応答があり、偽タイマーの下でイベントを集めます。） */
      async function recoverAfter(
        first: AsyncGenerator<GenerateContentResponse>,
        promptId: string,
      ) {
        mockStreamsOnce(first, streamOf(stopResponse([{ text: 'Recovered' }])));
        return collectStreamWithFakeTimers(await send('test', promptId));
      }

      const expectRecoveredHistory = () =>
        expect(chat.getHistory()).toEqual([
          userText('test'),
          modelText('Recovered'),
        ]);

      /** Send 'test', advancing `ms` if given; the drain fails with `error`. （test を送信し、ms があればタイマーを進めます。最後まで読み取ろうとすると error で失敗します。） */
      async function failedEvents(error: Error, promptId: string, ms?: number) {
        const stream = await send('test', promptId);
        const { events, caughtError } = await (ms === undefined
          ? drainCollecting(stream)
          : drainAdvancing(stream, ms));
        expect(caughtError).toBe(error);
        return events;
      }

      beforeEach(() => vi.useFakeTimers());

      it.each<{ label: string; event: ResponsesSSEEvent }>([
        { label: 'flat error', event: { event: 'error', data: providerError } },
        {
          label: 'nested error',
          event: { event: 'error', data: { error: providerError } },
        },
        {
          label: 'response.failed',
          event: {
            event: 'response.failed',
            data: { response: { error: providerError } },
          },
        },
      ])('recovers from Responses $label before output', async ({ event }) => {
        const events = await recoverAfter(
          failStream(convertedError(event)),
          'server-retry',
        );
        const calls = streamMock().mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[1]![0].contents).toEqual(calls[0]![0].contents);
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(1);
        expectRecoveredHistory();
        expectWarned('Server stream retry scheduled', {
          statusCode: 500,
          providerCode: 'server_error',
          attempt: 1,
        });
      });

      it('discards thinking-only output before retrying', async () => {
        const events = await recoverAfter(
          failStream(serverError(), [
            { text: 'Abandoned reasoning', thought: true },
          ]),
          'server-thinking-retry',
        );
        expectAttempts(events, 2, 1);
        expectRecoveredHistory();
      });

      it.each([false, true])(
        'bounds retries and preserves the last error (mixed transport: %s)',
        async (mixed) => {
          const finalError = serverError();
          const errors = [
            serverError(),
            mixed ? socketCut() : serverError(),
            finalError,
          ];
          let attempt = 0;
          streamMock().mockImplementation(async () =>
            failStream(
              errors[attempt++] ?? new Error('Unexpected extra attempt'),
            ),
          );
          const events = await failedEvents(
            finalError,
            'server-exhausted',
            10_000,
          );
          expectAttempts(events, 3, 2);
          expectWarned('Server stream retry not taken', {
            retryDecision: 'exhausted',
            attempts: 2,
            maxRetries: 2,
          });
        },
      );

      it.each<{ label: string; parts: Part[] }>([
        { label: 'text', parts: [{ text: 'Visible partial answer' }] },
        {
          label: 'tool call',
          parts: [fnCall('read_file', {}, 'call_server')],
        },
      ])(
        'does not replay or continue after delivered $label',
        async ({ parts }) => {
          const error = serverError();
          streamMock().mockResolvedValueOnce(failStream(error, parts));
          const events = await failedEvents(error, 'server-after-output');
          expectAttempts(events, 1, 0);
        },
      );

      it('does not accept a server error that lands after the answer closed', async () => {
        // The acceptance gate swallows a trailing failure only for the classes
        // that say nothing about the answer (socket cut, traced status-less
        // frame); a 5xx is the server's verdict, so a closed answer must fail.
        // The sibling above can't pin this: without a finish reason the gate
        // declines on that conjunct whatever the allow-list says.
        //
        // 日本語
        // 終了後の障害を無視して受理できるのは、回答の成否を示さない種類だけです。
        // ソケットの切断や、追跡用の ID があり HTTP ステータスのないフレームが該当します。
        // 5xx はサーバーの失敗判定なので、すでに終了した回答でも失敗として扱います。
        // 上の類似テストではこの条件を確認できません。終了理由がない場合は、
        // エラーの種類が許可されていても終了理由の条件で受理しないためです。
        const error = serverError();
        streamMock().mockResolvedValueOnce(
          streamThenThrow([textChunk('a complete answer', 'STOP')], error),
        );
        await failedEvents(error, 'server-after-closed-answer');
        expectStreamCalls(1);
        expect(mockDebugLoggerWarn).not.toHaveBeenCalledWith(
          'Accepting completed answer despite trailing stream failure.',
          expect.anything(),
        );
      });

      it('does not replay when an earlier transport attempt already delivered text', async () => {
        const error = serverError();
        mockStreamsOnce(
          failStream(socketCut(), [{ text: 'Visible partial answer' }]),
          failStream(error),
        );
        const events = await failedEvents(
          error,
          'server-during-continuation',
          10_000,
        );
        expectStreamCalls(2);
        expect(eventsOfType(events, StreamEventType.RETRY)).toEqual([
          {
            type: StreamEventType.RETRY,
            retryDiagnostics: {
              kind: 'transport',
              reason: 'transport-error',
              transportCode: 'UND_ERR_SOCKET',
            },
            isContinuation: true,
          },
        ]);
        expectWarned('Server stream retry not taken', {
          retryDecision: 'skipped_after_content',
        });
      });

      it.each([400, 401, 403])(
        'does not retry a stream error with status %s',
        async (status) => {
          const error = Object.assign(new Error('Rejected request'), {
            status,
          });
          streamMock().mockResolvedValueOnce(failStream(error));
          await failedEvents(error, 'server-client-error');
          expectStreamCalls(1);
        },
      );

      it.each([
        { status: 503, maxRetries: 0, retryErrorCodes: [] },
        { status: 503, maxRetries: 1, retryErrorCodes: [] },
        { status: 500, maxRetries: 1, retryErrorCodes: [500] },
      ])(
        'does not extend the rate-limit budget for $status (maxRetries: $maxRetries)',
        async ({ status, maxRetries, retryErrorCodes }) => {
          mockGeneratorConfig({
            maxRetries,
            retryErrorCodes,
            retryInitialDelayMs: 1,
            retryMaxDelayMs: 1,
          });
          const error = Object.assign(
            new Error('Provider temporarily overloaded'),
            { status },
          );
          streamMock().mockImplementation(async () => failStream(error));
          await failedEvents(error, 'server-rate-limit-exhausted', 10_000);
          expectStreamCalls(maxRetries + 1);
          expect(mockDebugLoggerWarn).not.toHaveBeenCalledWith(
            'Server stream retry scheduled',
            expect.anything(),
          );
        },
      );

      it('does not add retries to a failed HTTP establishment', async () => {
        const error = serverError();
        streamMock().mockRejectedValue(error);
        await failedEvents(error, 'server-connect-error', 10_000);
        expectStreamCalls(1);
      });

      it('stops when cancelled during server-error backoff', async () => {
        streamMock().mockResolvedValueOnce(failStream(serverError()));
        const { controller, stream } = await sendAbortable('server-aborted');
        const collecting = drainCollecting(stream);
        await vi.advanceTimersByTimeAsync(0);
        controller.abort();
        await vi.advanceTimersByTimeAsync(10_000);
        const { caughtError } = await collecting;
        expect(caughtError).toMatchObject({ name: 'AbortError' });
        expectStreamCalls(1);
      });
    });

    it('retries retryable transport stream errors and succeeds on a later attempt', async () => {
      vi.useFakeTimers();
      const text = 'Recovered after transport retry';
      expectRecovered(
        await recoverFrom(socketCut(), 'prompt-transport-retry', text),
        text,
      );
    });

    it('replays after a transport cut without leaking a placeholder prefix', async () => {
      vi.useFakeTimers();
      const events = await recoverFrom(
        socketCut(),
        'prompt-placeholder-prefix-transport-cut',
        'Recovered response',
        [textChunk('(request ')],
      );
      expect(chunkTexts(events)).toEqual(['Recovered response']);
      expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(1);
      expect(chat.getHistory()).toEqual([
        userText('test'),
        modelText('Recovered response'),
      ]);
    });

    /**
     * Every attempt streams `makeStream()`; the cut surfaces after three
     * attempts, logged 'exhausted'. The error is caught, not a deferred
     * `expect().rejects`: it settles only after both retry delays, so awaiting
     * it first deadlocks and not awaiting it trips `vitest/valid-expect`.
     *
     * 日本語
     * 各試行が makeStream() を流し、三回の試行後に切断エラーが表面化し、ログには 'exhausted' と記録します。後回しにした expect().rejects は使わずエラーを直接捕捉します。二回分の再試行の待機が終わるまで処理が完了せず、先に await すると停止し、await を付けないと vitest/valid-expect に違反するためです。
     */
    async function expectTransportExhausted(
      makeStream: () => AsyncGenerator<GenerateContentResponse>,
      promptId: string,
    ) {
      streamMock().mockImplementation(() => Promise.resolve(makeStream()));
      const { events, caughtError } = await drainAdvancing(
        await send('test', promptId),
        0,
        10_000,
      );
      expect(caughtError).toBeInstanceOf(Error);
      expect((caughtError as Error).message).toContain('terminated');
      expectAttempts(events, 3, 2);
      expectWarned('Transport stream retry not taken', {
        retryDecision: 'exhausted',
      });
    }

    it('stops retrying retryable transport stream errors after the retry budget is exhausted', async () => {
      vi.useFakeTimers();
      // Nothing delivered: the log blames exhaustion; 'skipped_after_content'
      // would misattribute "gave up" as "unsafe to recover".
      //
      // 日本語
      // 何も配信していないので、再試行枠を使い切ったことをログで示します。
      // 'skipped_after_content' とすると、再試行を諦めた状態を、復旧できない状態と取り違えます。
      const transportError = socketCut();
      await expectTransportExhausted(
        () => streamThenThrow([], transportError),
        'prompt-transport-retry-exhausted',
      );
    });

    it('attributes budget exhaustion correctly when thinking chunks flowed', async () => {
      vi.useFakeTimers();
      // Every attempt yields a thought: streamYieldedChunk is true, the content
      // flag false. 'exhausted' pins the ternary to the content flag for the
      // dominant #7832 shape: repeated socket cuts mid-thinking.
      //
      // 日本語
      // 全ての試行が思考を返すため、streamYieldedChunk は true、本文のフラグは false になります。
      // ログの 'exhausted' により、三項演算子が本文のフラグを使うことを確認します。
      // #7832 で主に問題となる、思考中にソケット切断が繰り返される場合です。
      await expectTransportExhausted(
        () =>
          cutAfter([modelChunk([{ text: 'Still reasoning…', thought: true }])]),
        'prompt-transport-retry-exhausted-after-thinking',
      );
    });

    /** Attempt 2 resumed from the delivered `prefix` instead of replaying. （二回目の試行では最初から再送せず、配信済みの prefix から続行しました。） */
    function expectContinuedNotReplayed(events: StreamEvent[], prefix: string) {
      expect((requestAt(1).contents as Content[]).at(-2)).toEqual(
        modelText(prefix),
      );
      expect(
        events.filter(
          (event) =>
            event.type === StreamEventType.RETRY && !event.isContinuation,
        ),
      ).toHaveLength(0);
    }

    it('does not replay a transport stream error after yielding a chunk', async () => {
      vi.useFakeTimers();
      // Replay stays closed once output reached callers (it would duplicate);
      // attempt 2 is the continuation path ('transport stream continuation').
      //
      // 日本語
      // 出力が呼び出し元まで届くと、重複するため最初からの再送はできません。
      // 二回目の試行は、接続切断後に続行する経路に入ります（'transport stream continuation'）。
      const prefix = 'Partial response before socket close';
      const events = await recoverFrom(
        socketCut(),
        'prompt-transport-no-replay-after-chunk',
        ' …and the rest.',
        [textChunk(prefix)],
      );
      expectContinuedNotReplayed(events, prefix);
      expect(hasChunkText(events, prefix)).toBe(true);
    });

    it('retries a transport stream error after yielding only thinking chunks', async () => {
      vi.useFakeTimers();
      // Thinking models stream thoughts early, then reason for minutes, when
      // gateways close long-lived SSE (#7832). Replay stays allowed: the
      // partial turn is discarded wholesale, so nothing seen appears twice.
      //
      // 日本語
      // 思考モデルは早期に思考を流し、その後数分間推論します。その間に
      // ゲートウェイが長時間の SSE 接続を閉じることがあります（#7832）。
      // 途中までのターンを丸ごと捨てるため、再送しても表示済みの内容は二重になりません。
      const text = 'Recovered after thinking-phase retry';
      const events = await recoverFrom(
        socketCut(),
        'prompt-transport-retry-after-thinking',
        text,
        [modelChunk([{ text: 'Let me think about this…', thought: true }])],
      );
      expectRecovered(events, text);
      // The log flags that thinking chunks flowed (thinking-phase replays).
      //
      // 日本語
      // 思考のチャンクが流れたことをログが示します。思考段階で再送した場合の記録です。
      expectWarned('Transport stream retry scheduled', {
        retryDecision: 'retry',
        yieldedNonContentChunks: true,
      });
    });

    it('does not replay when visible content followed the thinking chunks', async () => {
      vi.useFakeTimers();
      // The content flag accumulates: once a non-thought part flowed, after any
      // thinking, replay would duplicate visible output. Assert which path
      // fired (continuation), not the request count; anchoring on visible text
      // only also covers thoughts not leaking into the continuation prefix.
      //
      // 日本語
      // 本文のフラグは一度立つと残ります。思考の有無にかかわらず、思考以外の出力が流れた後に
      // 再送すると表示内容が重複します。このテストでは回数より、続行の経路に入ったことを確認します。
      // 表示用のテキストだけを続行の起点にすることも確認し、
      // 思考が続行前のテキストに混ざる問題を検出します。
      const events = await recoverFrom(
        socketCut(),
        'prompt-transport-no-replay-after-thinking-then-content',
        ' …and ends.',
        [
          modelChunk([{ text: 'Reasoning first…', thought: true }]),
          textChunk('Visible answer begins'),
        ],
      );
      expectContinuedNotReplayed(events, 'Visible answer begins');
    });

    it('attributes a blocked replay to delivered content when a function call was cut', async () => {
      // A cut after a functionCall closes both paths (replay would duplicate
      // the call; continuation across a functionCall is excluded). The log must
      // blame delivered content ("unsafe to recover"), not exhaustion.
      //
      // 日本語
      // functionCall の後に切断されると、どちらの経路も使えません。再送すると呼び出しが重複し、
      // functionCall をまたいで続行する場合も対象外です。
      // ログは再試行枠を使い切ったことではなく、配信済みの内容があるため復旧できないことを示します。
      await expectRejectedWithoutRetry(
        cutAfter([
          modelChunk([{ text: 'Choosing a tool…', thought: true }]),
          modelChunk([fnCall('read_file', {})]),
        ]),
        'prompt-transport-no-recovery-after-function-call-cut',
        'terminated',
      );
      expectWarned('Transport stream retry not taken', {
        retryDecision: 'skipped_after_content',
      });
    });

    it('retries a transport stream error after yielding only tool preparation metadata', async () => {
      vi.useFakeTimers();
      const preparationResponse = modelChunk([]);
      setToolCallPreparations(preparationResponse, [
        { callId: 'call-preparing', toolName: 'read_file' },
      ]);
      expectRecovered(
        await recoverFrom(
          socketCut(),
          'prompt-transport-after-preparation',
          'Recovered after preparation',
          [preparationResponse],
        ),
      );
      // No candidate output: the false side of the thinking-phase diagnostic.
      //
      // 日本語
      // 候補から出力がなく、思考段階だったかどうかの診断値が false になります。
      expectWarned('Transport stream retry scheduled', {
        retryDecision: 'retry',
        yieldedNonContentChunks: false,
      });
    });

    describe('transport stream continuation (#7832)', () => {
      const RESUME_INSTRUCTION = 'The connection dropped mid-response';
      const ACCEPTED_LOG =
        'Accepting completed answer despite trailing stream failure.';

      function requestContentsOfCall(index: number): Content[] {
        return requestAt(index).contents as Content[];
      }

      const hasText = (contents: Content[], needle: string) =>
        contents.some((entry) =>
          entry.parts?.some((part) => part.text?.includes(needle)),
        );

      /** A status-less gateway error frame that carries only a request id. （HTTP ステータスがなく、リクエスト ID だけを持つゲートウェイのエラーフレームです。） */
      const statuslessError = () =>
        Object.assign(new Error("'id'"), {
          code: 'KeyError',
          requestID: 'cd7f37f3-d38a-9dec-804f-f70dda5650eb',
        });

      /** Tripwire stream: consumed only if a finished or cut turn is wrongly resumed. （完了または切断されたターンから、誤って続行した場合にだけ読み取られる検出用のストリームです。） */
      const tripwire = () => streamOf(textChunk('fabricated tail', 'STOP'));

      /** A finish chunk with no parts (no candidate content at all). （要素を含まない終了チャンクです。候補の内容は一切ありません。） */
      const bareFinish = () =>
        ({
          candidates: [{ finishReason: 'STOP' }],
        }) as unknown as GenerateContentResponse;

      /** `drainCollecting` under fake timers: advance 0, then `ms`. （偽タイマーの下で drainCollecting を実行し、タイマーを 0、続いて ms ミリ秒進めます。） */
      async function drainTimed(
        stream: AsyncGenerator<StreamEvent>,
        ms: number,
      ) {
        const collecting = drainCollecting(stream);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(ms);
        return collecting;
      }

      const sendTimed = async (
        promptId: string,
        ms = 5_000,
        target: LlmChat = chat,
        message = 'test',
      ) =>
        collectStreamWithFakeTimers(await send(message, promptId, target), ms);

      /** Attempt 1 is cut after `prefix`; attempt 2 ends the answer with `rest`. （一回目は prefix の後に切断され、二回目は rest で回答を完了します。） */
      function cutThenFinish(
        prefix: string,
        rest: string,
        promptId: string,
        target: LlmChat = chat,
        message = 'test',
      ) {
        mockStreamsOnce(
          cutAfter([textChunk(prefix)]),
          streamOf(textChunk(rest, 'STOP')),
        );
        return sendTimed(promptId, 5_000, target, message);
      }

      const sendToolResult = (
        callId: string,
        promptId: string,
        target: LlmChat = chat,
      ) =>
        send(
          [fnResponse('read_file', { output: 'file contents' }, callId)],
          promptId,
          target,
        );

      /** Exactly one RETRY, and it is a continuation. （RETRY は一回だけで、続行を示します。） */
      function expectOneContinuation(events: StreamEvent[]) {
        const retries = eventsOfType(events, StreamEventType.RETRY);
        expect(retries).toHaveLength(1);
        expect(
          retries[0]!.type === StreamEventType.RETRY &&
            retries[0]!.isContinuation,
        ).toBe(true);
      }

      const continuations = (events: StreamEvent[]) =>
        events.filter(
          (event) =>
            event.type === StreamEventType.RETRY && event.isContinuation,
        );

      /** First-part text of every CHUNK event, joined in order. （各 CHUNK イベントの最初の要素のテキストを、出現順に連結します。） */
      const deliveredText = (events: StreamEvent[]) =>
        eventsOfType(events, StreamEventType.CHUNK)
          .map(
            (event) =>
              (event as { value: GenerateContentResponse }).value
                .candidates?.[0]?.content?.parts?.[0]?.text ?? '',
          )
          .join('');

      const expectLastText = (text: string, target: LlmChat = chat) =>
        expect(target.getHistory().at(-1)).toEqual(modelText(text));

      const expectNotAccepted = () =>
        expect(mockDebugLoggerWarn).not.toHaveBeenCalledWith(
          ACCEPTED_LOG,
          expect.anything(),
        );

      /**
       * `--resume`/`--continue` read JSONL `recordAssistantTurn` writes, not
       * `this.history`, and a continuation's parts carry only the remainder:
       * the prefix is folded in once, before either layer is written, so tests
       * assert both agree. Two earlier shapes broke that (record deduped
       * against trimmed `contentText` vs the raw part; merging after append).
       *
       * 日本語
       * --resume と --continue は this.history ではなく、recordAssistantTurn が書く JSONL を読みます。続行の要素は残りの出力だけを含むので、どちらに書き込む前にも、続行前のテキストを一度だけ合流させ、両方の結果が一致することを検証します。以前は、記録の重複除去が生の要素でなく前後の空白を除いた contentText を使ったり、記録後に合流したりすると不一致になりました。
       */
      function recordedText(
        recordAssistantTurn: ReturnType<typeof vi.fn>,
        callIndex = 0,
      ): string | undefined {
        const message = recordAssistantTurn.mock.calls[callIndex]![0]
          .message as Array<{ text?: string }>;
        return message.find((part) => part.text !== undefined)?.text;
      }

      /** `record` ran once, and its first text part is `text`. （record は一回だけ実行され、最初のテキスト要素は text です。） */
      const expectRecordedText = (
        record: ReturnType<typeof vi.fn>,
        text: string | undefined,
      ) => {
        expect(record).toHaveBeenCalledTimes(1);
        expect(recordedText(record)).toBe(text);
      };

      /** The first text part of `target`'s last history entry. （target の履歴の最後の項目にある、最初のテキスト要素です。） */
      const lastText = (target: LlmChat) =>
        target
          .getHistory()
          .at(-1)
          ?.parts?.find((part) => part.text !== undefined)?.text;

      function recording() {
        const record = vi.fn();
        return { record, target: chatWithRecorder(record) };
      }

      /** `cutThenFinish` on a fresh recording chat. （記録器付きの新しいチャットで cutThenFinish を実行します。） */
      async function recordCutThenFinish(
        prefix: string,
        rest: string,
        promptId: string,
      ) {
        const { record, target } = recording();
        await cutThenFinish(prefix, rest, promptId, target);
        return { record, target };
      }

      /** A recording chat plus a controller to cancel its send. （記録器付きのチャットと、送信をキャンセルするためのコントローラーです。） */
      const cancellable = () => ({
        controller: new AbortController(),
        ...recording(),
      });

      const sendAbortable = (
        target: LlmChat,
        controller: AbortController,
        promptId: string,
        message = 'test',
      ) =>
        target.sendMessageStream(
          'test-model',
          { message, config: { abortSignal: controller.signal } },
          promptId,
        );

      /** Rejects with the abort reason once `controller` aborts. （controller で中断すると、その中断理由で処理が失敗します。） */
      const untilAbort = <T>(controller: AbortController) =>
        new Promise<T>((_resolve, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => reject(controller.signal.reason),
            { once: true },
          );
        });

      const expectChunk = async (stream: AsyncGenerator<StreamEvent>) =>
        expect((await stream.next()).value?.type).toBe(StreamEventType.CHUNK);

      const expectContinuationRetry = async (
        stream: AsyncGenerator<StreamEvent>,
      ) =>
        expect((await stream.next()).value).toMatchObject({
          type: StreamEventType.RETRY,
          isContinuation: true,
        });

      /** The resumed attempt's first event (after the retry delay) is a CHUNK. （再試行の待ち時間が過ぎた後、続行した試行の最初のイベントは CHUNK です。） */
      async function expectResumedChunk(stream: AsyncGenerator<StreamEvent>) {
        const resumed = stream.next();
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await resumed).value?.type).toBe(StreamEventType.CHUNK);
      }

      /** User cancel while the consumer is suspended between events. （イベント間で読み取り側が待機している間に、ユーザーがキャンセルします。） */
      async function cancelBetweenEvents(
        controller: AbortController,
        stream: AsyncGenerator<StreamEvent>,
      ) {
        controller.abort('qwen:user-cancel');
        await stream.return(undefined);
      }

      const expectRecordedOnce = (
        record: ReturnType<typeof vi.fn>,
        message: unknown[],
      ) =>
        expect(record).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ message }),
        );

      it('keeps unfinished reasoning when a textless transport continuation is cancelled', async () => {
        vi.useFakeTimers();
        const { controller, record, target } = cancellable();
        mockStreamsOnce(
          cutAfter([textChunk('Delivered prefix.')]),
          streamOf(modelChunk([{ text: 'Still thinking', thought: true }])),
        );
        const stream = await sendAbortable(
          target,
          controller,
          'cancel-transport-thought',
        );
        await expectChunk(stream);
        await expectContinuationRetry(stream);
        await expectResumedChunk(stream);
        await cancelBetweenEvents(controller, stream);
        const parts = [
          { text: 'Still thinking', thought: true },
          { text: 'Delivered prefix.' },
        ];
        expect(target.getHistory().at(-1)?.parts).toEqual(parts);
        expectRecordedOnce(record, parts);
      });

      it.each(['success', 'retry yield', 'resumed output'])(
        'preserves Responses phases across a transport cut and %s',
        fakeTimers(async (outcome: string) => {
          const { controller, record, target } = cancellable();
          const commentary = {
            text: 'Working on the requested answer.',
            responsesMessage: { id: 'msg_c', phase: 'commentary' },
          };
          const final = {
            text: 'The completed final answer.',
            responsesMessage: { id: 'msg_f', phase: 'final_answer' },
          };
          mockStreamsOnce(
            cutAfter([
              modelChunk([{ ...commentary, text: 'Working on ' }]),
              modelChunk([{ ...commentary, text: 'the requested answer.' }]),
            ]),
            streamOf(modelChunk([final], 'STOP')),
          );
          const stream = await sendAbortable(
            target,
            controller,
            'transport-phases',
          );
          if (outcome === 'success') {
            await collectStreamWithFakeTimers(stream, 5_000);
          } else {
            await expectChunk(stream);
            await expectChunk(stream);
            await expectContinuationRetry(stream);
            if (outcome === 'resumed output') await expectResumedChunk(stream);
            await cancelBetweenEvents(controller, stream);
          }
          const parts =
            outcome === 'retry yield' ? [commentary] : [commentary, final];
          const history = JSON.parse(
            JSON.stringify(target.getHistory()),
          ) as Content[];
          expect(history.at(-1)?.parts).toEqual(parts);
          expectRecordedOnce(record, parts);
          if (outcome !== 'retry yield') {
            expect(requestContentsOfCall(1).at(-2)?.parts).toEqual([
              commentary,
            ]);
          }
          expect(
            convertGeminiContentsToResponsesInput({
              model: 'test-model',
              contents: history,
            }).input.filter(
              (item) => item.type === 'message' && item.role === 'assistant',
            ),
          ).toEqual(
            parts.map((part) => ({
              type: 'message',
              role: 'assistant',
              content: part.text,
              phase: part.responsesMessage.phase,
            })),
          );
        }),
      );

      it.each([
        ['retry yield', 1],
        ['retry delay', 1],
        ['stream establishment', 1],
        ['resumed output', 1],
        ['retry yield', 2],
        ['retry delay', 2],
        ['stream establishment', 2],
        ['resumed output', 2],
      ] as const)(
        'persists the prefix when cancelled at %s of continuation %s',
        fakeTimers(async (phase: string, continuation: number) => {
          const { controller, record, target } = cancellable();
          const generate = streamMock();
          generate.mockResolvedValueOnce(cutAfter([textChunk('first half ')]));
          if (continuation === 2) {
            generate.mockResolvedValueOnce(
              cutAfter([textChunk(' half second part ')]),
            );
          }
          let establishing = false;
          generate.mockImplementationOnce(async () => {
            establishing = true;
            if (phase === 'resumed output') {
              return streamOf(textChunk('resumed tail', 'STOP'));
            }
            return untilAbort<AsyncGenerator<GenerateContentResponse>>(
              controller,
            );
          });
          const stream = await sendAbortable(
            target,
            controller,
            'cancel-transport-gap',
            'write answer',
          );
          let retries = 0;
          const delivered: string[] = [];
          while (retries < continuation) {
            const next = stream.next();
            if (retries > 0) await vi.advanceTimersByTimeAsync(5_000);
            const event = await next;
            expect(event.done).toBe(false);
            if (event.done) break;
            if (event.value.type === StreamEventType.RETRY) {
              expect(event.value.isContinuation).toBe(true);
              retries++;
            } else if (event.value.type === StreamEventType.CHUNK) {
              delivered.push(
                (event.value.value.candidates?.[0]?.content?.parts ?? [])
                  .filter((part) => !part.thought)
                  .map((part) => part.text ?? '')
                  .join(''),
              );
            }
          }
          expect(delivered.join('')).toContain('first half ');
          expect(retries).toBe(continuation);
          expect(establishing).toBe(false);
          if (phase === 'retry yield') {
            await cancelBetweenEvents(controller, stream);
          } else if (phase === 'resumed output') {
            const next = stream.next();
            await vi.advanceTimersByTimeAsync(5_000);
            expect(await next).toMatchObject({
              done: false,
              value: { type: StreamEventType.CHUNK },
            });
            await cancelBetweenEvents(controller, stream);
          } else {
            const next = stream.next();
            if (phase === 'stream establishment') {
              await vi.advanceTimersByTimeAsync(5_000);
              expect(establishing).toBe(true);
            }
            controller.abort('qwen:user-cancel');
            await expect(next).rejects.toBe('qwen:user-cancel');
          }
          const text =
            (continuation === 1 ? 'first half ' : 'first half second part ') +
            (phase === 'resumed output' ? 'resumed tail' : '');
          const message = [{ text }];
          expect(target.getHistory()).toEqual([
            userText('write answer'),
            { role: 'model', parts: message },
          ]);
          expect(record).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ model: 'test-model', message }),
          );
          expect(generate).toHaveBeenCalledTimes(
            continuation +
              (phase === 'stream establishment' || phase === 'resumed output'
                ? 1
                : 0),
          );
        }),
      );

      it.each(['waiting', 'compressed notification'] as const)(
        'preserves delivered text when cancelled at reactive compression %s',
        fakeTimers(async (phase: string) => {
          const { controller, record, target } = cancellable();
          let compressing = false;
          vi.spyOn(ChatCompressionService.prototype, 'compress')
            .mockResolvedValueOnce(noop())
            .mockImplementationOnce(async () => {
              compressing = true;
              if (phase === 'waiting') {
                return untilAbort<ReturnType<typeof compressResult>>(
                  controller,
                );
              }
              return compressed(135_000, 40_000, [userText('summary')]);
            });
          mockStreamsOnce(
            cutAfter([textChunk('first half ')]),
            streamThenThrow(
              [textChunk('second half')],
              new StreamContentError(
                'prompt is too long: 135000 tokens > 128000 maximum',
              ),
            ),
          );
          const stream = await sendAbortable(
            target,
            controller,
            'cancel-reactive-compression',
            'write answer',
          );
          await expectChunk(stream);
          await expectContinuationRetry(stream);
          await expectResumedChunk(stream);
          const outcome = stream.next().catch((error) => error);
          await vi.advanceTimersByTimeAsync(0);
          expect(compressing).toBe(true);
          if (phase === 'compressed notification') {
            expect(await outcome).toMatchObject({
              value: { type: StreamEventType.COMPRESSED },
            });
          }
          controller.abort('qwen:user-cancel');
          if (phase === 'waiting')
            expect(await outcome).toBe(controller.signal.reason);
          else await stream.return(undefined);
          const parts = [{ text: 'first half second half' }];
          expect(
            target.getHistory().filter((turn) => turn.role === 'model'),
          ).toEqual([{ role: 'model', parts }]);
          expectRecordedOnce(record, parts);
          expectStreamCalls(2);
        }),
      );

      it.each(['rate limit', 'compression'])(
        'does not restore a discarded prefix when cancelled at a fresh %s retry',
        fakeTimers(async (retry: string) => {
          const { controller, record, target } = cancellable();
          if (retry === 'compression') {
            mockCompressOnce(
              noop(),
              compressed(135_000, 40_000, [userText('summary')]),
            );
          }
          streamMock()
            .mockResolvedValueOnce(cutAfter([textChunk('discarded prefix')]))
            .mockRejectedValueOnce(
              retry === 'rate limit'
                ? Object.assign(new Error('rate limit'), { status: 429 })
                : tooLong(),
            );
          const stream = await sendAbortable(
            target,
            controller,
            'cancel-fresh-retry',
            'write answer',
          );
          await expectChunk(stream);
          await expectContinuationRetry(stream);
          const next = stream.next();
          await vi.advanceTimersByTimeAsync(5_000);
          let result = await next;
          if (result.value?.type === StreamEventType.COMPRESSED) {
            result = await stream.next();
          }
          expect(result.done).toBe(false);
          expect(result.value).toMatchObject({ type: StreamEventType.RETRY });
          if (result.done || result.value.type !== StreamEventType.RETRY) {
            throw new Error('Expected a fresh retry');
          }
          expect(result.value.isContinuation).not.toBe(true);
          result.value.retryInfo?.skipDelay?.();
          await cancelBetweenEvents(controller, stream);
          expect(JSON.stringify(target.getHistory())).not.toContain(
            'discarded prefix',
          );
          expect(record).not.toHaveBeenCalled();
        }),
      );

      it('continues from the delivered text instead of failing the send', async () => {
        vi.useFakeTimers();
        const events = await cutThenFinish(
          '<html><body>',
          '</body></html>',
          'prompt-transport-continuation',
          chat,
          'write a game',
        );
        expectStreamCalls(2);
        // `isContinuation` tells the UI to KEEP the text already on screen;
        // a plain RETRY would make it discard the first half.
        //
        // 日本語
        // isContinuation は、表示中のテキストを残すよう UI に伝えます。
        // 通常の RETRY だけなら、UI は前半を破棄します。
        expectOneContinuation(events);
        // The continuation request shows the model its own output and asks
        // it to resume; it does not re-send the original request alone.
        //
        // 日本語
        // 続行リクエストではモデルに自分の出力を示し、その続きから回答するよう求めます。
        // 元のリクエストだけを単に送り直す処理ではありません。
        const secondRequest = requestContentsOfCall(1);
        expect(secondRequest.at(-2)).toEqual(modelText('<html><body>'));
        const instruction = secondRequest.at(-1)!;
        expect(instruction.role).toBe('user');
        expect(instruction.parts?.[0]?.text).toContain(RESUME_INSTRUCTION);
        expect(instruction.parts?.[0]?.text).toContain(
          '<previous_response_suffix>',
        );
        // Both halves reach the caller, in order and exactly once.
        //
        // 日本語
        // 前半と後半が順番に、それぞれ一度だけ呼び出し元に届きます。
        expect(deliveredText(events)).toBe('<html><body></body></html>');
      });

      it('continues from the delivered text when a status-less upstream error cuts the stream', async () => {
        vi.useFakeTimers();
        // A gateway error frame is no socket cut, but once answer text reached
        // the caller replay would duplicate it, so keep it and ask to resume.
        //
        // 日本語
        // ゲートウェイのエラーフレームはソケット切断とは別ですが、回答のテキストが
        // 呼び出し元に届いてから再送すると重複します。既存のテキストを保持し、その続きからの応答を求めます。
        mockStreamsOnce(
          streamThenThrow([textChunk('<html><body>')], statuslessError()),
          streamOf(textChunk('</body></html>', 'STOP')),
        );
        const events = await sendTimed(
          'prompt-upstream-statusless-continuation',
          5_000,
          chat,
          'write a game',
        );
        expectStreamCalls(2);
        expectOneContinuation(events);
        // In order, exactly once: the invariant the replay gate protects.
        //
        // 日本語
        // 出現順に一度だけ届けることが、再送可否の判定で保つ条件です。
        expect(deliveredText(events)).toBe('<html><body></body></html>');
        // Same fields as the replay log: the reason names the cause; the
        // request id is the only handle a gateway ticket can be filed against.
        //
        // 日本語
        // 再送時のログと同じフィールドを持ちます。理由には原因を記録し、
        // リクエスト ID はゲートウェイの問い合わせを起票する際に使える唯一の手掛かりです。
        expect(mockDebugLoggerWarn).toHaveBeenCalledWith(
          'Transport stream continuation scheduled',
          expect.objectContaining({
            classificationReason: 'upstream-error-without-status',
            providerCode: 'KeyError',
            requestId: 'cd7f37f3-d38a-9dec-804f-f70dda5650eb',
          }),
        );
      });

      /**
       * One attempt, no RETRY, no error, and the completed answer reaches
       * history as a clean end would leave it. No fake timers: nothing
       * retries, so there is no backoff to advance.
       *
       * 日本語
       * 試行は一回で、RETRY もエラーも出ません。完了した回答は正常終了した場合と同じ形で履歴に残ります。再試行がなく待ち時間を進める必要がないため、偽タイマーは使いません。
       */
      async function expectAcceptedAnswer(promptId: string) {
        const { events, caughtError } = await drainCollecting(
          await send('test', promptId),
        );
        expectStreamCalls(1);
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(0);
        expect(caughtError).toBeUndefined();
        expectLastText('a complete answer');
      }

      it('accepts the completed answer when a status-less upstream error lands after the terminal finish reason', async () => {
        // The pipeline keeps pulling past the finish chunk for trailing usage
        // (the SDK's error scan is position-independent), so a gateway failure
        // there throws *after* the answer completed. Failing strands it out of
        // history and JSONL; continuing adds a fabricated tail after a false
        // "connection dropped mid-response" instruction.
        //
        // 日本語
        // パイプラインは終了チャンクの後も使用量を取得します。SDK のエラー検査は
        // チャンクの位置を問わないため、そこでゲートウェイエラーが起きると、
        // 回答が完了してから例外になります。失敗として扱うと、回答が履歴にも
        // JSONL にも残りません。逆に続行すると、実際には応答途中で切断していないのにそう伝えてしまい、
        // 回答の末尾に余計な内容が加わります。
        mockStreamsOnce(
          streamThenThrow(
            [textChunk('a complete answer', 'STOP')],
            statuslessError(),
          ),
          // A wrong resume lands here: a regression shows as a call count.
          //
          // 日本語
          // 誤って続行するとここに到達するため、呼び出し回数でその回帰を検出できます。
          tripwire(),
        );
        await expectAcceptedAnswer('prompt-upstream-statusless-after-finish');
        // The trailing failure stays visible as the acceptance log.
        //
        // 日本語
        // 終了後の障害は、受理時のログに残ります。
        expect(mockDebugLoggerWarn).toHaveBeenCalledWith(
          ACCEPTED_LOG,
          expect.objectContaining({ finishReason: 'STOP' }),
        );
      });

      it('accepts the completed answer when a transport cut lands after the terminal finish reason', async () => {
        // Same post-completion shape via a socket cut: neither fail nor resume.
        //
        // 日本語
        // ソケット切断でも、同じく回答完了後であれば、失敗扱いにも続行にもなりません。
        mockStreamsOnce(
          cutAfter([textChunk('a complete answer', 'STOP')]),
          tripwire(),
        );
        await expectAcceptedAnswer('prompt-transport-cut-after-finish');
      });

      it('propagates a user cancellation that lands after the terminal finish reason', async () => {
        // The gate is for transport cuts and status-less frames in the usage
        // tail; a user cancel is neither and, like the isAbortError rethrows in
        // the model-fallback paths, is never converted into another outcome.
        //
        // 日本語
        // この判定の対象は、末尾の使用量を読む段階での接続切断と、HTTP ステータスのないフレームです。
        // ユーザーによるキャンセルは対象外です。モデルのフォールバック経路の isAbortError と同じく、
        // キャンセルを別の結果に変換せず、エラーを投げ直します。
        const abortError = Object.assign(new Error('Aborted'), {
          name: 'AbortError',
        });
        mockStreamsOnce(
          streamThenThrow([textChunk('a complete answer', 'STOP')], abortError),
        );
        const stream = await send('test', 'prompt-abort-after-finish');
        const { events, caughtError } = await drainCollecting(stream);
        expect(caughtError).toBe(abortError);
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(0);
        // The cancelled turn must not persist as a completed model turn.
        //
        // 日本語
        // キャンセルしたターンを、完了済みのモデルターンとして永続化してはいけません。
        expect(chat.getHistory().at(-1)).toEqual(userText('test'));
        expectNotAccepted();
      });

      it("propagates the pipeline's own InvalidStreamError after the terminal finish reason", async () => {
        vi.useFakeTimers();
        // The pipeline raises PROTOCOL_TAG_LEAK on a post-finish blip it deemed
        // untrustworthy; accepting would persist it and bypass that budget.
        //
        // 日本語
        // パイプラインは、完了後に届いた信頼できない断片に対して PROTOCOL_TAG_LEAK を投げます。
        // 受理すると、その断片を永続化し、不正なストリームの再試行枠を通らなくなります。
        mockStreamsOnce(
          streamThenThrow(
            [textChunk('a complete answer', 'STOP')],
            new InvalidStreamError(
              'Model response continued after a finish reason.',
              'PROTOCOL_TAG_LEAK',
            ),
          ),
          streamOf(textChunk('a clean answer', 'STOP')),
        );
        await sendTimed('prompt-invalid-stream-after-finish');
        expectStreamCalls(2);
        // Rode its invalid-stream budget; not swallowed by the acceptance gate.
        //
        // 日本語
        // 受理の判定はエラーを無視せず、不正ストリーム用の枠で再試行しました。
        expect(mockLogContentRetry).toHaveBeenCalledWith(
          mockConfig,
          expect.objectContaining({
            error_type: 'PROTOCOL_TAG_LEAK',
            model: 'test-model',
          }),
        );
        expectLastText('a clean answer');
        expectNotAccepted();
      });

      it('propagates a throttle only the configured retry codes recognise', async () => {
        vi.useFakeTimers();
        // The gate must classify with the send loop's context: a code only the
        // configured `retryErrorCodes` call throttling (request id, no status)
        // looks like an accepted status-less frame, certifying throttled turns.
        //
        // 日本語
        // 受理の可否は送信ループと同じ情報を使って分類する必要があります。設定の retryErrorCodes だけで
        // スロットリングと判定できるコードで、リクエスト ID がありステータスがない場合、
        // その設定がないと通常のステータスなしフレームに見え、制限されたターンを誤って受理します。
        mockGeneratorConfig({
          authType: AuthType.USE_OPENAI,
          retryErrorCodes: [4999],
        });
        const configuredThrottle = new StreamContentError(
          '{"error":{"code":4999,"message":"custom throttle","request_id":"req-configured-throttle"}}',
        );
        mockStreamsOnce(
          streamThenThrow(
            [textChunk('a complete answer', 'STOP')],
            configuredThrottle,
          ),
          streamOf(textChunk('answer after the throttle retry', 'STOP')),
        );
        const events = await sendTimed(
          'prompt-configured-throttle-after-finish',
          120_000,
        );
        expectStreamCalls(2);
        // Rode the rate-limit retry that owns it; not swallowed by the gate.
        //
        // 日本語
        // 受理判定でエラーを無視せず、担当するレート制限の分岐で再試行しました。
        expect(hasRetry(events)).toBe(true);
        expectNotAccepted();
      });

      /**
       * Tool-result send: attempt 1's prose is cut, attempt 2 closes quiet
       * (thought + STOP) and then takes `trailing` if given, attempt 3 answers.
       *
       * 日本語
       * ツール結果を送信します。一回目は本文の途中で切断され、二回目は思考と STOP だけで進展なく終了します。trailing を指定した場合はその後で失敗し、三回目が応答します。
       */
      async function quietToolResultClose(
        callId: string,
        promptId: string,
        target: LlmChat,
        trailing?: Error,
      ) {
        const quiet = [
          modelChunk([{ text: 'Reconsidering.', thought: true }], 'STOP'),
        ];
        mockStreamsOnce(
          cutAfter([textChunk('Let me read that file. ')]),
          trailing ? streamThenThrow(quiet, trailing) : streamOf(...quiet),
          streamOf(textChunk('the recovered answer', 'STOP')),
        );
        return drainTimed(
          await sendToolResult(callId, promptId, target),
          60_000,
        );
      }

      it('retries a quiet tool-result close rather than persisting the delivered prefix', async () => {
        vi.useFakeTimers();
        // No-error arm: a thought-only close made no visible progress (#7039
        // owns it), rides the invalid-stream retry to attempt 3, and that fresh
        // restart (this policy, not the gate) discards attempt 1's prose. The
        // with-error sibling is why the progress term is turn-scoped: a
        // trailing frame once left this shape to no arm, killing a turn that
        // recovers without it.
        //
        // 日本語
        // 終了後にエラーがないケースです。思考だけの終了は表示上の進展がなく（#7039）、
        // 不正ストリームの再試行で三回目に進みます。最初からの再試行を選ぶこの方針により、
        // 一回目の本文は破棄されます。終了時の受理判定が破棄するわけではありません。
        // エラーがある類似ケースが、進展をターン単位で見る理由です。
        // 以前は末尾のフレームにエラーがあるとどの復旧経路にも入らず、
        // そのエラーがなければ復旧できるターンまで失敗していました。
        const { record, target } = recording();
        const { caughtError } = await quietToolResultClose(
          'call_quiet_tool_result_close',
          'prompt-quiet-tool-result-close-no-trailing-error',
          target,
        );
        expect(caughtError).toBeUndefined();
        expectStreamCalls(3);
        // The answer is the retry's; the prefix the caller watched stream is
        // in neither durable layer, with no error involved.
        //
        // 日本語
        // 残る回答は再試行のものです。呼び出し元が見た最初のテキストは、
        // エラーがなくても二つの永続化先のどちらにも残りません。
        expectRecordedText(record, 'the recovered answer');
        expect(JSON.stringify(target.getHistory())).not.toContain(
          'Let me read that file.',
        );
      });

      it.each([
        { label: 'status-less frame', trailing: statuslessError },
        { label: 'socket cut', trailing: () => socketCut() },
      ] as const)(
        'continues past a trailing $label on a quiet tool-result close',
        fakeTimers(async ({ trailing }: { trailing: () => Error }) => {
          // R17-1: the quiet close takes a trailing failure in the usage tail.
          // The continuation arm owns it (the closed-finish veto needs output
          // of the attempt's own), so the prefix folds into the resumed answer.
          // The gate must decline on its attempt-local progress term: accepting
          // nulls the error, NO_TOOL_RESULT_PROGRESS throws, and the fresh
          // restart (resetTransportContinuation) loses the prose from both
          // layers. Both admitted classes take that conjunct: each is pinned.
          //
          // 日本語
          // R17-1 では進展のない終了の後、末尾の使用量を読む段階で失敗します。
          // 試行自身が出力していないため、終了による続行拒否の条件を満たさず、続行の経路で処理します。
          // その結果、続行前のテキストを再開した回答に組み込みます。
          // 受理判定はこの試行だけの進展を確認し、受理を見送る必要があります。受理してエラーを消すと
          // NO_TOOL_RESULT_PROGRESS が投げられ、最初からやり直す処理
          // （resetTransportContinuation）が両方の保存先から本文を失わせます。
          // この条件は受理できる二種類のエラーの両方に適用します。それぞれをテストで検証します。
          const { record, target } = recording();
          const { events, caughtError } = await quietToolResultClose(
            'call_quiet_close_with_frame',
            'prompt-quiet-tool-result-close-with-trailing-failure',
            target,
            trailing(),
          );
          expect(caughtError).toBeUndefined();
          expectStreamCalls(3);
          // Continuations, not fresh restarts: that is what keeps the prefix.
          //
          // 日本語
          // 最初からやり直さずに続行するので、前に出力したテキストが残ります。
          const retries = eventsOfType(events, StreamEventType.RETRY);
          expect(retries).toHaveLength(2);
          expect(
            retries.every(
              (event) =>
                event.type === StreamEventType.RETRY && event.isContinuation,
            ),
          ).toBe(true);
          // Prose folded in both layers; the failure is not a completion.
          //
          // 日本語
          // 本文を履歴と記録の両方に合流しました。失敗時点で完了として扱ってはいません。
          expectRecordedText(
            record,
            'Let me read that file. the recovered answer',
          );
          expectNotAccepted();
        }),
      );

      it('does not schedule a continuation over a closed finish reason on a tool-result send', async () => {
        vi.useFakeTimers();
        // With a user[functionResponse] tail every attempt defers finishReason
        // off each yielded chunk and a failed attempt never re-emits it, so the
        // veto must read what processStreamResponse observed.
        //
        // 日本語
        // 末尾が user[functionResponse] なら、各試行のチャンクから finishReason を外して後回しにします。
        // 失敗した試行はそれを再び出さないため、続行を拒否するかどうかは
        // processStreamResponse が観測した値で判定します。
        chat.setHistory([
          userText('read the file'),
          content(
            'model',
            fnCall('read_file', { path: '/tmp/x' }, 'call_read_file'),
          ),
        ]);
        // A 5xx is outside the gate's allow-list, so this veto is the operative
        // cause (a socket cut or traced status-less frame here is accepted by
        // the gate and #7039 retries the quiet close: the two siblings above).
        //
        // 日本語
        // 5xx は受理できる種類の一覧にないため、ここで実際に効くのは終了による続行拒否です。
        // ソケット切断や追跡用の ID が付いたステータスなしフレームであれば受理判定を通り、
        // #7039 の処理で進展のない終了を再試行します。上の二つの類似テストがその例です。
        const serverError = Object.assign(
          new Error('Upstream inference unavailable'),
          { status: 500, code: 'server_error' },
        );
        mockStreamsOnce(
          // Attempt 1 delivers prose and is cut, arming a continuation.
          //
          // 日本語
          // 一回目は本文を配信してから途切れるので、続行を有効にします。
          streamThenThrow(
            [textChunk('Let me read that file. ')],
            statuslessError(),
          ),
          // Attempt 2: own text + STOP, then a 5xx in the usage tail.
          //
          // 日本語
          // 二回目は独自のテキストを配信して STOP で終わり、末尾の使用量で 5xx が発生します。
          streamThenThrow(
            [textChunk('The file is empty.', 'STOP')],
            serverError,
          ),
          // Consumed only by a wrongly scheduled third attempt.
          //
          // 日本語
          // 誤って三回目の試行を設定した場合にだけ読み取られます。
          tripwire(),
        );
        const stream = await chat.sendMessageStream(
          'test-model',
          {
            message: fnResponse(
              'read_file',
              { output: 'file contents' },
              'call_read_file',
            ),
          },
          'prompt-upstream-statusless-tool-result-closed-finish',
        );
        const { caughtError } = await drainTimed(stream, 10_000);
        expectStreamCalls(2);
        expect(caughtError).toBeInstanceOf(Error);
        expect(JSON.stringify(chat.getHistory())).not.toContain(
          'fabricated tail',
        );
        // The log names the closed finish only if the veto saw it: here only
        // via the observed-close mirror (the deferral strips it off chunks).
        //
        // 日本語
        // 続行拒否の判定で終了を確認できたときだけ、ログに終了理由が出ます。
        // ここでは後回しにしてチャンクから外したため、観測した終了理由を控えた値から読みます。
        expect(mockDebugLoggerWarn).toHaveBeenCalledWith(
          'Server stream retry not taken',
          expect.objectContaining({
            retryDecision: 'skipped_terminal_finish_reason',
          }),
        );
      });

      it("does not let a previous send's closed finish reason veto a later send's continuation", async () => {
        vi.useFakeTimers();
        // Observed-close is per-attempt state reset beside `lastFinishReason`:
        // an earlier completed send must not leak its reason into this one.
        //
        // 日本語
        // 観測した終了理由は試行ごとに保持し、lastFinishReason と一緒にリセットします。
        // 以前完了した送信の理由が今回に混ざってはいけません。
        mockStreamsOnce(streamOf(textChunk('first answer', 'STOP')));
        await sendDrain('first', 'prompt-observed-close-isolation-1');
        const events = await cutThenFinish(
          'second partial ',
          'completed',
          'prompt-observed-close-isolation-2',
          chat,
          'second',
        );
        expectStreamCalls(3);
        expectOneContinuation(events);
        expectLastText('second partial completed');
      });

      it('continues when the cut follows a finish reason that carries no completeness information', async () => {
        vi.useFakeTimers();
        // Unrecognised wire values map to FINISH_REASON_UNSPECIFIED, a truthy
        // "could not tell", not terminal; treating it as closed would refuse
        // the very continuation this arm exists for.
        //
        // 日本語
        // 認識できない通信上の値は FINISH_REASON_UNSPECIFIED に変換されます。
        // 真と評価される値ですが、意味は判定不能で、終了を表しません。
        // 終了と見なすと、この分岐が扱うべき続行を拒否してしまいます。
        mockStreamsOnce(
          streamThenThrow(
            [textChunk('partial answer', 'FINISH_REASON_UNSPECIFIED')],
            statuslessError(),
          ),
          streamOf(textChunk(' and the rest', 'STOP')),
        );
        const events = await sendTimed(
          'prompt-upstream-statusless-unmapped-finish',
        );
        expectStreamCalls(2);
        expectOneContinuation(events);
        expectLastText('partial answer and the rest');
      });

      it('continues a MAX_TOKENS-truncated answer after a stream cut', async () => {
        vi.useFakeTimers();
        // The carve-out's own witness: MAX_TOKENS truncation, then a gateway
        // idle cut. The reason must ride the *pre-error* chunk:
        // `lastFinishReason` resets per attempt; only the failing one feeds it.
        //
        // 日本語
        // 例外扱いを直接検証します。MAX_TOKENS で出力が途中までになり、その後ゲートウェイの
        // アイドルタイムアウトで切断されます。エラーより前のチャンクに終了理由を載せる必要があります。
        // lastFinishReason は試行ごとにリセットし、失敗したその試行の値だけを参照します。
        mockStreamsOnce(
          cutAfter([textChunk('partial answer', 'MAX_TOKENS')]),
          streamOf(textChunk(' completed', 'STOP')),
        );
        const events = await sendTimed(
          'prompt-transport-continuation-max-tokens',
        );
        expectStreamCalls(2);
        expectOneContinuation(events);
        expect(deliveredText(events)).toBe('partial answer completed');
        expectLastText('partial answer completed');
      });

      it('attributes a refused continuation to the terminal finish reason', async () => {
        // The finish chunk arrived, so recovery is refused because the answer
        // closed, not because content reached the caller; the log must name
        // that cause, or a gateway ticket points at the wrong gate.
        //
        // 日本語
        // 終了チャンクが届いたので、復旧しない理由は回答が終了したことです。
        // 先に内容が呼び出し元へ届いたことが理由ではありません。この区別をログに出さないと、
        // ゲートウェイへの問い合わせで、別の判定に原因があると誤解します。
        const toolChunk = modelChunk(
          [fnCall('read_file', { path: '/tmp/a.txt' }, 'call_1')],
          'STOP',
        );
        mockStream(cutAfter([textChunk('delivered half '), toolChunk]));
        const stream = await send(
          'test',
          'prompt-transport-not-taken-terminal-finish',
        );
        await expect(drain(stream)).rejects.toThrow('terminated');
        expect(mockDebugLoggerWarn).toHaveBeenCalledWith(
          'Transport stream retry not taken',
          expect.objectContaining({
            retryDecision: 'skipped_terminal_finish_reason',
          }),
        );
      });

      it('stitches the delivered text into durable history', async () => {
        vi.useFakeTimers();
        // Unmerged, history keeps only the continuation half: later turns,
        // /compress and --resume see an answer starting mid-document.
        //
        // 日本語
        // 結合しなければ履歴に続行部分しか残らず、後のターン、/compress、--resume には
        // 文書の途中から始まる回答が見えます。
        await cutThenFinish(
          'first half ',
          'second half',
          'prompt-transport-continuation-history',
        );
        const history = chat.getHistory();
        expect(history.at(-1)).toEqual(modelText('first half second half'));
        // The resume instruction is request-only, never history as user text.
        //
        // 日本語
        // 続行を指示する文はリクエスト専用で、ユーザーのテキストとして履歴に残しません。
        expect(hasText(history, RESUME_INSTRUCTION)).toBe(false);
      });

      it('records the delivered prefix with the resumed remainder in one turn', async () => {
        vi.useFakeTimers();
        const { record, target } = await recordCutThenFinish(
          'first half ',
          'second half',
          'prompt-transport-continuation-record',
        );
        // One turn in, one turn on disk, agreeing with in-memory history.
        //
        // 日本語
        // 一ターンを入力し、ディスクにも一ターンを保存します。保存内容はメモリ上の履歴に一致します。
        expectRecordedText(record, 'first half second half');
        expectLastText('first half second half', target);
      });

      it('merges a whitespace-leading remainder identically in both layers', async () => {
        vi.useFakeTimers();
        // R1-1: the record deduped against trimmed `contentText` while
        // history merged the raw part, so a token-boundary cut fused "The
        // result is" + " 42." into "The result is42." in the transcript only.
        //
        // 日本語
        // R1-1 では、記録の重複除去は前後の空白を除いた contentText を使い、
        // 履歴には生の要素を結合していました。このため、トークンの境界で切れた "The result is" と
        // " 42." を結合すると、会話記録にだけ "The result is42." が残りました。
        const { record, target } = await recordCutThenFinish(
          'The result is',
          ' 42.',
          'prompt-transport-continuation-record-boundary',
        );
        expectRecordedText(record, 'The result is 42.');
        expectLastText('The result is 42.', target);
      });

      it('keeps a whitespace-boundary overlap dedup consistent across layers', async () => {
        vi.useFakeTimers();
        // The dedup-divergence half of R1-1: " total" is a 6-byte overlap
        // only while untrimmed, so trimming lost the dedup and recorded
        // "The grand totaltotal sum is 9.".
        //
        // 日本語
        // R1-1 のうち重複判定の差を検証します。" total" の重複範囲は、空白を残したときだけ 6 バイトです。
        // 空白を除くと重複を取り除けず、
        // "The grand totaltotal sum is 9." と記録していました。
        const { record, target } = await recordCutThenFinish(
          'The grand total',
          ' total sum is 9.',
          'prompt-transport-continuation-record-boundary-overlap',
        );
        // Whatever the dedup decides, both layers must decide it the same.
        //
        // 日本語
        // 重複除去の結果がどうなっても、履歴と記録の両方で同じ結果にする必要があります。
        expectRecordedText(record, lastText(target));
        expect(recordedText(record)).not.toContain('totaltotal');
      });

      it('agrees across layers when the consumer aborts at the deferred finish chunk', async () => {
        vi.useFakeTimers();
        // R2-2: on a tool-result continuation the finishReason is re-emitted as
        // a synthetic chunk AFTER the history push, where `Turn.run` returns on
        // Esc. Merging in the outer send loop left a merged record against a
        // remainder-only history there; append-only JSONL never reconciles it.
        //
        // 日本語
        // R2-2 では、ツール結果から続行すると finishReason を仮のチャンクとして
        // 履歴への追加後に送り直します。Turn.run はここで Esc を受けて戻ることがあります。
        // 外側の送信ループで結合していたときは、この時点で記録には結合後の回答があり、
        // 履歴には続行部分しかありませんでした。追記専用の JSONL では後から一致させられません。
        const { record, target } = recording();
        mockStreamsOnce(
          cutAfter([textChunk('Analysis: the file ')]),
          streamOf(textChunk('contains the bug.', 'STOP')),
        );
        const stream = await sendToolResult(
          'call_deferred_window',
          'prompt-transport-continuation-record-deferred-abort',
          target,
        );
        const collecting = (async () => {
          for await (const event of stream) {
            // Only the synthetic deferred chunk keeps its finishReason.
            //
            // 日本語
            // 後回しにした仮のチャンクにだけ、finishReason が残ります。
            if (
              event.type === StreamEventType.CHUNK &&
              event.value.candidates?.[0]?.finishReason
            ) {
              break;
            }
          }
        })();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(5_000);
        await collecting;
        const historyText = lastText(target);
        expectRecordedText(record, 'Analysis: the file contains the bug.');
        // Record and history must agree even though the send was abandoned.
        //
        // 日本語
        // 送信を途中で放棄しても、記録と履歴は一致する必要があります。
        expect(historyText).toBe(recordedText(record));
      });

      it('preserves finishMessage on the deferred tool-result finish chunk', async () => {
        vi.useFakeTimers();
        chat.setHistory([
          userText('read the file'),
          content(
            'model',
            fnCall('read_file', { path: '/tmp/x' }, 'call_refusal'),
          ),
        ]);
        mockStreamsOnce(
          streamOf(textChunk('Request refused.'), {
            candidates: [
              {
                finishReason: FinishReason.SAFETY,
                finishMessage:
                  'Response refused due to cyber-related safety policy.',
              },
            ],
          } as GenerateContentResponse),
        );

        const events = await collectStreamWithFakeTimers(
          await sendToolResult(
            'call_refusal',
            'prompt-deferred-finish-message',
          ),
          10_000,
        );
        const finish = events
          .filter((event) => event.type === StreamEventType.CHUNK)
          .map(
            (event) =>
              (event as { value: GenerateContentResponse }).value
                .candidates?.[0],
          )
          .find((candidate) => candidate?.finishReason);

        expect(finish).toEqual(
          expect.objectContaining({
            finishReason: FinishReason.SAFETY,
            finishMessage:
              'Response refused due to cyber-related safety policy.',
          }),
        );
      });

      /**
       * 'write a game': attempt 1 is cut after 'Here is the game: ', attempt 2
       * yields only `close` and dies from `error`; `rest` (if given) answers.
       *
       * 日本語
       * 'write a game' を送ります。一回目は 'Here is the game: ' に続いて切断し、二回目は close だけを出して error で失敗します。rest を指定した場合は、その内容で応答します。
       */
      async function closeWithoutNewText(
        close: GenerateContentResponse,
        error: Error,
        promptId: string,
        target: LlmChat,
        rest?: string,
      ) {
        mockStreamsOnce(
          cutAfter([textChunk('Here is the game: ')]),
          streamThenThrow([close], error),
          ...(rest ? [streamOf(textChunk(rest, 'STOP'))] : []),
        );
        return drainTimed(await send('write a game', promptId, target), 60_000);
      }

      it('persists the delivered prefix when a continuation closes without new visible text', async () => {
        vi.useFakeTimers();
        // R11-1: the gate measured completeness by this attempt's own
        // `contentText` ('' for a thought-only close) and declined, and no arm
        // owned the failure: replay needs an empty prefix, the mirrored close
        // vetoes continuation, the rate-limit, overflow and invalid-stream arms
        // miss a status-less frame. The prose reached neither history nor
        // JSONL. Without the trailing error the attempt is accepted: the gate's
        // doing.
        //
        // 日本語
        // R11-1 では、受理する側がこの試行自身の contentText で完了を判定していました。
        // 思考だけの終了では空文字のため受理せず、どの復旧経路もこの失敗を処理しませんでした。
        // 再送には続行前のテキストが空であることが必要で、控えた終了理由により続行も拒否しました。
        // レート制限、上限超過、不正ストリームのいずれも、
        // ステータスのないフレームを扱わず、本文は履歴にも
        // JSONL にも残りませんでした。終了後のエラーがなければ、この試行は受理されます。
        // 違いは終了時の受理判定にあります。
        const { record, target } = recording();
        const { caughtError } = await closeWithoutNewText(
          modelChunk(
            [{ text: 'Double-checking the rules.', thought: true }],
            'STOP',
          ),
          statuslessError(),
          'prompt-continuation-closes-without-new-text',
          target,
        );
        expect(caughtError).toBeUndefined();
        // The watched prefix reaches both layers, as a clean close would.
        //
        // 日本語
        // 通常の終了と同じく、表示した続行前のテキストが両方の保存先に届きます。
        expectRecordedText(record, 'Here is the game: ');
        const historyText = target
          .getHistory()
          .at(-1)
          ?.parts?.find(
            (part) => part.text !== undefined && !part.thought,
          )?.text;
        expect(historyText).toBe('Here is the game: ');
        // Nothing was refused: no recovery decision was needed.
        //
        // 日本語
        // 復旧の判定が不要だったため、何も拒否しませんでした。
        expect(mockDebugLoggerWarn).not.toHaveBeenCalledWith(
          'Transport stream retry not taken',
          expect.anything(),
        );
      });

      it('continues when a continuation attempt closes without contributing parts', async () => {
        vi.useFakeTimers();
        // R15-1: asked to resume an answer it thinks complete, a model sends a
        // part-less finish chunk, then dies in the usage tail. The error-path
        // flush now delivers that parked finish (once dropped): `STOP` makes
        // the closed-finish veto refuse while the gate's attempt-local
        // `hasAnyContent` declines, so every arm fell through and the prose was
        // lost. The veto stops a *fabricated tail* on an answer with output;
        // an attempt with no output has nothing to fabricate onto.
        //
        // 日本語
        // R15-1 では、モデルが完了済みと判断した回答からの続行を求められると、
        // 要素のない終了チャンクを送り、末尾の使用量で失敗します。
        // エラー処理は、以前は破棄された保留中の終了チャンクも配信します。STOP によって
        // 終了理由の判定で続行を拒否し、受理側も今回の試行の
        // hasAnyContent が偽のため受理せず、全ての経路が外れて本文が失われました。
        // 終了理由による拒否は、出力のある回答の末尾に余計な内容を作ることを防ぐためです。
        // 出力のない試行には、末尾を加える対象がありません。
        const { record, target } = recording();
        const { caughtError } = await closeWithoutNewText(
          bareFinish(),
          socketCut(),
          'prompt-continuation-closes-with-no-parts',
          target,
          'the completed game',
        );
        expect(caughtError).toBeUndefined();
        expectStreamCalls(3);
        // The turn completes, with the watched prose in both durable layers.
        //
        // 日本語
        // ターンが完了し、表示した本文が二つの永続化先に残ります。
        expectRecordedText(record, 'Here is the game: the completed game');
        expectLastText('Here is the game: the completed game', target);
      });

      it('keeps an attempt that delivered nothing at all off the invalid-stream budget', async () => {
        vi.useFakeTimers();
        // The other side of the R11-1 `hasAnyContent` conjunct (status-less
        // sibling above). Turn-scoped completeness alone would accept this
        // closed attempt; empty-response validation then throws and re-sends
        // the *original* prompt on the invalid-stream budget, losing the
        // prefix. Declining lets the continuation arm keep it in both layers.
        //
        // 日本語
        // R11-1 の hasAnyContent 条件のもう一方を検証します。ステータスのない類似ケースは上にあります。
        // ターン単位で完了を判断するだけだと、この終了済みの試行を受理します。
        // その後、空の応答を検証する処理が例外を投げ、不正ストリーム用の再試行枠を使って
        // 元のプロンプトを送り直すため、続行前のテキストが失われます。
        // 受理を見送れば続行経路に進み、両方の保存先にそのテキストが残ります。
        const { record, target } = recording();
        const { caughtError } = await closeWithoutNewText(
          bareFinish(),
          statuslessError(),
          'prompt-continuation-attempt-delivered-nothing',
          target,
          'the completed game',
        );
        expect(caughtError).toBeUndefined();
        expectStreamCalls(3);
        // Resumed from the prefix, not re-sent from the original prompt.
        //
        // 日本語
        // 元のプロンプトだけを再送せず、先に出力したテキストから再開しました。
        expectRecordedText(record, 'Here is the game: the completed game');
      });

      it('dedupes replayed overlap in the recorded turn too', async () => {
        vi.useFakeTimers();
        const { record } = await recordCutThenFinish(
          'The quick brown fox jumps over',
          'jumps over the lazy dog.',
          'prompt-transport-continuation-record-overlap',
        );
        expectRecordedText(
          record,
          'The quick brown fox jumps over the lazy dog.',
        );
      });

      /** A continuation (after 'doomed fragment ') superseded by a fresh-restart retry. （'doomed fragment ' の後の続行が、最初からやり直す再試行によって置き換わる場合です。） */
      function freshRestartAfterCut(promptId: string, target: LlmChat = chat) {
        mockStreamsOnce(
          cutAfter([textChunk('doomed fragment ')]),
          streamThenThrow(
            [],
            new InvalidStreamError(
              'Model stream ended with empty response text.',
              'NO_RESPONSE_TEXT',
            ),
          ),
          streamOf(textChunk('a clean answer', 'STOP')),
        );
        return sendTimed(promptId, 10_000, target);
      }

      it('records nothing of a continuation a fresh-restart retry discarded', async () => {
        vi.useFakeTimers();
        // The mirror of the merge: superseded text leaves history, so it stays
        // out of the transcript too; recording the prefix when the continuation
        // is *scheduled* would fix `--resume` on success but duplicate it here.
        //
        // 日本語
        // 結合する場合と対になる条件です。置き換えられたテキストは履歴から消え、会話記録にも残しません。
        // 続行を設定した時点で前のテキストを記録すれば、成功時の --resume は復元できますが、
        // このケースではテキストが重複します。
        const { record, target } = recording();
        await freshRestartAfterCut(
          'prompt-transport-continuation-record-superseded',
          target,
        );
        // Three attempts: the continuation was scheduled, then superseded.
        //
        // 日本語
        // 試行は三回です。いったん続行を設定し、その後で別の再試行に切り替えました。
        expectStreamCalls(3);
        expectRecordedText(record, 'a clean answer');
      });

      it('keeps the record remainder-only when the continuation itself is cut after a tool call', async () => {
        vi.useFakeTimers();
        // The one case with the prefix and a deferred partial record both
        // live: a functionCall attempt that dies cannot continue again
        // (`canContinueAfterTransportCut` needs !streamYieldedFunctionCall),
        // so `pendingPartialAssistantRecord` stashes the partial while the
        // prefix stays set. The success-exit merge never runs, so the prefix
        // stays out of BOTH layers; merging unconditionally would desync them.
        //
        // 日本語
        // 続行前のテキストと保留中の途中記録が同時に存在する唯一のケースです。
        // functionCall を含む試行が失敗すると、もう続行できません。
        // canContinueAfterTransportCut が !streamYieldedFunctionCall を要求するためです。
        // pendingPartialAssistantRecord に途中の出力を保持しますが、続行前のテキストも設定されたままです。
        // 成功時の結合が行われないため、続行前のテキストは
        // どちらの保存先にも残りません。無条件に結合すると、両者が食い違います。
        const { record, target } = recording();
        mockStreamsOnce(
          cutAfter([textChunk('delivered half ')]),
          cutAfter([
            modelChunk([
              fnCall(
                'read_file',
                { path: '/tmp/x.txt' },
                'call_after_continuation',
              ),
            ]),
          ]),
        );
        const stream = await send(
          'test',
          'prompt-transport-continuation-record-fc-cut',
          target,
        );
        // This send rejects: attach the assertion before advancing timers (as
        // `expectStreamExhaustion` does); `collectStreamWithFakeTimers` would
        // leave the mid-advance rejection unhandled.
        //
        // 日本語
        // この送信は失敗するため、expectStreamExhaustion と同様に、タイマーを進める前にアサーションを設定します。
        // collectStreamWithFakeTimers を使うと、
        // タイマーを進めている途中の失敗を捕捉できません。
        const settled = (async () =>
          expect(drain(stream)).rejects.toThrow('terminated'))();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(10_000);
        await settled;
        expectStreamCalls(2);
        // No text part at all: the attempt yielded only a functionCall.
        //
        // 日本語
        // 試行から届いたのは functionCall だけで、テキストの要素は一つもありません。
        expectRecordedText(record, undefined);
        // And the durable record still matches what survives in memory.
        //
        // 日本語
        // この場合も、永続化した記録はメモリ上に残った内容と一致します。
        const lastTurn = target.getHistory().at(-1);
        expect(lastTurn?.role).toBe('model');
        expect(
          lastTurn?.parts?.some((part) =>
            part.text?.includes('delivered half'),
          ),
        ).toBe(false);
      });

      it('drops replayed overlap when the model repeats its own tail', async () => {
        vi.useFakeTimers();
        await cutThenFinish(
          'The quick brown fox jumps over',
          'jumps over the lazy dog.',
          'prompt-transport-continuation-overlap',
        );
        expectLastText('The quick brown fox jumps over the lazy dog.');
      });

      it('survives repeated cuts and accumulates every delivered fragment', async () => {
        vi.useFakeTimers();
        mockStreamsOnce(
          cutAfter([textChunk('part one ')]),
          cutAfter([textChunk('part two ')]),
          streamOf(textChunk('part three', 'STOP')),
        );
        const events = await sendTimed(
          'prompt-transport-continuation-repeated',
          10_000,
        );
        expectStreamCalls(3);
        // The third request carries BOTH earlier fragments, not just the last.
        //
        // 日本語
        // 三回目のリクエストは、直前の断片だけでなく先行する二つの断片を両方含みます。
        expect(requestContentsOfCall(2).at(-2)).toEqual(
          modelText('part one part two '),
        );
        expect(continuations(events)).toHaveLength(2);
        expectLastText('part one part two part three');
      });

      it('drops replayed overlap when an intermediate attempt is cut again', async () => {
        vi.useFakeTimers();
        // Both cases above at once: a middle attempt replays the previous tail
        // *and* is cut. Merge-time dedup only checks the final attempt, so the
        // replay would be baked into every later request and history
        // (corrupting /compress, --resume and later turns).
        //
        // 日本語
        // 上の二例が同時に起きます。途中の試行が一つ前の末尾を再出力した後に切断されます。
        // 結合時の重複除去は最終試行しか調べないため、このままでは重複が
        // 後続の全てのリクエストと履歴に組み込まれ、
        // /compress、--resume、その後のターンに不正な内容が残ります。
        mockStreamsOnce(
          cutAfter([textChunk('part one ')]),
          cutAfter([textChunk('part one part two ')]),
          streamOf(textChunk('part three', 'STOP')),
        );
        await sendTimed(
          'prompt-transport-continuation-intermediate-replay',
          10_000,
        );
        // The third request must not carry "part one" twice.
        //
        // 日本語
        // 三回目のリクエストに "part one" が二重に含まれてはいけません。
        expect(requestContentsOfCall(2).at(-2)).toEqual(
          modelText('part one part two '),
        );
        expectLastText('part one part two part three');
      });

      /** Whether every RETRY among `events` is a continuation. （events 内の全ての RETRY が続行であるかを返します。） */
      const allRetriesContinue = (events: StreamEvent[]) =>
        eventsOfType(events, StreamEventType.RETRY).every(
          (event) =>
            (event as { isContinuation?: boolean }).isContinuation === true,
        );

      it('keeps continuing when a later attempt is cut during thinking', async () => {
        vi.useFakeTimers();
        // `streamYieldedContentChunk` is per-attempt, so a cut while thinking
        // looks like nothing was delivered though earlier text is on screen;
        // the replay gate runs first and, unguarded on the accumulated text,
        // emits a plain RETRY that discards output the user was watching.
        //
        // 日本語
        // streamYieldedContentChunk は試行ごとの状態です。以前のテキストが表示中でも、
        // 思考中の切断は何も配信していないように見えます。
        // 先に判定する再送の分岐で蓄積済みのテキストを確認しないと、
        // 通常の RETRY が出て、ユーザーが見ている出力を捨ててしまいます。
        mockStreamsOnce(
          cutAfter([textChunk('part one ')]),
          cutAfter([
            modelChunk([
              { text: 'Now let me check the next part.', thought: true },
            ]),
          ]),
          streamOf(textChunk('part two', 'STOP')),
        );
        const events = await sendTimed(
          'prompt-transport-continuation-thought-only-cut',
          10_000,
        );
        // Each RETRY must continue; a plain one drops "part one " in the UI.
        //
        // 日本語
        // 全ての RETRY が続行を示す必要があります。通常の RETRY では、UI が "part one " を捨てます。
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(2);
        expect(allRetriesContinue(events)).toBe(true);
        // The delivered text anchors the third request, not regenerated.
        //
        // 日本語
        // 三回目のリクエストは、配信済みのテキストを起点に続行します。そのテキストを生成し直しません。
        expect(requestContentsOfCall(2).at(-2)).toEqual(modelText('part one '));
        expectLastText('part one part two');
      });

      it('pins the delivered text after a thought part in the merged turn', async () => {
        vi.useFakeTimers();
        // Covers `textIndex > 0`: the delivered text merges into the *text*
        // part, not spliced at index 0 ahead of the leading thought.
        //
        // 日本語
        // textIndex > 0 を検証します。配信済みのテキストは本文の要素に組み込み、
        // インデックス 0 にある先頭の思考より前には挿入しません。
        mockStreamsOnce(
          cutAfter([textChunk('part one ')]),
          streamOf(
            modelChunk(
              [
                { text: 'still reasoning', thought: true },
                { text: 'part two' },
              ],
              'STOP',
            ),
          ),
        );
        await sendTimed(
          'prompt-transport-continuation-thought-then-text',
          10_000,
        );
        expect(chat.getHistory().at(-1)).toEqual({
          role: 'model',
          parts: [
            { text: 'still reasoning', thought: true },
            { text: 'part one part two' },
          ],
        });
      });

      it('inserts the delivered text when the continuation has no text part', async () => {
        vi.useFakeTimers();
        // Covers `textIndex < 0`: the delivered text becomes its own part. Put
        // AFTER an unsigned trailing thought it would bury that episode before
        // the coalescing-site trailing-only drop (the "fourth call site" in
        // dropDanglingUnsignedTrailingThought's doc), so it is dropped first.
        //
        // 日本語
        // textIndex < 0 を検証します。配信済みのテキストは独立した要素になります。
        // 末尾にある署名なしの思考より後に置くと、その思考が末尾でなくなり、
        // 復旧結果をまとめる箇所の末尾専用の除去処理から見えなくなります。
        // dropDanglingUnsignedTrailingThought の説明で「fourth call site」と呼ぶ箇所なので、先に思考を除きます。
        mockStreamsOnce(
          cutAfter([textChunk('part one ')]),
          streamOf(
            modelChunk([{ text: 'only thinking', thought: true }], 'STOP'),
          ),
        );
        await sendTimed('prompt-transport-continuation-thought-only', 10_000);
        expectLastText('part one ');
      });

      it('propagates once the continuation budget is exhausted', async () => {
        vi.useFakeTimers();
        let call = 0;
        streamMock().mockImplementation(() =>
          Promise.resolve(cutAfter([textChunk(`fragment ${call++} `)])),
        );
        const { caughtError } = await drainTimed(
          await send('test', 'prompt-transport-continuation-exhausted'),
          30_000,
        );
        expect((caughtError as Error).message).toContain('terminated');
        // Initial attempt + maxContinuationRetries continuations, then stop.
        //
        // 日本語
        // 初回の試行と maxContinuationRetries 回の続行を行い、そこで停止します。
        expectStreamCalls(4);
        // Plain-text cuts reach not-taken with content but no functionCall,
        // pinning the log's ternary key to `streamYieldedContentChunk` (keyed
        // on `streamYieldedFunctionCall` it would log 'exhausted').
        //
        // 日本語
        // プレーンテキストの途中で切断されると、本文はあり functionCall はない状態で復旧を見送ります。
        // ログの三項演算子が streamYieldedContentChunk を使うことをここで検証します。
        // streamYieldedFunctionCall で判定すると 'exhausted' と誤って記録します。
        expectWarned('Transport stream retry not taken', {
          retryDecision: 'skipped_after_content',
        });
      });

      describe('inactivity timeout while tool-call arguments are open', () => {
        const toolArgumentStall = (toolName = 'structured_output') =>
          new StreamInactivityTimeoutError(180_000, 280, 190_000, toolName);

        it.each([
          { toolName: 'structured_output', expectedName: 'structured_output' },
          { toolName: 'example HTTP_STATUS/429', expectedName: null },
        ])(
          'replays once, then propagates for $toolName',
          async ({ toolName, expectedName }) => {
            vi.useFakeTimers();
            streamMock().mockImplementation(() =>
              Promise.resolve(streamThenThrow([], toolArgumentStall(toolName))),
            );
            const { caughtError } = await drainTimed(
              await send('test', 'prompt-tool-argument-stall-replay'),
              30_000,
            );
            expect(caughtError).toBeInstanceOf(StreamInactivityTimeoutError);
            expect(caughtError).toMatchObject({
              openToolCallName: expectedName,
            });
            expectStreamCalls(2);
            expectWarned('Transport stream retry not taken', {
              retryDecision: 'tool_argument_stall_exhausted',
            });
          },
        );

        it('propagates a stall whose tool name resembles a context error', async () => {
          vi.useFakeTimers();
          const error = toolArgumentStall('context_length_exceeded');
          const compress = mockCompressOnce(
            noop(),
            compressed(135_000, 40_000, [...summaryAck(), userText('test')]),
          );
          mockStreamsOnce(
            streamThenThrow([], error),
            streamThenThrow([], error),
            streamOf(textChunk('unexpected retry', 'STOP')),
          );

          const { caughtError } = await drainTimed(
            await send('test', 'prompt-tool-argument-stall-context-name'),
            30_000,
          );

          expectStreamCalls(2);
          expect(compress).toHaveBeenCalledOnce();
          expect(caughtError).toBe(error);
        });

        it('keeps an annotated timeout in the transport retry path with model fallback configured', async () => {
          vi.useFakeTimers();
          vi.mocked(mockConfig.getModelFallbacks).mockReturnValue(['backup']);
          const error = Object.assign(toolArgumentStall(), { status: 429 });
          streamMock().mockImplementation(() =>
            Promise.resolve(streamThenThrow([], error)),
          );

          const { caughtError } = await drainTimed(
            await send('test', 'prompt-tool-argument-stall-fallback'),
            30_000,
          );

          expectStreamCalls(2);
          expect(caughtError).toBe(error);
          expect(mockDebugLoggerWarn).toHaveBeenCalledWith(
            expect.stringContaining(
              'Fallback chain skipped: primary error is not fallback-eligible',
            ),
          );
        });

        it('continues once after delivered text, then propagates', async () => {
          vi.useFakeTimers();
          let call = 0;
          streamMock().mockImplementation(() =>
            Promise.resolve(
              streamThenThrow(
                [textChunk(`Writing the segment now ${call++}. `)],
                toolArgumentStall(),
              ),
            ),
          );
          const { events, caughtError } = await drainTimed(
            await send('test', 'prompt-tool-argument-stall-continue'),
            30_000,
          );
          expect(caughtError).toBeInstanceOf(StreamInactivityTimeoutError);
          expectStreamCalls(2);
          expect(continuations(events)).toHaveLength(1);
          expectWarned('Transport stream retry not taken', {
            retryDecision: 'tool_argument_stall_exhausted',
          });
        });
      });

      it('does not continue a cut that delivered a functionCall', async () => {
        // A user turn between a functionCall and its functionResponse is a
        // sequence providers reject; the scheduler's repair path owns it.
        //
        // 日本語
        // functionCall とその functionResponse の間にユーザーターンを置くと、
        // プロバイダーが拒否する順序になります。この場合はスケジューラーが補修します。
        mockStream(
          cutAfter([
            modelChunk([
              { text: 'Let me read that file. ' },
              fnCall('read_file', { path: '/tmp/a.txt' }, 'call_1'),
            ]),
          ]),
        );
        const stream = await send(
          'test',
          'prompt-transport-continuation-functioncall',
        );
        await expect(drain(stream)).rejects.toThrow('terminated');
        expectStreamCalls(1);
      });

      it('does not continue a status-less upstream error that delivered a functionCall', async () => {
        // The gate admits a status-less failure for prose, but a delivered
        // functionCall excludes it as for a socket cut. The Anthropic
        // deferred-batch release relies on this: a closed call released ahead
        // of this error reaches error-path persistence and repair, not a
        // resume of prose whose tool decision the model never saw.
        //
        // 日本語
        // HTTP ステータスのない障害は本文に対して続行を認めますが、
        // functionCall を配信済みなら、ソケット切断の場合と同じく対象外になります。
        // Anthropic の保留バッチの解放はこの条件に依存します。エラーに先立って解放した完了済みの呼び出しは、
        // エラー時の永続化と補修へ進みます。モデルがツールについての判断を見ていない本文から
        // 続行することはありません。
        const upstreamError = statuslessError();
        mockStreamsOnce(
          streamThenThrow(
            [
              textChunk('Let me read that file. '),
              modelChunk([
                fnCall('read_file', { path: '/tmp/a.txt' }, 'call_1'),
              ]),
            ],
            upstreamError,
          ),
          tripwire(),
        );
        const { events, caughtError } = await drainCollecting(
          await send('test', 'prompt-upstream-statusless-functioncall'),
        );
        expectStreamCalls(1);
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(0);
        expect(caughtError).toBe(upstreamError);
        // Persisted on the error path, paired for the scheduler's repair flow.
        //
        // 日本語
        // エラー時の処理で永続化し、スケジューラーが補修する際に呼び出しと結果を対応付けます。
        expect(lastTurnCallsReadFile()).toBe(true);
      });

      /** Chunks opening the `read_file` call `call_1`, then its finish. （read_file の呼び出し call_1 を開くチャンクに、その終了のチャンクが続きます。） */
      const toolCallChunks = () => [
        openaiChunk('chunk-tool-open', {
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              type: 'function',
              function: {
                name: 'read_file',
                arguments: '{"file_path":"a.sql"}',
              },
            },
          ],
        }),
        openaiChunk('chunk-finish', {}, 'tool_calls'),
      ];

      /** A `create` implementation that streams `chunks`, then throws `error` if given. （chunks をストリーミングし、error が指定されていればその後に投げる create の実装です。） */
      const openaiAttempt =
        (chunks: OpenAI.Chat.ChatCompletionChunk[], error?: Error) =>
        async () =>
          (async function* () {
            yield* chunks;
            if (error) throw error;
          })();

      /** Tripwire attempt: consumed only if a cut is wrongly resumed. （切断後に誤って続行した場合にだけ読み取られる、検出用の試行です。） */
      const openaiTripwire = () =>
        openaiAttempt([
          openaiChunk('chunk-tail', { content: 'fabricated tail' }),
          openaiChunk('chunk-tail-finish', {}, 'stop'),
        ]);

      const lastTurnCallsReadFile = () =>
        chat
          .getHistory()
          .at(-1)
          ?.parts?.some((part) => part.functionCall?.name === 'read_file');

      it('delivers a prose-prefixed parked tool-call finish through the real pipeline instead of continuing', async () => {
        vi.useFakeTimers();
        // Over the real OpenAI pipeline the converter emits functionCall parts
        // only on the finish chunk, parked for trailing usage, so the gateway
        // error lands while the call is parked. Prose already shut replay, so
        // withholding the finish strands the call and lets LlmChat fold a
        // fabricated continuation tail into history. Released, the
        // functionCall shuts continuation; error-path persistence and the
        // repair flow take over.
        //
        // 日本語
        // 実際の OpenAI パイプラインで、変換器は functionCall の要素を終了チャンクだけで出力します。
        // 終了チャンクは末尾の使用量を待つ間保留され、その間に
        // ゲートウェイエラーが届きます。本文をすでに配信して再送できないため、
        // 終了チャンクを保留したままだと呼び出しが取り残され、LlmChat が
        // 履歴に余計な続きの出力を追加します。チャンクを解放すれば、
        // functionCall によって続行を止め、エラー時の永続化と
        // 補修に進みます。
        const upstreamError = statuslessError();
        const create = vi
          .fn()
          .mockImplementationOnce(
            openaiAttempt(
              [
                openaiChunk('chunk-prose', {
                  content: 'Let me read that file. ',
                }),
                ...toolCallChunks(),
              ],
              upstreamError,
            ),
          )
          .mockImplementationOnce(openaiTripwire());
        useOpenAIPipeline(create);
        const { events, caughtError } = await drainTimed(
          await send('test', 'prompt-upstream-statusless-parked-toolcall'),
          5_000,
        );
        // One attempt: the functionCall shuts replay and continuation gates.
        //
        // 日本語
        // functionCall によって再送も続行もできないので、試行は一回です。
        expect(create).toHaveBeenCalledTimes(1);
        expect(continuations(events)).toHaveLength(0);
        // The error propagates (no successful continuation) and the call
        // persists on the error path for the scheduler's repair flow.
        //
        // 日本語
        // エラーは伝播して続行は成功せず、呼び出しはエラー時の経路で永続化されます。
        // 後からスケジューラーがこの呼び出しを補修できます。
        expect(caughtError).toBeDefined();
        expect(lastTurnCallsReadFile()).toBe(true);
      });

      it('replays instead of counting a flushed tool call the caller never received', async () => {
        vi.useFakeTimers();
        // R16-2, end-to-end: LlmChat withholds a leading-JSON chunk while its
        // protocol-tag detector blocks, but the pipeline's release decision
        // counts it as delivered. Counting the released functionCall flipped
        // `streamYieldedContentChunk`/`streamYieldedFunctionCall`, shutting
        // the open replay and continuation gates: a recoverable cut killed the
        // turn, leaving an undispatched call for a caller that saw nothing.
        // The merge base (no flush) replayed cleanly.
        //
        // 日本語
        // R16-2 の一連の経路を検証します。LlmChat はプロトコルタグの判定で先頭が JSON のチャンクを
        // 呼び出し元への配信から除きますが、パイプラインの解放判定では
        // 配信済みと数えます。そこで解放した functionCall を数えると、
        // streamYieldedContentChunk と streamYieldedFunctionCall が立ち、
        // 元は可能だった再送や続行が止まり、復旧できる切断でターンが失敗していました。
        // 呼び出し元には何も見えず、未実行の呼び出しだけが残ります。
        // 比較元のコミットでは保留分を送らないため、再送で正常に復旧していました。
        const create = vi
          .fn()
          .mockImplementationOnce(
            openaiAttempt(
              [
                openaiChunk('chunk-json', {
                  content: '{"function_call": {"name": "read_file"}',
                }),
                ...toolCallChunks(),
              ],
              statuslessError(),
            ),
          )
          // Consumed by the replay, which is the point: the turn recovers.
          //
          // 日本語
          // 再送でこの試行の応答を読み取り、ターンが復旧することを確認します。
          .mockImplementationOnce(
            openaiAttempt([
              openaiChunk('chunk-retry-answer', {
                content: 'the answer after replay',
              }),
              openaiChunk('chunk-retry-finish', {}, 'stop'),
            ]),
          );
        useOpenAIPipeline(create);
        const { events, caughtError } = await drainTimed(
          await send('test', 'prompt-flushed-toolcall-not-received'),
          10_000,
        );
        expect(caughtError).toBeUndefined();
        expect(create).toHaveBeenCalledTimes(2);
        // A replay, not a continuation: nothing was delivered to resume from.
        //
        // 日本語
        // 続行の起点となる出力をまだ配信していないので、最初から再送します。
        const retries = eventsOfType(events, StreamEventType.RETRY);
        expect(retries).toHaveLength(1);
        expect(
          retries[0]!.type === StreamEventType.RETRY &&
            retries[0]!.isContinuation,
        ).toBeFalsy();
        expectLastText('the answer after replay');
      });

      it('releases a parked tool-call finish on a continuation attempt instead of continuing again', async () => {
        vi.useFakeTimers();
        // The case above one attempt later: attempt 1's prose was cut, so the
        // accumulated prefix shut replay (a fresh stream's own yields cannot
        // show that). Attempt 2 delivers only reasoning and tool-call
        // preparations before the same error in the usage tail. Unless the
        // turn-scoped continuation marker seeds the pipeline's release flag,
        // the finish stays parked: the model is re-asked to resume prose whose
        // tool decision it never saw until the turn fails with the call lost.
        //
        // 日本語
        // 上のケースの一回後を検証します。一回目の本文は途中で切断され、蓄積したテキストにより
        // 再送を拒否します。新しいストリーム自身の出力だけではこの状態が分かりません。
        // 二回目は推論とツール呼び出しの準備だけを配信した後で、
        // 末尾の使用量を読む段階で同じエラーが起きます。ターン単位の続行マーカーで
        // パイプラインの解放フラグを設定しないと、終了チャンクは保留されたままになります。
        // モデルはツールについての判断を見ていない本文から続行するよう再び求められ、
        // ターンが失敗した時点で呼び出しも失われます。
        const upstreamError = statuslessError();
        const create = vi
          .fn()
          .mockImplementationOnce(
            openaiAttempt(
              [
                openaiChunk('chunk-prose', {
                  content: 'Let me read that file. ',
                }),
              ],
              upstreamError,
            ),
          )
          .mockImplementationOnce(
            openaiAttempt(
              [
                openaiChunk('chunk-reasoning', {
                  reasoning_content: 'Reconsidering the approach. ',
                }),
                ...toolCallChunks(),
              ],
              upstreamError,
            ),
          )
          .mockImplementationOnce(openaiTripwire());
        useOpenAIPipeline(create);
        const stream = await send(
          'test',
          'prompt-upstream-statusless-parked-toolcall-continuation',
        );
        const { events, caughtError } = await drainTimed(stream, 5_000);
        // Two attempts: the prose cut schedules one continuation; the
        // released finish shuts the gate for the second cut.
        //
        // 日本語
        // 試行は二回です。本文の途中で切れたので一回だけ続行し、
        // 二回目は解放した終了チャンクによって、さらに続行する経路が閉じます。
        expect(create).toHaveBeenCalledTimes(2);
        expect(continuations(events)).toHaveLength(1);
        // The error propagates (no successful continuation) and the call
        // persists on the error path for the scheduler's repair flow.
        //
        // 日本語
        // エラーは伝播して続行は成功せず、呼び出しはエラー時の経路で永続化されます。
        // 後からスケジューラーがこの呼び出しを補修できます。
        expect(caughtError).toBeDefined();
        expect(lastTurnCallsReadFile()).toBe(true);
      });

      it('replays rather than continues when only a thought was delivered', async () => {
        vi.useFakeTimers();
        // The reported failure: thinking models emit reasoning within seconds,
        // so gating replay on "any chunk yielded" made it unreachable; a
        // thought has no answer text a replay could duplicate.
        //
        // 日本語
        // 報告された不具合では、思考モデルが数秒で推論を出力するため、
        // 一つでもチャンクを配信したら再送しない判定では、再送できませんでした。
        // 思考には再送で重複する回答のテキストがありません。
        mockStreamsOnce(
          cutAfter([
            modelChunk([{ text: 'Let me plan this out.', thought: true }]),
          ]),
          streamOf(textChunk('the full answer', 'STOP')),
        );
        const events = await sendTimed('prompt-transport-thought-only');
        expectStreamCalls(2);
        // A replay: no resume instruction is injected and the RETRY tells
        // the UI to discard the failed attempt.
        //
        // 日本語
        // 最初から再送します。続行の指示を追加せず、
        // RETRY で失敗した試行の出力を破棄するよう UI に通知します。
        expect(hasText(requestContentsOfCall(1), RESUME_INSTRUCTION)).toBe(
          false,
        );
        expect(
          events.filter(
            (event) =>
              event.type === StreamEventType.RETRY && !event.isContinuation,
          ),
        ).toHaveLength(1);
        expectLastText('the full answer');
      });

      it('replays rather than continues when the delivered text was blank', async () => {
        vi.useFakeTimers();
        const events = await cutThenFinish(
          '   ',
          'real content',
          'prompt-transport-continuation-blank',
        );
        expectStreamCalls(2);
        expect(continuations(events)).toHaveLength(0);
      });

      it('drops a pending continuation when a fresh-restart retry takes over', async () => {
        vi.useFakeTimers();
        // The continuation attempt fails with InvalidStreamError, whose retry
        // re-sends the ORIGINAL request under a plain RETRY (the UI discards
        // the text): the request must drop it too, or the resend asks to
        // continue output the caller no longer has.
        //
        // 日本語
        // 続行の試行は InvalidStreamError で失敗し、通常の RETRY で元のリクエストを
        // 送り直します。UI がテキストを破棄するので、リクエストからも
        // このテキストを取り除きます。残すと、呼び出し元で失われた出力からの続行を
        // 再送時に依頼してしまいます。
        await freshRestartAfterCut('prompt-transport-continuation-superseded');
        expectStreamCalls(3);
        expect(hasText(requestContentsOfCall(2), 'doomed fragment')).toBe(
          false,
        );
        expectLastText('a clean answer');
      });

      it('keeps continuing when a later attempt is cut with nothing yielded', async () => {
        vi.useFakeTimers();
        // The continuation attempt is cut having yielded nothing: the replay
        // branch (first; per-attempt "nothing delivered") must consult the
        // accumulated buffer, or a plain RETRY drops the text to regenerate.
        //
        // 日本語
        // 続行した試行は、何も出力しないまま切断されます。最初に調べる再送分岐は試行単位では
        // 未配信と判断するため、蓄積バッファを確認する必要があります。
        // 確認しないと、通常の RETRY がテキストを捨てて再生成しようとします。
        mockStreamsOnce(
          cutAfter([textChunk('kept half ')]),
          cutAfter([]),
          streamOf(textChunk('a clean answer', 'STOP')),
        );
        const events = await sendTimed(
          'prompt-transport-continuation-empty-later-attempt',
          10_000,
        );
        expectStreamCalls(3);
        // Both RETRYs keep the UI's buffer; a plain one would drop the text.
        //
        // 日本語
        // どちらの RETRY でも UI のバッファを残します。通常の RETRY ではテキストを破棄します。
        expect(allRetriesContinue(events)).toBe(true);
        expect(hasText(requestContentsOfCall(2), RESUME_INSTRUCTION)).toBe(
          true,
        );
        expectLastText('kept half a clean answer');
      });

      /**
       * Cut after 'discarded half ', then the continuation overflows: the
       * recovered request drops the stale prefix and resume instruction.
       *
       * 日本語
       * 'discarded half ' の後で切断し、続行リクエストが上限を超えます。復旧後のリクエストでは古いテキストと続行指示を取り除きます。
       */
      async function expectOverflowDropsContinuation(promptId: string) {
        streamMock()
          .mockResolvedValueOnce(cutAfter([textChunk('discarded half ')]))
          .mockRejectedValueOnce(tooLong())
          .mockResolvedValueOnce(streamOf(textChunk('a clean answer', 'STOP')));
        await sendTimed(promptId, 10_000);
        expectStreamCalls(3);
        const thirdRequest = requestContentsOfCall(2);
        expect(hasText(thirdRequest, 'discarded half')).toBe(false);
        expect(hasText(thirdRequest, RESUME_INSTRUCTION)).toBe(false);
        expectLastText('a clean answer');
      }

      it('drops a pending continuation when reactive compression takes over', async () => {
        vi.useFakeTimers();
        // The third branch emitting a plain RETRY (`suppressNextRetryEvent`).
        // A continuation sends *more* than the original, so it is likeliest to
        // overflow, and compression rebuilds `requestContents` from compacted
        // history, leaving a staged continuation stale twice over.
        //
        // 日本語
        // 通常の RETRY を出す三つ目の分岐は、suppressNextRetryEvent を使います。
        // 続行は元のリクエストより多くの内容を送るため上限を超えやすく、
        // 圧縮は圧縮済みの履歴から requestContents を組み立て直します。
        // 元の続行内容は、上限超過での再試行とリクエストの再構築の両方によって古くなります。
        mockCompressOnce(
          // The pre-send proactive pass; the reactive one is the second call.
          //
          // 日本語
          // 一回目は送信前の圧縮判定で、上限超過後の圧縮は二回目の呼び出しです。
          noop(),
          compressed(135_000, 40_000, [...summaryAck(), userText('test')]),
        );
        await expectOverflowDropsContinuation(
          'prompt-transport-continuation-replaced-by-compression',
        );
      });

      it('drops a pending continuation when Omni media degradation takes over', async () => {
        vi.useFakeTimers();
        Object.assign(mockConfig, {
          getOmniProcessingConfig: () => ({
            limits: { maxTransportPasses: 1 },
          }),
        });
        degradeOmniMediaMock.mockResolvedValue({
          replacedParts: 1,
          degradedResources: 1,
        });
        await expectOverflowDropsContinuation(
          'prompt-transport-continuation-replaced-by-omni',
        );
      });

      // A consumer that retracts delivered output (the Hosted Harness) takes a
      // fresh replay, never a continuation: the replayed request replaces the
      // retracted prefix instead of gluing a possible restart onto it
      // (#13319).
      //
      // 日本語
      // Hosted Harness のように配信済みの出力を取り消す側では、続行せず、
      // 最初から再送した結果で取り消したテキストを置き換えます。
      // 再生成で回答全体が返っても、古いテキストの後ろにつながりません。
      it('replays a delivered-content cut when the consumer retracts delivered output', async () => {
        vi.useFakeTimers();
        mockStreamsOnce(
          cutAfter([textChunk('MIDSTREAM_PARTIAL')]),
          streamOf(textChunk('MIDSTREAM_RECOVERED_AFTER_RETRY', 'STOP')),
        );
        const stream = await chat.sendMessageStream(
          'test-model',
          { message: 'test' },
          'prompt-transport-retract-replay',
          undefined,
          { retractDeliveredOutputOnRetry: true },
        );
        const events = await collectStreamWithFakeTimers(stream, 5_000);
        const retries = eventsOfType(events, StreamEventType.RETRY);
        expect(retries).toEqual([
          {
            type: StreamEventType.RETRY,
            retryDiagnostics: {
              kind: 'transport',
              reason: 'transport-error',
              transportCode: 'UND_ERR_SOCKET',
            },
          },
        ]);
        expectStreamCalls(2);
        // The replay re-sends the original request: no synthetic model/user
        // turns carrying the delivered prefix or the resume instruction.
        //
        // 日本語
        // 元のリクエストをそのまま再送するので、配信済みテキストや続行指示を含む
        // 仮のモデルターンやユーザーターンは追加しません。
        const replayed = requestContentsOfCall(1);
        expect(hasText(replayed, 'MIDSTREAM_PARTIAL')).toBe(false);
        expect(hasText(replayed, RESUME_INSTRUCTION)).toBe(false);
        // The consumer sees both attempts' chunks; dropping the prefix on
        // RETRY is what keeps the transcript clean. History keeps only the
        // replay's answer: the failed attempt's partial turn is popped.
        //
        // 日本語
        // 受信側には両方の試行からチャンクが届きますが、RETRY で以前のテキストを
        // 捨てるため、会話記録に重複は入りません。失敗した試行の途中のターンも
        // 履歴から取り除き、再送の回答だけを残します。
        expect(deliveredText(events)).toBe(
          'MIDSTREAM_PARTIALMIDSTREAM_RECOVERED_AFTER_RETRY',
        );
        expectLastText('MIDSTREAM_RECOVERED_AFTER_RETRY');
        expectWarned('Transport stream retry scheduled', {
          retryDecision: 'retry',
        });
      });

      it('fails a delivered-content cut when the replay budget is spent, never continuing', async () => {
        vi.useFakeTimers();
        mockStreamsOnce(
          cutAfter([textChunk('MIDSTREAM_PARTIAL')]),
          cutAfter([textChunk('MIDSTREAM_PARTIAL')]),
          cutAfter([textChunk('MIDSTREAM_PARTIAL')]),
        );
        const stream = await chat.sendMessageStream(
          'test-model',
          { message: 'test' },
          'prompt-transport-retract-exhausted',
          undefined,
          { retractDeliveredOutputOnRetry: true },
        );
        const collecting = drainCollecting(stream);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(35_000);
        const { events, caughtError } = await collecting;
        expect(caughtError).toBeDefined();
        // Three attempts, two plain replays, and no continuation: the answer
        // never asks the model to resume a prefix the caller retracted.
        //
        // 日本語
        // 試行は三回で、最初からの再送が二回、続行はありません。
        // 呼び出し元が取り消したテキストからの続行をモデルに頼むことはありません。
        expectStreamCalls(3);
        expect(
          events.filter(
            (event) =>
              event.type === StreamEventType.RETRY &&
              event.isContinuation === true,
          ),
        ).toHaveLength(0);
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(2);
      });

      it('replays a cut after thought and functionCall when retractToolCallsOnRetry is set', async () => {
        vi.useFakeTimers();
        const { record, target } = recording();
        mockStreamsOnce(
          cutAfter([
            modelChunk([{ text: 'Choosing a tool…', thought: true }]),
            modelChunk([fnCall('read_file', { path: '/tmp/a.ts' }, 'call_1')]),
          ]),
          streamOf(
            modelChunk(
              [fnCall('read_file', { path: '/tmp/a.ts' }, 'call_2')],
              'STOP',
            ),
          ),
        );
        const stream = await target.sendMessageStream(
          'test-model',
          { message: 'test' },
          'prompt-transport-retract-toolcall-replay',
          undefined,
          { retractToolCallsOnRetry: true },
        );
        const events = await collectStreamWithFakeTimers(stream, 5_000);
        const retries = eventsOfType(events, StreamEventType.RETRY);
        expect(retries).toEqual([
          {
            type: StreamEventType.RETRY,
            retryDiagnostics: {
              kind: 'transport',
              reason: 'transport-error',
              transportCode: 'UND_ERR_SOCKET',
            },
          },
        ]);
        expectStreamCalls(2);
        // Only the recovered tool call survives in history and durable recording.
        //
        // 日本語
        // 復旧後のツール呼び出しだけが履歴と永続化した記録に残ります。
        const modelTurns = target
          .getHistory()
          .filter((entry) => entry.role === 'model');
        expect(modelTurns).toHaveLength(1);
        expect(modelTurns[0].parts).toEqual([
          fnCall('read_file', { path: '/tmp/a.ts' }, 'call_2'),
        ]);
        expect(record).toHaveBeenCalledTimes(1);
        expect(record.mock.calls[0][0].message).toEqual([
          fnCall('read_file', { path: '/tmp/a.ts' }, 'call_2'),
        ]);
        expectWarned('Transport stream retry scheduled', {
          retryDecision: 'retry',
        });
      });

      it('does not replay a cut with visible text plus functionCall under retractToolCallsOnRetry', async () => {
        vi.useFakeTimers();
        mockStream(
          cutAfter([
            textChunk('Let me check that file. '),
            modelChunk([fnCall('read_file', { path: '/tmp/a.ts' }, 'call_1')]),
          ]),
        );
        const stream = await chat.sendMessageStream(
          'test-model',
          { message: 'test' },
          'prompt-transport-retract-toolcall-visible-text',
          undefined,
          { retractToolCallsOnRetry: true },
        );
        await expect(drain(stream)).rejects.toThrow('terminated');
        expectStreamCalls(1);
        expectWarned('Transport stream retry not taken', {
          retryDecision: 'skipped_after_content',
        });
      });

      it('exhausts replay budget and persists final partial tool call under retractToolCallsOnRetry', async () => {
        vi.useFakeTimers();
        const { record, target } = recording();
        let seq = 0;
        streamMock().mockImplementation(() =>
          Promise.resolve(
            cutAfter([
              modelChunk([{ text: 'Thinking…', thought: true }]),
              modelChunk([
                fnCall('read_file', { path: '/tmp/a.ts' }, `call_${++seq}`),
              ]),
            ]),
          ),
        );
        const stream = await target.sendMessageStream(
          'test-model',
          { message: 'test' },
          'prompt-transport-retract-toolcall-exhausted',
          undefined,
          { retractToolCallsOnRetry: true },
        );
        const collecting = drainCollecting(stream);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(35_000);
        const { events, caughtError } = await collecting;
        expect(caughtError).toBeInstanceOf(Error);
        expect((caughtError as Error).message).toContain('terminated');
        expectStreamCalls(3);
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(2);
        expectWarned('Transport stream retry not taken', {
          retryDecision: 'exhausted',
        });
        expect(record).toHaveBeenCalledTimes(1);
        expect(
          target
            .getHistory()
            .at(-1)
            ?.parts?.some((part) => part.functionCall?.id === 'call_3'),
        ).toBe(true);
      });

      it('replays a cut after an unsigned thoughtSignature-only part and functionCall under retractToolCallsOnRetry', async () => {
        vi.useFakeTimers();
        mockStreamsOnce(
          cutAfter([
            modelChunk([{ text: 'Thinking…', thought: true }]),
            modelChunk([{ thoughtSignature: 'sig-opaque-1' } as Part]),
            modelChunk([fnCall('read_file', { path: '/tmp/a.ts' }, 'call_1')]),
          ]),
          streamOf(
            modelChunk(
              [fnCall('read_file', { path: '/tmp/a.ts' }, 'call_2')],
              'STOP',
            ),
          ),
        );
        const stream = await chat.sendMessageStream(
          'test-model',
          { message: 'test' },
          'prompt-transport-retract-thought-signature-only',
          undefined,
          { retractToolCallsOnRetry: true },
        );
        const events = await collectStreamWithFakeTimers(stream, 5_000);
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(1);
        expectStreamCalls(2);
      });

      it('logs exhausted when retractToolCallsOnRetry spends its replay budget on terminal-finish tool-call cuts', async () => {
        vi.useFakeTimers();
        streamMock().mockImplementation(() =>
          Promise.resolve(
            cutAfter([
              modelChunk(
                [fnCall('read_file', { path: '/tmp/a.ts' }, 'call_stop')],
                'STOP',
              ),
            ]),
          ),
        );
        const stream = await chat.sendMessageStream(
          'test-model',
          { message: 'test' },
          'prompt-transport-retract-toolcall-stop-exhausted',
          undefined,
          { retractToolCallsOnRetry: true },
        );
        const collecting = drainCollecting(stream);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(35_000);
        const { events, caughtError } = await collecting;
        expect(caughtError).toBeInstanceOf(Error);
        expectStreamCalls(3);
        expect(eventsOfType(events, StreamEventType.RETRY)).toHaveLength(2);
        expectWarned('Transport stream retry not taken', {
          retryDecision: 'exhausted',
        });
      });
    });

    it('falls back after yielding only tool preparation metadata', async () => {
      const fallbackGenerateContentStream = vi
        .fn()
        .mockResolvedValue(textStream('Recovered with fallback'));
      const resolveForModel = wireFallbacks(
        ['fallback-model'],
        vi
          .fn()
          .mockResolvedValue(
            fallbackRoute('fallback-model', fallbackGenerateContentStream),
          ),
      );
      const capacityError = Object.assign(
        new StreamContentError(
          '{"error":{"code":"429","message":"Throttling"}}',
        ),
        { status: 429 },
      );
      const preparationResponse = modelChunk([]);
      setToolCallPreparations(preparationResponse, [
        { callId: 'call-fallback', toolName: 'read_file' },
      ]);
      mockStream(streamThenThrow([preparationResponse], capacityError));

      const events = await sendCollect(
        'test',
        'prompt-fallback-after-preparation',
      );

      expect(resolveForModel).toHaveBeenCalledWith('fallback-model', {
        failClosed: true,
      });
      expect(fallbackGenerateContentStream).toHaveBeenCalledOnce();
      expect(fallbackEvents(events)).toHaveLength(1);
    });

    it('classifies every allow-listed stream transport code as retryable transport', () => {
      // Drift guard: the allow-list hand-picks classifier transport codes; a
      // rename/removal there or a typo here fails, not silently never retries.
      //
      // 日本語
      // 許可リストは分類器の接続エラーコードから個別に選ぶため、定義とのずれを検証します。
      // 分類器での名称変更や削除、許可リストの誤記で、再試行が黙って無効になる前にテストが失敗します。
      for (const code of RETRYABLE_STREAM_TRANSPORT_CODES) {
        expect(classifyRetryError({ code })).toMatchObject({
          kind: 'transport',
          diagnosis: 'retryable',
          transportCode: code,
        });
      }
    });

    it.each([...RETRYABLE_STREAM_TRANSPORT_CODES])(
      'retries a pre-first-chunk transport error carrying code %s',
      fakeTimers(async (transportCode: string) => {
        const transportError = Object.assign(new TypeError('terminated'), {
          cause: Object.assign(new Error('socket failure'), {
            code: transportCode,
          }),
        });
        const text = `Recovered from ${transportCode}`;
        expectRecovered(
          await recoverFrom(
            transportError,
            `prompt-transport-${transportCode}`,
            text,
          ),
          text,
        );
      }),
    );

    it('retries an enhanced timeout before the first content chunk', async () => {
      vi.useFakeTimers();
      // The OpenAI SDK's canonical timeout shape: bare, with no code,
      // status, or cause (issue #8527).
      //
      // 日本語
      // OpenAI SDK の標準的なタイムアウトは、code、status、cause を
      // 追加で持たないエラーです（#8527）。
      const timeoutError = new APIConnectionTimeoutError();
      const errorHandler = new EnhancedErrorHandler(() => true);
      let enhancedTimeout: unknown;
      try {
        errorHandler.handle(
          timeoutError,
          {
            model: 'test-model',
            modalities: {},
            startTime: Date.now() - 63_000,
          },
          { model: 'test-model', contents: [] },
        );
      } catch (error) {
        enhancedTimeout = error;
      }
      const text = 'Recovered after enhanced timeout';
      expectRecovered(
        await recoverFrom(
          enhancedTimeout,
          'prompt-enhanced-timeout-retry',
          text,
        ),
        text,
      );
    });

    it('retries a transport error whose code is on the error itself (no cause)', async () => {
      vi.useFakeTimers();
      // getTransportCode checks the direct `error.code` before `cause.code`;
      // the other tests only exercise the `cause` path.
      //
      // 日本語
      // getTransportCode は cause.code より先にエラー自身の error.code を参照します。
      // ほかのテストでは cause 経由の処理だけを使います。
      const transportError = Object.assign(new Error('socket reset'), {
        code: 'ECONNRESET',
      });
      expectRecovered(
        await recoverFrom(
          transportError,
          'prompt-transport-direct-code',
          'Recovered via direct code',
        ),
      );
    });

    it('retries an SDK-wrapped transport error whose code sits at cause depth 2', async () => {
      // The OpenAI SDK wraps a pre-header socket reset as APIConnectionError ->
      // TypeError('fetch failed') -> cause { code: 'ECONNRESET' }; the real
      // inline shouldRetryOnError predicate must accept it.
      //
      // 日本語
      // OpenAI SDK では、ヘッダーの到着前にソケットがリセットされると、APIConnectionError が
      // TypeError('fetch failed') を包み、その cause が { code: 'ECONNRESET' } になります。
      // 実際のインラインの shouldRetryOnError がこの形を受け入れる必要があります。
      const transportError = Object.assign(new Error('Connection error.'), {
        cause: Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('read ECONNRESET'), {
            code: 'ECONNRESET',
          }),
        }),
      });

      mockRetryWithBackoff.mockImplementation(async (apiCall, options) => {
        try {
          return await apiCall();
        } catch (error) {
          expect(options?.shouldRetryOnError?.(error)).toBe(true);
          return apiCall();
        }
      });
      streamMock()
        .mockRejectedValueOnce(transportError)
        .mockResolvedValueOnce(textStream('Recovered from depth-2 RST'));

      const events = await sendCollect(
        'test',
        'prompt-transport-sdk-wrapped-depth2',
      );

      expectStreamCalls(2);
      expect(hasChunkText(events, 'Recovered from depth-2 RST')).toBe(true);
    });

    it('replays a status-less upstream error thrown mid-stream', async () => {
      vi.useFakeTimers();
      // The incident shape: the gateway pushes
      // `{"error":{"code":"KeyError","message":"'id'"}}` into an already-200
      // SSE stream and the SDK throws it from the lazy iterator after
      // retryWithBackoff resolved, so the mid-stream replay gate (not the
      // establishment predicate) must catch it on the first next().
      //
      // 日本語
      // 障害時の形式を再現します。ゲートウェイは
      // {"error":{"code":"KeyError","message":"'id'"}} を、すでに HTTP 200 になった
      // SSE ストリームに送ります。retryWithBackoff の完了後に SDK の遅延イテレーターが例外を投げるため、
      // 接続確立時の判定では扱えません。
      // ストリーム途中の再送判定で、最初の next() から出たエラーを処理する必要があります。
      const upstreamError = Object.assign(new Error("'id'"), {
        code: 'KeyError',
        requestID: 'cd7f37f3-d38a-9dec-804f-f70dda5650eb',
      });
      const text = 'Recovered from upstream KeyError';
      const events = await recoverFrom(
        upstreamError,
        'prompt-upstream-statusless-midstream',
        text,
      );
      expectRecovered(events, text);
      // A replay, not a continuation: nothing had reached the caller.
      //
      // 日本語
      // 呼び出し元へ何も届いていないため、最初から再送します。
      const [retry] = eventsOfType(events, StreamEventType.RETRY);
      expect(
        retry!.type === StreamEventType.RETRY && retry!.isContinuation,
      ).toBeFalsy();
      // The classifier's own fields: the label still says "Transport", no
      // `transportCode`, and the request id is the only gateway-ticket handle.
      //
      // 日本語
      // 分類器が返すフィールドを検証します。ラベルは引き続き "Transport" で、transportCode はありません。
      // ゲートウェイの問い合わせで使える手掛かりはリクエスト ID だけです。
      expectWarned('Transport stream retry scheduled', {
        classificationReason: 'upstream-error-without-status',
        providerCode: 'KeyError',
        requestId: 'cd7f37f3-d38a-9dec-804f-f70dda5650eb',
      });
    });

    it('propagates a permanent provider rejection delivered mid-stream', async () => {
      // Mirror of the replay above: a moderation/credential rejection arrives
      // the same way but can never succeed, so the gate must not adopt it.
      //
      // 日本語
      // 上の再送と対になるケースです。モデレーションや認証情報による拒否は同じ方法で届きますが、
      // 再送しても成功しないため、再送する判定に含めてはいけません。
      const permanentError = Object.assign(new Error('Content filtered'), {
        code: 'data_inspection_failed',
        requestID: 'cd7f37f3-d38a-9dec-804f-f70dda5650eb',
      });
      streamMock()
        .mockResolvedValueOnce(streamThenThrow([], permanentError))
        // Consumed only if the gate wrongly adopts the rejection, so a
        // regression reports as a call count rather than a hang.
        //
        // 日本語
        // 拒否を再送対象に誤って含めた場合にだけ、この応答を読み取ります。
        // 回帰をハングではなく呼び出し回数で検出するためです。
        .mockResolvedValueOnce(textStream('must not be delivered'));

      // No fake timers: nothing retries, and `collectStreamWithFakeTimers`
      // would leave the rejection unhandled while stepping the timers.
      //
      // 日本語
      // 再試行はないため偽タイマーは使いません。collectStreamWithFakeTimers を使うと、
      // タイマーを進めている間に発生する失敗を捕捉できません。
      const { events, caughtError } = await drainCollecting(
        await send('test', 'prompt-upstream-permanent-midstream'),
      );

      expectAttempts(events, 1, 0);
      expect(String(caughtError)).toContain('Content filtered');
    });

    it('does not retry a transport error that carries an HTTP 4xx status', async () => {
      // A definitive 4xx is a permanent client error; the socket-level cause
      // must not relabel it as retryable (classifier keeps 4xx authoritative).
      //
      // 日本語
      // 明確な 4xx は恒久的なクライアントエラーです。ソケット層の原因で再試行可能に
      // 分類し直してはいけません。分類器は明確な 4xx を優先します。
      const transportError = Object.assign(new TypeError('terminated'), {
        status: 400,
        cause: Object.assign(new Error('other side closed'), {
          code: 'ECONNRESET',
        }),
      });
      await expectRejectedWithoutRetry(
        streamThenThrow([], transportError),
        'prompt-transport-4xx-no-retry',
        'terminated',
      );
    });

    it('does not replay a marker-matched 4xx network failure mid-stream', async () => {
      // The 4xx network-failure class deliberately has no transportCode, so
      // the keyed replay/continuation gates stay shut; establishment retries.
      //
      // 日本語
      // 4xx のネットワーク障害には意図的に transportCode を設定しません。
      // エラーコードを使う再送と続行は対象外のままで、接続確立時の再試行だけを行います。
      const transportError = Object.assign(
        new Error(
          'network error for request to http://h:8080/v1/chat/completions: EOF',
        ),
        {
          status: 400,
          cause: Object.assign(new Error('socket reset'), {
            code: 'ECONNRESET',
          }),
        },
      );
      await expectRejectedWithoutRetry(
        streamThenThrow([], transportError),
        'prompt-transport-4xx-marker-no-replay',
        'network error for request',
      );
    });

    it('does not retry a transport code outside the stream allow-list', async () => {
      // ECONNREFUSED is transport/retryable but excluded from the stream
      // allow-list (permanent misconfiguration, not a blip): never replayed.
      //
      // 日本語
      // ECONNREFUSED は接続エラーに分類され、接続確立時には再試行できますが、
      // 一時的な切断ではなく設定の問題なのでストリームの許可リストから除いており、再送しません。
      const transportError = Object.assign(new TypeError('terminated'), {
        cause: Object.assign(new Error('connection refused'), {
          code: 'ECONNREFUSED',
        }),
      });
      await expectRejectedWithoutRetry(
        streamThenThrow([], transportError),
        'prompt-transport-not-allowlisted',
        'terminated',
      );
    });

    it('surfaces an abort fired during the transport retry delay without retrying again', async () => {
      vi.useFakeTimers();
      mockStream(streamThenThrow([], socketCut()));
      const { controller, stream } = await sendAbortable(
        'prompt-transport-abort-delay',
      );
      // The RETRY event is emitted before the 1s transport delay; aborting
      // during the delay cuts the retry short after the initial attempt.
      //
      // 日本語
      // RETRY イベントは接続エラーで 1 秒待つ前に出ます。待機中に中断すると、
      // 初回の試行だけで再試行を取りやめます。
      expect((await stream.next()).value.type).toBe(StreamEventType.RETRY);
      const nextPromise = stream.next();
      controller.abort();
      await expect(nextPromise).rejects.toThrow();
      expectStreamCalls(1);
    });

    const tpmError = () =>
      new StreamContentError(
        '{"error":{"code":"429","message":"Throttling: TPM(1/1)"}}',
      );

    /** A stream that yields a `read_file` call `id` and then throws. （ID が id の read_file 呼び出しを出した後に例外を投げるストリームです。） */
    const readFileCallThenThrow = (id: string, path: string, error: unknown) =>
      streamThenThrow([modelChunk([fnCall('read_file', { path }, id)])], error);

    it('rolls back the chat-recording entry too when the retry succeeds', async () => {
      vi.useFakeTimers();
      // JSONL counterpart of the in-memory rollback: the failed attempt's
      // `recordAssistantTurn` must NOT flush, or `--resume` rehydrates a
      // discarded model[functionCall] turn. Without the deferred-flush stash +
      // popPendingPartialAssistantTurn clear it was recorded twice.
      //
      // 日本語
      // メモリ上のロールバックと対応する JSONL 側の検証です。失敗した試行の
      // recordAssistantTurn は書き出してはいけません。書き出すと --resume が
      // 破棄済みの model[functionCall] ターンを復元します。書き出しを保留して
      // popPendingPartialAssistantTurn で解除する仕組みがなければ、二重に記録していました。
      const recordAssistantTurn = vi.fn();
      const chatWithRecording = chatWithRecorder(recordAssistantTurn);
      mockStreamsOnce(
        readFileCallThenThrow(
          'call_failed_retry_recording',
          '/tmp/a.txt',
          tpmError(),
        ),
        textStream('Success after retry'),
      );

      const stream = await send(
        'test',
        'prompt-recording-rollback',
        chatWithRecording,
      );
      while (!(await nextAfter(stream, 60_000)).done);

      expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
      const recordedMessage = recordAssistantTurn.mock.calls[0]![0]
        ?.message as Array<{ text?: string; functionCall?: unknown }>;
      const recordedText = recordedMessage.find((p) => p.text)?.text;
      expect(recordedText).toBe('Success after retry');
      expect(recordedMessage.some((p) => p.functionCall)).toBe(false);
    });

    it('flushes the chat-recording entry on the unretryable break path (kept partial → durable JSONL)', async () => {
      vi.useFakeTimers();
      // Counterpart to the rollback: an unretryable error (or spent budget)
      // keeps the partial in `this.history`, and the JSONL must match.
      // Without the deferred flush at the rethrow site the load-time orphan
      // repair has no dangling functionCall to close, and the first
      // `--resume` send 400s with the very wedge it was meant to escape.
      //
      // 日本語
      // ロールバックと対になるケースです。再試行不能なエラーや残り回数を使い切った場合は、
      // this.history に途中までの内容を残し、JSONL も同じ内容にする必要があります。
      // 例外を投げ直すときに保留分を書き出さなければ、読み込み時の補修には
      // 対応する結果のない functionCall が見えず、最初の --resume の送信が
      // 補修するはずだった原因で再び HTTP 400 になります。
      const recordAssistantTurn = vi.fn();
      const chatWithRecording = chatWithRecorder(recordAssistantTurn);
      // A non-rate-limit, non-InvalidStream error after a tool_use chunk:
      // the catch block falls through to `break`, keeping the partial.
      //
      // 日本語
      // tool_use チャンクの後に、レート制限でも InvalidStream でもないエラーが起きます。
      // catch は break に進み、途中までの内容を残します。
      streamMock().mockResolvedValueOnce(
        readFileCallThenThrow(
          'call_unretryable_kept',
          '/tmp/k.txt',
          new Error('synthetic unretryable mid-stream failure'),
        ),
      );

      const stream = await send(
        'test',
        'prompt-recording-flush-on-break',
        chatWithRecording,
      );
      await expect(drain(stream)).rejects.toThrow(/synthetic unretryable/);

      // In memory the partial is kept (the wedge-recovery contract).
      //
      // 日本語
      // メモリには途中までの内容を残します。セッションの行き詰まりから復旧するために必要です。
      const lastModelTurn = chatWithRecording
        .getHistory()
        .findLast((h) => h.role === 'model');
      expect(
        lastModelTurn?.parts?.some(
          (p) => p.functionCall?.id === 'call_unretryable_kept',
        ),
      ).toBe(true);
      // The JSONL holds exactly that partial turn (no success retry here).
      //
      // 日本語
      // JSONL にはその途中のターンを一つだけ残します。このケースでは再試行が成功することはありません。
      expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
      const recordedMessage = recordAssistantTurn.mock.calls[0]![0]
        ?.message as Array<{ functionCall?: { id?: string } }>;
      expect(
        recordedMessage.some(
          (p) => p.functionCall?.id === 'call_unretryable_kept',
        ),
      ).toBe(true);
    });

    /**
     * Fail once with rate-limit `error`, resume the generator to schedule the
     * 60s delay and advance through it: both pulls yield RETRY events, then
     * `text` arrives after two requests. Returns the second RETRY event.
     *
     * 日本語
     * レート制限の error で一度失敗させ、ジェネレーターを再開して 60 秒の待機を設定し、その分タイマーを進めます。二回の取り出しとも RETRY が返り、二回のリクエスト後に text が届きます。二つ目の RETRY イベントを返します。
     */
    async function expectRateLimitRecovery(
      error: unknown,
      promptId: string,
      text: string,
    ) {
      mockStreamsOnce(streamThenThrow([], error), textStream(text));
      const stream = await send('test', promptId);
      const first = await stream.next();
      expect(first.done).toBe(false);
      expect(first.value.type).toBe(StreamEventType.RETRY);
      const second = await nextAfter(stream, 60_000);
      expect(second.done).toBe(false);
      expect(second.value.type).toBe(StreamEventType.RETRY);
      const events = [first.value, second.value, ...(await collect(stream))];
      expectAttempts(events, 2, 2);
      expect(hasChunkText(events, text)).toBe(true);
      return second.value as StreamEvent;
    }

    it('should retry on TPM throttling StreamContentError with initial delay', async () => {
      vi.useFakeTimers();
      await expectRateLimitRecovery(
        tpmError(),
        'prompt-id-tpm-retry',
        'Success after TPM retry',
      );
      expect(mockLogContentRetry).not.toHaveBeenCalled();
    });

    it('fast-fails a mid-stream quota-exhaustion error instead of scheduling a rate-limit retry', async () => {
      vi.useFakeTimers();
      // A permanent quota-exhaustion 429 can arrive mid-stream, bypassing
      // retryWithBackoff's fast-fail (establishment only). The stream-side
      // catch must fast-fail it before the rate-limit branch, or
      // isRateLimitError (429) waits 1-5 minutes on an error that cannot
      // succeed until the reset time.
      //
      // 日本語
      // クォータを使い切ったことを示す 429 はストリーム途中で届く場合があります。
      // retryWithBackoff の即時失敗は接続確立時だけなので、このエラーには適用されません。
      // ストリーム側の catch でレート制限の分岐より先に失敗を確定する必要があります。
      // そうしないと isRateLimitError が 429 を見て、クォータのリセットまで成功しないエラーに
      // 対して 1～5 分待ちます。
      const quotaError = new StreamContentError(
        '{"error":{"code":"429","message":"Your token-plan 1-week quota has been exhausted. The quota will reset at 07-27 09:25:00 UTC."}}',
      );
      streamMock().mockResolvedValueOnce(streamThenThrow([], quotaError));
      const stream = await send('test', 'prompt-quota-fastfail');
      // The first pull rejects: no RETRY event, no rate-limit delay.
      //
      // 日本語
      // 最初の読み取りで失敗し、RETRY イベントもレート制限による待機もありません。
      await expect(stream.next()).rejects.toThrow(/Quota exhausted/);
      expectStreamCalls(1);
    });

    it('retries the statusless Anthropic SSE throttle and completes the next attempt', async () => {
      vi.useFakeTimers();
      const error = new Error(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: JSON.stringify({
              message:
                'Too many requests, please wait before trying again. You have sent too many requests.  Wait before trying again.',
            }),
          },
        }),
      );
      mockStreamsOnce(
        streamThenThrow([], error),
        textStream('Recovered from SSE throttle'),
      );
      const stream = await send('test', 'sse-throttle');
      const retry = await stream.next();
      expect(retry.value.type).toBe(StreamEventType.RETRY);
      expect(retry.value.retryInfo.delayMs).toBeGreaterThan(0);
      const next = await nextAfter(stream, retry.value.retryInfo.delayMs);
      const events = [next.value, ...(await collect(stream))];
      expectStreamCalls(2);
      expect(hasChunkText(events, 'Recovered from SSE throttle')).toBe(true);
    });

    it('should use Retry-After delay for streamed rate-limit errors', async () => {
      vi.useFakeTimers();
      const retryAfterError = Object.assign(tpmError(), {
        status: 429,
        headers: { 'retry-after': '180' },
      });
      mockStreamsOnce(
        streamThenThrow([], retryAfterError),
        textStream('Success after Retry-After'),
      );
      const stream = await send('test', 'prompt-id-retry-after');
      const first = await stream.next();
      expect(first.value.type).toBe(StreamEventType.RETRY);
      expect(first.value.retryInfo?.delayMs).toBe(180_000);
      await nextAfter(stream, 180_000);
      const events = await collect(stream);
      expectStreamCalls(2);
      expect(hasChunkText(events, 'Success after Retry-After')).toBe(true);
    });

    it('should retry immediately when skipDelay is called during rate-limit wait', async () => {
      vi.useFakeTimers();
      mockStreamsOnce(
        streamThenThrow([], tpmError()),
        textStream('Success after skip'),
      );
      const stream = await send('test', 'prompt-id-skip-delay');
      const first = await stream.next();
      expect(first.value.type).toBe(StreamEventType.RETRY);
      const skipDelay = first.value.retryInfo!.skipDelay!;
      // The generator now awaits the 60s delay; skipDelay() resolves it
      // immediately instead of advancing timers.
      //
      // 日本語
      // ジェネレーターは 60 秒の待機に入りました。タイマーを進めなくても、
      // skipDelay() を呼べば待機がすぐに終わります。
      const secondPromise = stream.next();
      skipDelay();
      const second = await secondPromise;
      // It continued straight to the next attempt (retry-start marker).
      //
      // 日本語
      // 直ちに次の試行に進みました。再試行開始のマーカーで確認します。
      expect(second.done).toBe(false);
      expect(second.value.type).toBe(StreamEventType.RETRY);
      const events = [first.value, second.value, ...(await collect(stream))];
      expectStreamCalls(2);
      expect(hasChunkText(events, 'Success after skip')).toBe(true);
    });

    it('should exit retry loop when aborted during rate-limit delay', async () => {
      vi.useFakeTimers();
      const error = tpmError();
      streamMock()
        .mockResolvedValueOnce(streamThenThrow([], error))
        // Never consumed: the abort must prevent the second attempt.
        //
        // 日本語
        // 中断により二回目の試行を止めるため、この応答は一度も読み取られません。
        .mockResolvedValueOnce(streamThenThrow([], error));
      const { controller, stream } = await sendAbortable(
        'prompt-id-abort-delay',
      );
      expect((await stream.next()).value.type).toBe(StreamEventType.RETRY);
      // Abort during the 60s delay: it throws, with no second API call.
      //
      // 日本語
      // 60 秒の待機中に中断します。二回目の API 呼び出しは行わず、例外を投げます。
      const nextPromise = stream.next();
      controller.abort();
      await expect(nextPromise).rejects.toThrow();
      expectStreamCalls(1);

      // The next send must not wait on the old delay: a pending sendPromise
      // would hang on a 60s timer that never fires under fake timers.
      //
      // 日本語
      // 次の送信は以前の待機を引き継いではいけません。sendPromise が保留されたままだと、
      // 偽タイマーの下で進まない 60 秒のタイマーを待ち続けます。
      streamMock()
        .mockReset()
        .mockResolvedValueOnce(textStream('Next request OK'));
      const events = await sendCollect('follow-up', 'prompt-id-after-abort');
      expect(hasChunkText(events, 'Next request OK')).toBe(true);
    });

    it('should retry on GLM rate limit StreamContentError with backoff delay', async () => {
      vi.useFakeTimers();
      const second = await expectRateLimitRecovery(
        new StreamContentError(
          '{"error":{"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}}',
        ),
        'prompt-id-glm-retry',
        'Success after GLM retry',
      );
      if (second.type === StreamEventType.RETRY && second.retryInfo) {
        expect(second.retryInfo.attempt).toBe(1);
        expect(second.retryInfo.maxRetries).toBe(10);
        expect(second.retryInfo.delayMs).toBe(60000);
      }
    });

    const allocationQuotaError = (id: number) =>
      new StreamContentError(
        `id:${id}\nevent:error\n:HTTP_STATUS/429\ndata:{"request_id":"req-${id}","code":"Throttling.AllocationQuota","message":"Allocated quota exceeded"}`,
      );

    /**
     * Two streamed 429s, then `text`: steps through the 3s and 5s configured
     * delays and returns both RETRY events and the events after them.
     *
     * 日本語
     * ストリームから 429 が二度届き、その後に text が届きます。設定した 3 秒と 5 秒の待機分だけタイマーを進め、二つの RETRY イベントとそれ以降のイベントを返します。
     */
    async function throughConfiguredDelays(promptId: string, text: string) {
      mockStreamsOnce(
        streamThenThrow([], allocationQuotaError(1)),
        streamThenThrow([], allocationQuotaError(2)),
        textStream(text),
      );
      const stream = await send('test', promptId);
      const first = (await stream.next()).value;
      await nextAfter(stream, 3_000);
      const second = (await stream.next()).value;
      await nextAfter(stream, 5_000);
      return { first, second, events: await collect(stream) };
    }

    it('should use configured delay across repeated streamed rate-limit errors', async () => {
      vi.useFakeTimers();
      mockGeneratorConfig({
        authType: AuthType.USE_OPENAI,
        retryInitialDelayMs: 3_000,
        retryMaxDelayMs: 5_000,
      });
      const { first, second, events } = await throughConfiguredDelays(
        'prompt-id-streamed-rate-limit-backoff',
        'Recovered after backoff',
      );
      expect(first.type).toBe(StreamEventType.RETRY);
      expect(second.type).toBe(StreamEventType.RETRY);
      expect([first, second].map((event) => event.retryInfo!.delayMs)).toEqual([
        3_000, 5_000,
      ]);
      expect(hasChunkText(events, 'Recovered after backoff')).toBe(true);
    });

    it('uses configured stream rate-limit retry delays', async () => {
      vi.useFakeTimers();
      mockGeneratorConfig({
        authType: AuthType.USE_OPENAI,
        maxRetries: 2,
        retryInitialDelayMs: 3_000,
        retryMaxDelayMs: 5_000,
      });
      const { first, second, events } = await throughConfiguredDelays(
        'prompt-id-configured-rate-limit-delay',
        'Recovered',
      );
      expect(first.type).toBe(StreamEventType.RETRY);
      expect(first.retryInfo?.delayMs).toBe(3_000);
      expect(second.type).toBe(StreamEventType.RETRY);
      expect(second.retryInfo?.delayMs).toBe(5_000);
      expect(hasChunkText(events, 'Recovered')).toBe(true);
    });

    describe('API error retry behavior', () => {
      beforeEach(() => {
        // Retry exactly once when shouldRetryOnError accepts the error.
        //
        // 日本語
        // shouldRetryOnError がエラーを受け入れたときだけ、一度再試行します。
        mockRetryWithBackoff.mockImplementation(async (apiCall, options) => {
          try {
            return await apiCall();
          } catch (error) {
            if (
              options?.shouldRetryOnError &&
              options.shouldRetryOnError(error)
            ) {
              return await apiCall();
            }
            throw error;
          }
        });
      });

      /** Every request rejects with `error`: one call, no retry. （全てのリクエストが error で失敗します。呼び出しは一回で、再試行しません。） */
      async function expectNotRetried(error: ApiError, promptId: string) {
        streamMock().mockRejectedValue(error);
        const stream = await send('test', promptId);
        await expect(drain(stream)).rejects.toThrow(error);
        expectStreamCalls(1);
      }

      /** The first request rejects with `error`, the retry streams `text`. （一回目のリクエストは error で失敗し、再試行は text をストリーミングします。） */
      async function retriedOnce(error: Error, promptId: string, text: string) {
        streamMock()
          .mockRejectedValueOnce(error)
          .mockResolvedValueOnce(textStream(text));
        const events = await sendCollect('test', promptId);
        expectStreamCalls(2);
        return events;
      }

      it('should not retry on 400 Bad Request errors', async () => {
        await expectNotRetried(
          new ApiError({ message: 'Bad Request', status: 400 }),
          'prompt-id-400',
        );
      });

      it('retries a provider-body-less 400 wrapping a network failure', async () => {
        // Incident shape from #10346: a peer close surfaces as "400 network
        // error for request ...: EOF" with no provider error body, so the
        // establishment predicate must consult the classifier before a 400.
        //
        // 日本語
        // #10346 の障害を再現します。相手が接続を閉じると、プロバイダーのエラー本文がない
        // "400 network error for request ...: EOF" として現れます。
        // このため、接続確立時は 400 の扱いを決める前に分類器の結果を確認する必要があります。
        const networkFailure = Object.assign(
          new Error(
            'network error for request to http://11.0.0.1:8080/v1/chat/completions: Post "http://11.0.0.1:8080/v1/chat/completions": EOF',
          ),
          { status: 400 },
        );
        const events = await retriedOnce(
          networkFailure,
          'prompt-id-400-network-failure',
          'Recovered after EOF 400',
        );
        expect(hasChunkText(events, 'Recovered after EOF 400')).toBe(true);
      });

      it('should retry on 429 Rate Limit errors', async () => {
        const events = await retriedOnce(
          new ApiError({ message: 'Rate Limited', status: 429 }),
          'prompt-id-429-retry',
          'Success after retry',
        );
        expect(hasChunkText(events, 'Success after retry')).toBe(true);
      });

      it('should not retry on schema depth errors', async () => {
        await expectNotRetried(
          new ApiError({
            message: 'Request failed: maximum schema depth exceeded',
            status: 500,
          }),
          'prompt-id-schema',
        );
      });

      it('should retry on 5xx server errors', async () => {
        await retriedOnce(
          new ApiError({ message: 'Internal Server Error 500', status: 500 }),
          'prompt-id-500-retry',
          'Recovered from 500',
        );
      });

      afterEach(() => {
        mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
      });
    });

    describe('retry wait notifications', () => {
      type ObservedWait = RetryWaitEvent & { requestsSoFar: number };

      async function sendObserved(
        message: SendMessageParameters['message'],
        advanceByMs: number,
        onEvent?: (event: StreamEvent) => void,
        waits: ObservedWait[] = [],
      ) {
        const observer = (event: RetryWaitEvent) =>
          waits.push({
            ...event,
            requestsSoFar: vi.mocked(mockContentGenerator.generateContentStream)
              .mock.calls.length,
          });
        const stream = await runWithRetryWaitObserver(observer, () =>
          chat.sendMessageStream('test-model', { message }, 'prompt-wait'),
        );
        const bound = bindRetryWaitObserver(observer, stream);
        const events: StreamEvent[] = [];
        const collecting = (async () => {
          for await (const event of bound) {
            events.push(event);
            onEvent?.(event);
          }
        })();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(advanceByMs);
        await collecting;
        return { waits, events };
      }

      function expectOnePairBetweenRequests(waits: ObservedWait[]) {
        expect(waits).toEqual([
          {
            phase: 'start',
            waitId: expect.any(String),
            delayMs: expect.any(Number),
            requestsSoFar: 1,
          },
          { phase: 'end', waitId: waits[0]!.waitId, requestsSoFar: 1 },
        ]);
      }

      it('announces the stream rate-limit wait with its scheduled delay', async () => {
        vi.useFakeTimers();
        try {
          vi.mocked(mockContentGenerator.generateContentStream)
            .mockResolvedValueOnce(
              (async function* () {
                throw new StreamContentError(
                  '{"error":{"code":"429","message":"Throttling: TPM(1/1)"}}',
                );
                yield {} as GenerateContentResponse;
              })(),
            )
            .mockResolvedValueOnce(streamOf(stopResponse([{ text: 'ok' }])));
          const { waits, events } = await sendObserved('test', 400_000);
          expectOnePairBetweenRequests(waits);
          const retry = events.find(
            (e) => e.type === StreamEventType.RETRY && e.retryInfo,
          );
          expect(
            retry && 'retryInfo' in retry
              ? retry.retryInfo?.delayMs
              : undefined,
          ).toBe((waits[0] as { delayMs: number }).delayMs);
        } finally {
          vi.useRealTimers();
        }
      });

      it('ends the rate-limit wait synchronously when skipDelay is called', async () => {
        vi.useFakeTimers();
        try {
          vi.mocked(mockContentGenerator.generateContentStream)
            .mockResolvedValueOnce(
              (async function* () {
                throw new StreamContentError(
                  '{"error":{"code":"429","message":"Throttling: TPM(1/1)"}}',
                );
                yield {} as GenerateContentResponse;
              })(),
            )
            .mockResolvedValueOnce(streamOf(stopResponse([{ text: 'ok' }])));
          let phasesAtSkip: string[] = [];
          let phasesAfterSkip: string[] = [];
          const waits: ObservedWait[] = [];
          await sendObserved(
            'test',
            0,
            (event) => {
              if (event.type === StreamEventType.RETRY && event.retryInfo) {
                phasesAtSkip = waits.map((w) => w.phase);
                event.retryInfo.skipDelay?.();
                phasesAfterSkip = waits.map((w) => w.phase);
              }
            },
            waits,
          );
          expect(phasesAtSkip).toEqual(['start']);
          expect(phasesAfterSkip).toEqual(['start', 'end']);
          expect(
            mockContentGenerator.generateContentStream,
          ).toHaveBeenCalledTimes(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it('ends the rate-limit wait on abort without another request', async () => {
        vi.useFakeTimers();
        try {
          const controller = new AbortController();
          vi.mocked(
            mockContentGenerator.generateContentStream,
          ).mockResolvedValue(
            (async function* () {
              throw new StreamContentError(
                '{"error":{"code":"429","message":"Throttling: TPM(1/1)"}}',
              );
              yield {} as GenerateContentResponse;
            })(),
          );
          const waits: RetryWaitEvent[] = [];
          const observer = (event: RetryWaitEvent) => waits.push(event);
          const stream = await runWithRetryWaitObserver(observer, () =>
            chat.sendMessageStream(
              'test-model',
              { message: 'test', config: { abortSignal: controller.signal } },
              'prompt-wait-abort',
            ),
          );
          const settled = (async () => {
            for await (const _ of bindRetryWaitObserver(observer, stream)) {
              /* consume （ストリームを読み取ります。） */
            }
          })().catch((e: unknown) => e);
          await vi.advanceTimersByTimeAsync(1_000);
          expect(waits.map((w) => w.phase)).toEqual(['start']);
          controller.abort();
          expect(waits.map((w) => w.phase)).toEqual(['start', 'end']);
          await settled;
          await vi.advanceTimersByTimeAsync(600_000);
          expect(
            mockContentGenerator.generateContentStream,
          ).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('announces the transport replay wait', async () => {
        vi.useFakeTimers();
        try {
          vi.mocked(mockContentGenerator.generateContentStream)
            .mockResolvedValueOnce(cutAfter([]))
            .mockResolvedValueOnce(streamOf(stopResponse([{ text: 'ok' }])));
          const { waits, events } = await sendObserved('test', 30_000);
          expectOnePairBetweenRequests(waits);
          expect(
            events.filter((e) => e.type === StreamEventType.RETRY),
          ).toHaveLength(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('announces the transport continuation wait', async () => {
        vi.useFakeTimers();
        try {
          vi.mocked(mockContentGenerator.generateContentStream)
            .mockResolvedValueOnce(cutAfter([textChunk('partial ')]))
            .mockResolvedValueOnce(streamOf(stopResponse([{ text: 'rest' }])));
          const { waits, events } = await sendObserved('test', 30_000);
          expectOnePairBetweenRequests(waits);
          expect(
            events.some(
              (e) =>
                e.type === StreamEventType.RETRY &&
                'isContinuation' in e &&
                e.isContinuation,
            ),
          ).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      });

      it('announces the invalid-stream retry wait', async () => {
        vi.useFakeTimers();
        try {
          vi.mocked(mockContentGenerator.generateContentStream)
            .mockResolvedValueOnce(
              streamOf({
                candidates: [{ content: { parts: [{ text: '' }] } }],
              } as unknown as GenerateContentResponse),
            )
            .mockResolvedValueOnce(streamOf(stopResponse([{ text: 'ok' }])));
          const { waits } = await sendObserved('test', 30_000);
          expectOnePairBetweenRequests(waits);
          expect(mockLogContentRetry).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('announces the tool-result continuation retry wait', async () => {
        vi.useFakeTimers();
        try {
          chat.setHistory([
            { role: 'user', parts: [{ text: 'inspect the project' }] },
            {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call_read_file',
                    name: 'read_file',
                    args: { path: '/tmp/example' },
                  },
                },
              ],
            },
          ]);
          vi.mocked(mockContentGenerator.generateContentStream)
            .mockResolvedValueOnce(
              streamOf(stopResponse([{ text: 'thinking', thought: true }])),
            )
            .mockResolvedValueOnce(
              streamOf(stopResponse([{ text: 'Finished.' }])),
            );
          const { waits } = await sendObserved(
            [
              {
                functionResponse: {
                  id: 'call_read_file',
                  name: 'read_file',
                  response: { output: 'file contents' },
                },
              },
            ],
            30_000,
          );
          expectOnePairBetweenRequests(waits);
          expect(mockLogContentRetry).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('announces the HTTP Retry-After wait through the real retry helper', async () => {
        vi.useFakeTimers();
        try {
          const { retryWithBackoff } =
            await vi.importActual<typeof import('../utils/retry.js')>(
              '../utils/retry.js',
            );
          mockRetryWithBackoff.mockImplementation(retryWithBackoff);
          vi.mocked(mockContentGenerator.generateContentStream)
            .mockRejectedValueOnce(
              Object.assign(new Error('Rate limited'), {
                status: 429,
                response: { headers: { 'retry-after': '9' } },
              }),
            )
            .mockResolvedValueOnce(streamOf(stopResponse([{ text: 'ok' }])));
          const { waits } = await sendObserved('test', 10_000);
          expectOnePairBetweenRequests(waits);
          expect((waits[0] as { delayMs: number }).delayMs).toBe(9_000);
        } finally {
          mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
          vi.useRealTimers();
        }
      });

      it('keeps a fallback model request on the same observer', async () => {
        vi.useFakeTimers();
        try {
          const { retryWithBackoff } =
            await vi.importActual<typeof import('../utils/retry.js')>(
              '../utils/retry.js',
            );
          mockRetryWithBackoff.mockImplementation(retryWithBackoff);
          vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
            authType: AuthType.USE_GEMINI,
            model: 'test-model',
            maxRetries: 0,
          });
          vi.mocked(mockConfig.getModelFallbacks).mockReturnValue([
            'fallback-a',
          ]);
          const fallbackGenerateContentStream = vi
            .fn()
            .mockRejectedValueOnce(
              Object.assign(new Error('Rate limited'), {
                status: 429,
                response: { headers: { 'retry-after': '4' } },
              }),
            )
            .mockResolvedValueOnce(
              streamOf(stopResponse([{ text: 'fallback ok' }])),
            );
          vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
            resolveForModel: vi.fn().mockResolvedValue({
              contentGenerator: {
                generateContent: vi.fn(),
                generateContentStream: fallbackGenerateContentStream,
                embedContent: vi.fn(),
                batchEmbedContents: vi.fn(),
              } as unknown as ContentGenerator,
              contentGeneratorConfig: { modalities: {} },
              retryAuthType: AuthType.USE_GEMINI,
              retryErrorCodes: undefined,
              model: 'fallback-a',
            }),
          } as unknown as ReturnType<typeof mockConfig.getBaseLlmClient>);
          vi.mocked(
            mockContentGenerator.generateContentStream,
          ).mockResolvedValueOnce(
            (async function* () {
              throw Object.assign(
                new StreamContentError(
                  '{"error":{"code":"429","message":"Throttling: TPM(1/1)"}}',
                ),
                { status: 429 },
              );
              yield {} as GenerateContentResponse;
            })(),
          );
          const { waits, events } = await sendObserved('test', 5_000);
          expect(
            events.some((e) => e.type === StreamEventType.MODEL_FALLBACK),
          ).toBe(true);
          expect(fallbackGenerateContentStream).toHaveBeenCalledTimes(2);
          expect(waits.map((w) => w.phase)).toEqual(['start', 'end']);
          expect((waits[0] as { delayMs: number }).delayMs).toBe(4_000);
          expect(mockConfig.setModel).not.toHaveBeenCalled();
        } finally {
          mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
          vi.useRealTimers();
        }
      });

      it('loses the HTTP wait when the lazy stream is iterated outside the observer', async () => {
        vi.useFakeTimers();
        try {
          const { retryWithBackoff } =
            await vi.importActual<typeof import('../utils/retry.js')>(
              '../utils/retry.js',
            );
          mockRetryWithBackoff.mockImplementation(retryWithBackoff);
          vi.mocked(mockContentGenerator.generateContentStream)
            .mockRejectedValueOnce(
              Object.assign(new Error('Rate limited'), {
                status: 429,
                response: { headers: { 'retry-after': '1' } },
              }),
            )
            .mockResolvedValueOnce(streamOf(stopResponse([{ text: 'ok' }])));
          const waits: RetryWaitEvent[] = [];
          // Bound only at creation: the request runs on first iteration, so
          // the wait escapes — which is why AgentCore binds the iterator too.
          //
          // 日本語
          // 作成時だけコンテキストに結び付けると、リクエストは最初の反復時に動くため、
          // 待機処理はコンテキストから外れます。このため AgentCore はイテレーターも結び付けます。
          const stream = await runWithRetryWaitObserver(
            (e) => waits.push(e),
            () =>
              chat.sendMessageStream(
                'test-model',
                { message: 'test' },
                'prompt-wait-unbound',
              ),
          );
          await collectStreamWithFakeTimers(stream, 2_000);
          expect(
            mockContentGenerator.generateContentStream,
          ).toHaveBeenCalledTimes(2);
          expect(waits).toEqual([]);
        } finally {
          mockRetryWithBackoff.mockImplementation(async (apiCall) => apiCall());
          vi.useRealTimers();
        }
      });
    });
  });

  /** Assert the first part's text of each leading history entry. （履歴の先頭から各項目について、最初の要素のテキストを検証します。） */
  const expectTurnTexts = (history: Content[], texts: string[]) =>
    texts.forEach((text, i) => expect(history[i]?.parts?.[0]?.text).toBe(text));

  it('should correctly retry and append to an existing history mid-conversation', async () => {
    chat.setHistory([userText('First question'), modelText('First answer')]);
    streamMock()
      .mockImplementationOnce(async () => streamOf(textChunk('')))
      .mockImplementationOnce(async () => textStream('Second answer'));

    await sendDrain('Second question', 'prompt-id-retry-existing');

    const history = chat.getHistory();
    expect(history.length).toBe(4);
    expect(mockLogContentRetry).toHaveBeenCalledTimes(1);
    expectTurnTexts(history, [
      'First question',
      'First answer',
      'Second question',
      'Second answer',
    ]);
  });

  it('should retry if the model returns a completely empty stream (no chunks)', async () => {
    streamMock()
      .mockImplementationOnce(async () => streamOf())
      .mockImplementationOnce(async () =>
        textStream('Successful response after empty'),
      );

    const chunks = await sendCollect(
      'test empty stream',
      'prompt-id-empty-stream',
    );

    expectStreamCalls(2);
    expect(hasChunkText(chunks, 'Successful response after empty')).toBe(true);
    const history = chat.getHistory();
    expect(history.length).toBe(2);
    expectTurnTexts(history, [
      'test empty stream',
      'Successful response after empty',
    ]);
  });
  it('should queue a subsequent sendMessageStream call until the first stream is fully consumed', async () => {
    let continueFirstStream!: () => void;
    const firstStreamContinuePromise = new Promise<void>((resolve) => {
      continueFirstStream = resolve;
    });
    mockStreamsOnce(
      (async function* () {
        yield textChunk('first response part 1');
        await firstStreamContinuePromise; // Pause the stream（ストリームを一時停止します。）
        yield textChunk(' part 2', 'STOP');
      })(),
      textStream('second response'),
    );

    // With the first stream paused after one chunk, the second call blocks:
    // only one API call is made.
    //
    // 日本語
    // 一回目のストリームを一つ目のチャンクの後で止めると、二回目の呼び出しは待機します。
    // API 呼び出しは一回だけです。
    const firstStream = await send('first', 'prompt-1');
    await firstStream.next();
    const secondStreamPromise = send('second', 'prompt-2');
    expectStreamCalls(1);

    // Unblock and finish the first stream (rest, then iterator end).
    //
    // 日本語
    // 待機を解除して最初のストリームを完了させます。rest が届いた後に反復が終わります。
    continueFirstStream();
    await firstStream.next();
    await firstStream.next();

    // Consuming the second stream makes its API call, then recordHistory.
    //
    // 日本語
    // 二回目のストリームを読み取ると、対応する API 呼び出しの後に recordHistory を実行します。
    const secondStream = await secondStreamPromise;
    await secondStream.next();
    expectStreamCalls(2);
    await secondStream.next();

    const history = chat.getHistory();
    expect(history.length).toBe(4);
    expect(history[3]?.parts?.[0]?.text).toBe('second response');
  });

  describe('Model Resolution', () => {
    const mockResponse = textChunk('response', 'STOP');

    it('should pass the requested model through to generateContentStream', async () => {
      vi.mocked(mockConfig.getModel).mockReturnValue('gemini-pro');
      streamMock().mockImplementation(async () => streamOf(mockResponse));

      await sendDrain('test', 'prompt-id-res3');

      expect(mockContentGenerator.generateContentStream).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'test-model' }),
        'prompt-id-res3',
      );
    });
  });

  // Protocol-leak retry fixtures for the cases below.
  //
  // 日本語
  // プロトコルの内部形式が出力に混ざった場合の再試行を、以下のフィクスチャーで検証します。
  const FINAL = 'Successful final response';
  const ANALYSIS_LEAK =
    'lysis>failed scratch</analysis>' +
    '<summary>FAILED_ATTEMPT_SHOULD_BE_DISCARDED</summary>';
  /** Leaked `read_file` call JSON followed by closing protocol tags. （応答に混入した read_file 呼び出しの JSON に、プロトコルの終了タグが続くデータです。） */
  const leakedToolJson = (gap = '\n') =>
    JSON.stringify([{ name: 'read_file', file_path: 'a.ts' }]) +
    `${gap}</parameter>\n</function>\n`;
  const readFileCall = () =>
    fnCall('read_file', { file_path: 'a.ts' }, 'call-1');
  const readFilePreparation = () => [
    { callId: 'call-1', toolName: 'read_file' },
  ];
  const finishOnlyChunk = () =>
    ({
      candidates: [{ finishReason: 'STOP' }],
    }) as unknown as GenerateContentResponse;
  /** Every part the CHUNK events carried, in order. （CHUNK イベントが運んだ全ての要素を、出現順に返します。） */
  const chunkParts = (events: StreamEvent[]) =>
    events
      .filter((event) => event.type === StreamEventType.CHUNK)
      .flatMap((event) => event.value.candidates?.[0]?.content?.parts ?? []);

  /** Queue `streams`, send 'test' on a recording chat, collect the events. （streams を順に返すようにし、記録器付きのチャットで test を送信してイベントを集めます。） */
  async function sendRecording(
    promptId: string,
    ...streams: Array<AsyncGenerator<GenerateContentResponse>>
  ) {
    const recordAssistantTurn = vi.fn();
    const target = chatWithRecorder(recordAssistantTurn);
    mockStreamsOnce(...streams);
    const events = await sendCollect('test', promptId, target);
    return { events, target, recordAssistantTurn };
  }

  function expectRecordedOnce(
    recordAssistantTurn: ReturnType<typeof vi.fn>,
    message: unknown,
  ) {
    expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
    expect(recordAssistantTurn.mock.calls[0]?.[0].message).toEqual(message);
  }

  /** One retry; only FINAL reached the caller, history and the recorder. （再試行は一回です。呼び出し元、履歴、記録器には FINAL だけが届きました。） */
  function expectRetriedToFinal({
    events,
    target,
    recordAssistantTurn,
  }: Awaited<ReturnType<typeof sendRecording>>) {
    expectStreamCalls(2);
    expect(hasRetry(events)).toBe(true);
    expect(chunkParts(events)).toEqual([{ text: FINAL }]);
    expect(target.getLastModelMessageText()).toBe(FINAL);
    expectRecordedOnce(recordAssistantTurn, [{ text: FINAL }]);
  }

  it.each([false, true])(
    'discards failed partials on retry with an un-aborted signal present: %s',
    async (withSignal) => {
      const controller = new AbortController();
      const recordAssistantTurn = vi.fn();
      const recordingChat = chatWithRecorder(recordAssistantTurn);
      // Attempt 1 yields a valid chunk, then an invalid (empty) one that
      // triggers the retry; attempt 2 succeeds.
      //
      // 日本語
      // 一回目は有効なチャンクを出した後、無効な空のチャンクを出します。
      // これにより再試行し、二回目で成功します。
      mockStreamsOnce(
        streamOf(
          textChunk('This valid part should be discarded'),
          textChunk(''),
        ),
        textStream(FINAL),
      );

      const stream = await recordingChat.sendMessageStream(
        'test-model',
        {
          message: 'test',
          ...(withSignal ? { config: { abortSignal: controller.signal } } : {}),
        },
        'prompt-id-discard-test',
      );
      const events = await collect(stream);

      expect(controller.signal.aborted).toBe(false);
      expect(recordAssistantTurn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: [{ text: FINAL }] }),
      );
      expectStreamCalls(2);
      expect(hasRetry(events)).toBe(true);
      const text = soleModelTurn(recordingChat).parts![0]!.text;
      expect(text).toBe(FINAL);
      expect(text).not.toContain('This valid part should be discarded');
    },
  );

  it('discards a completed protocol-tagged response and retries before persistence', async () => {
    const { events, target, recordAssistantTurn } = await sendRecording(
      'prompt-id-protocol-leak',
      streamOf(textChunk('<ana'), textChunk(ANALYSIS_LEAK, 'STOP')),
      textStream(FINAL),
    );

    expectStreamCalls(2);
    expect(hasRetry(events)).toBe(true);
    expect(
      chunkParts(events)
        .map((part) => part.text ?? '')
        .join(''),
    ).toBe(FINAL);
    expect(target.getLastModelMessageText()).toBe(FINAL);
    expectRecordedOnce(recordAssistantTurn, [{ text: FINAL }]);
  });

  it.each([
    {
      name: 'array with a different first argument key',
      leakedJson: JSON.stringify([
        {
          file_path: 'a.ts',
          prompt: 'Create the node.',
          name: 'create_node',
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
        {
          name: 'read_ref',
          prompt: 'Read the reference.',
          subagent_type: 'general-purpose',
          run_in_background: true,
        },
      ]),
      trailingText: '',
      finishWithContent: false,
    },
    {
      name: 'single object with trailing prose',
      leakedJson: JSON.stringify({ command: 'ls', name: 'run_shell_command' }),
      trailingText: 'Let me continue.',
      finishWithContent: true,
    },
  ])(
    'retries a JSON tool protocol leak: $name',
    async ({ leakedJson, trailingText, finishWithContent }) => {
      const leakedText =
        leakedJson + '\n</parameter>\n</function>\n' + trailingText;
      const leakedResponses = [
        modelChunk([
          { text: '...', thought: true },
          { text: leakedText.slice(0, 40) },
        ]),
        textChunk(leakedText.slice(40), finishWithContent ? 'STOP' : undefined),
      ];
      if (!finishWithContent) leakedResponses.push(finishOnlyChunk());
      expectRetriedToFinal(
        await sendRecording(
          'prompt-id-json-tool-protocol-leak',
          streamOf(...leakedResponses),
          streamOf(stopResponse([{ text: FINAL }])),
        ),
      );
    },
  );

  it.each([
    [JSON.stringify([{ name: 'example', value: 1 }]), 8, 1],
    ['[1,2,3]', 2, 2],
  ])(
    'preserves an ordinary leading JSON array: %s',
    async (response, splitAt, expectedTextChunks) => {
      mockStreamsOnce(
        streamOf(
          modelChunk([
            { text: 'thinking', thought: true },
            { text: response.slice(0, splitAt) },
          ]),
          stopResponse([{ text: response.slice(splitAt) }]),
        ),
      );

      // Read each chunk's text as it streams: chunk objects are updated
      // later, so reading them after collection would differ.
      //
      // 日本語
      // チャンクのテキストは、配信された時点で読み取ります。チャンクオブジェクトは
      // 後から更新されるので、収集した後で読むと値が変わります。
      const stream = await send('test', 'prompt-id-json-array-literal');
      const events: StreamEvent[] = [];
      const streamedTextChunks: string[] = [];
      for await (const event of stream) {
        events.push(event);
        if (event.type !== StreamEventType.CHUNK) continue;
        const text = (event.value.candidates?.[0]?.content?.parts ?? [])
          .filter((part) => !part.thought)
          .map((part) => part.text ?? '')
          .join('');
        if (text) streamedTextChunks.push(text);
      }

      expectStreamCalls(1);
      expect(hasRetry(events)).toBe(false);
      expect(streamedTextChunks).toHaveLength(expectedTextChunks);
      expect(chunkParts(events).find((part) => part.thought)?.text).toBe(
        'thinking',
      );
      expect(streamedTextChunks.join('')).toBe(response);
      expect(chat.getLastModelMessageText()).toBe(response);
    },
  );

  it('releases buffered JSON through a finish-only chunk without leaked tags', async () => {
    const response = JSON.stringify([{ name: 'example', value: 1 }]);
    mockStreamsOnce(
      streamOf(
        textChunk(response.slice(0, 12)),
        textChunk(response.slice(12)),
        finishOnlyChunk(),
      ),
    );

    const events = await sendCollect('test', 'prompt-id-json-finish-only');

    expectStreamCalls(1);
    expect(hasRetry(events)).toBe(false);
    const emittedParts = chunkParts(events);
    const emittedText = emittedParts
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('');
    expect(emittedText).toBe(response);
    expect(chat.getLastModelMessageText()).toBe(response);
    expect(chat.getHistory().at(-1)?.parts).toEqual(emittedParts);
  });

  it.each(['preparation', 'function call'] as const)(
    'retries when a %s interrupts a partial JSON protocol leak',
    async (middleChunkType) => {
      const leakedText = leakedToolJson();
      const preparation = middleChunkType === 'preparation';
      const middleResponse = modelChunk(preparation ? [] : [readFileCall()]);
      if (preparation) {
        setToolCallPreparations(middleResponse, readFilePreparation());
      }
      expectRetriedToFinal(
        await sendRecording(
          'prompt-id-interrupted-json-tool-protocol-leak',
          streamOf(
            textChunk(leakedText.slice(0, 12)),
            middleResponse,
            stopResponse([{ text: leakedText.slice(12) }]),
          ),
          streamOf(stopResponse([{ text: FINAL }])),
        ),
      );
    },
  );

  it.each([true, false])(
    'preserves leading JSON when a tool call ends without a finish reason (tool call first: %s)',
    async (toolCallFirst) => {
      const response = JSON.stringify([{ name: 'example', value: 1 }]);
      const functionCallPart = readFileCall();
      const call = modelChunk([functionCallPart]);
      const [head, tail] = [response.slice(0, 12), response.slice(12)].map(
        (text) => textChunk(text),
      );
      const { events, target, recordAssistantTurn } = await sendRecording(
        `prompt-id-json-tool-call-no-finish-${toolCallFirst}`,
        streamOf(
          ...(toolCallFirst ? [call, head!, tail!] : [head!, call, tail!]),
        ),
      );

      expectStreamCalls(1);
      expect(hasRetry(events)).toBe(false);
      const emittedParts = chunkParts(events);
      expect(target.getHistory().at(-1)?.parts).toEqual(emittedParts);
      expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
      const recordedParts = recordAssistantTurn.mock.calls[0]?.[0]
        .message as Part[];
      for (const parts of [emittedParts, recordedParts]) {
        expect(parts.filter((part) => part.functionCall)).toEqual([
          functionCallPart,
        ]);
        expect(
          parts
            .filter((part) => part.text)
            .map((part) => part.text)
            .join(''),
        ).toBe(response);
      }
    },
  );

  it.each([false, true])(
    'keeps leading JSON before a later structured tool call (preparation: %s)',
    async (withPreparation) => {
      const response = JSON.stringify([{ name: 'example', value: 1 }]);
      const preparationResponse = modelChunk([]);
      setToolCallPreparations(preparationResponse, readFilePreparation());
      const usageResponse = {
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      } as GenerateContentResponse;
      const responses = [textChunk(response), usageResponse];
      if (withPreparation) responses.push(preparationResponse);
      responses.push(stopResponse([readFileCall()]));
      mockStreamsOnce(streamOf(...responses));

      const events = await sendCollect(
        'test',
        'prompt-id-json-before-tool-call',
      );

      const emittedPreparations = events
        .filter((event) => event.type === StreamEventType.CHUNK)
        .flatMap((event) => getToolCallPreparations(event.value));
      expect(
        events.some(
          (event) =>
            event.type === StreamEventType.CHUNK &&
            event.value.usageMetadata?.promptTokenCount === 10 &&
            event.value.usageMetadata.candidatesTokenCount === 2,
        ),
      ).toBe(true);
      expect(emittedPreparations).toEqual(
        withPreparation ? readFilePreparation() : [],
      );
      for (const parts of [
        chunkParts(events),
        chat.getHistory().at(-1)?.parts ?? [],
      ]) {
        expect(parts.findIndex((part) => part.text === response)).toBe(0);
        expect(parts.findIndex((part) => part.functionCall)).toBe(1);
      }
    },
  );

  it('does not retry after a structured tool call has already been emitted', async () => {
    const { events, target, recordAssistantTurn } = await sendRecording(
      'prompt-id-tool-call-before-json-protocol-leak',
      streamOf(
        modelChunk([readFileCall()]),
        stopResponse([{ text: leakedToolJson() }]),
      ),
      streamOf(stopResponse([{ text: 'Unexpected retry response' }])),
    );

    expectStreamCalls(1);
    expect(hasRetry(events)).toBe(false);
    const emittedParts = chunkParts(events);
    expect(emittedParts).toEqual([readFileCall()]);
    expect(target.getHistory().at(-1)?.parts).toEqual(emittedParts);
    expectRecordedOnce(recordAssistantTurn, emittedParts);
  });

  it.each([
    [
      'does not reject normal HTML or protocol tag names in prose',
      '<details><summary>Title</summary></details> ' +
        'Use the literal <analysis> tag in this example.',
      'prompt-id-protocol-literal',
    ],
    [
      'does not reject closing protocol tags inside a JSON string',
      JSON.stringify({ example: '} </parameter></function> text' }),
      'prompt-id-json-protocol-literal',
    ],
  ])('%s', async (_title, response, promptId) => {
    mockStreamsOnce(textStream(response));

    const events = await sendCollect('test', promptId);

    expect(hasRetry(events)).toBe(false);
    expect(chat.getLastModelMessageText()).toBe(response);
  });

  it.each([
    [
      'retries leaked JSON before a structured tool call',
      '\n',
      'STOP',
      'prompt-id-json-leak-before-tool-call',
    ],
    [
      'retries leaked JSON without a finish reason via the post-stream leak guard',
      '\n\n',
      undefined,
      'prompt-id-json-leak-no-finish-reason',
    ],
  ] as const)(
    '%s',
    fakeTimers(async (_title, gap, finishReason, promptId) => {
      mockStreamsOnce(
        streamOf(
          textChunk(leakedToolJson(gap)),
          modelChunk([readFileCall()], finishReason),
        ),
        streamOf(stopResponse([{ text: FINAL }])),
      );

      const events = await collectAdvancing(await send('test', promptId));

      expectStreamCalls(2);
      const emittedParts = chunkParts(events);
      expect(emittedParts).toEqual([{ text: FINAL }]);
      expect(chat.getHistory().at(-1)?.parts).toEqual(emittedParts);
    }),
  );

  it('retries a protocol-tagged turn even when the leaked attempt also contains a tool call', async () => {
    vi.useFakeTimers();
    const recordAssistantTurn = vi.fn();
    const target = chatWithRecorder(recordAssistantTurn);
    const earlier = () => [
      userText('earlier user turn'),
      modelText('earlier model turn'),
    ];
    target.setHistory(earlier());
    mockStreamsOnce(
      streamOf(
        textChunk('<ana'),
        modelChunk(
          [
            { text: ANALYSIS_LEAK },
            fnCall(
              'read_file',
              { path: '/tmp/leaked.txt' },
              'call_protocol_leak_should_retry',
            ),
          ],
          'STOP',
        ),
      ),
      textStream(FINAL),
    );

    const events = await collectAdvancing(
      await send('test', 'prompt-id-protocol-leak-tool-call', target),
    );

    expectStreamCalls(2);
    expect(hasRetry(events)).toBe(true);
    const emittedParts = chunkParts(events);
    expect(emittedParts.some((part) => part.functionCall)).toBe(false);
    expect(emittedParts.map((part) => part.text ?? '').join('')).toBe(FINAL);
    expect(target.getLastModelMessageText()).toBe(FINAL);
    const history = target.getHistory();
    expect(history).toEqual([...earlier(), userText('test'), modelText(FINAL)]);
    expect(
      history.some((turn) => turn.parts?.some((part) => part.functionCall)),
    ).toBe(false);
    expectRecordedOnce(recordAssistantTurn, [{ text: FINAL }]);
  });

  describe('stripThoughtsFromHistory', () => {
    it('should strip thought parts from history and drop thought-only entries', () => {
      chat.setHistory([
        userText('question'),
        content(
          'model',
          { text: 'thinking', thought: true },
          { text: 'answer' },
        ),
        content('model', { text: 'more thinking', thought: true }),
      ]);

      chat.stripThoughtsFromHistory();

      expect(chat.getHistory()).toEqual([
        userText('question'),
        modelText('answer'),
      ]);
    });
  });

  describe('stripOrphanedUserEntriesFromHistory', () => {
    const compressedWithImage = () =>
      composePostCompactHistory(
        [
          {
            role: 'user',
            parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }],
          },
        ],
        'Summary.',
        { maxFiles: 0 },
      );
    it('keeps real turns in numeric forks before attachment curation merges them', async () => {
      const compacted = await composePostCompactHistory([], 'Summary.', {
        maxFiles: 0,
        planModeActive: true,
      });
      const pending = userText('A real follow-up.');
      const done = modelText('Done.');
      chat.setHistory([...compacted, pending, done]);
      expect(selectForkHistory(chat.getHistoryForForkWindow(), 1)).toEqual([
        pending,
        done,
      ]);
      expect(JSON.stringify(chat.getHistory())).toBe(
        JSON.stringify([...compacted, pending, done]),
      );
      chat.setHistory(compacted);
      expect(JSON.stringify(chat.getHistoryForForkWindow())).toBe(
        JSON.stringify(compacted),
      );
    });

    it('preserves the original compressed layout in constructors and history replacement', async () => {
      const compacted = await compressedWithImage();
      const wire = JSON.stringify(compacted);
      const restored = new LlmChat(mockConfig, {}, compacted);
      for (const target of [restored, chat]) {
        target.setHistory(compacted);
        expect(detectTurnInterruption(target.getHistory())).toEqual({
          kind: 'none',
        });
        expect(target.stripOrphanedUserEntriesFromHistory()).toEqual([]);
        expect(JSON.stringify(target.getHistory())).toBe(wire);
      }
      expect(compacted).toHaveLength(3);
      restored.truncateHistory(2);
      const input = userText('Real failed input after truncation.');
      restored.addHistory(input);
      expect(restored.stripOrphanedUserEntriesFromHistory()).toEqual([input]);
    });

    it.each([
      '<background-tasks>\nExplain this tag.',
      'Recently accessed file (full current content embedded):\n\n## /tmp/a.ts\n\n```\nconst a = 1;\n```',
    ])(
      'preserves context while replaying real heading-shaped input: %s',
      async (text) => {
        const compacted = await compressedWithImage();
        const pending = userText(text);
        chat.setHistory([...compacted, pending]);
        expect(detectTurnInterruption(chat.getHistory())).toEqual({
          kind: 'interrupted_prompt',
          parts: pending.parts,
        });
        expect(chat.stripOrphanedUserEntriesFromHistory()).toEqual([pending]);
        expect(chat.getHistory()).toEqual(compacted);
        expect(detectTurnInterruption(chat.getHistory())).toEqual({
          kind: 'none',
        });
      },
    );

    it.each([0, 48, 49, 60, 200])(
      'keeps recovery consistent with full history and retains all %s notifications and agent replies',
      async (count) => {
        const compacted = await compressedWithImage();
        const notifications = Array.from({ length: count }, () =>
          userText('<task-notification>Done.</task-notification>'),
        );
        const agent = userText(
          formatAgentMessageModelText({
            displayText: 'done',
            author: { agentId: 'agent-1', name: 'worker' },
            runId: 'run-1',
            status: 'completed',
          }),
        );
        const pending = userText('Real failed input.');
        const call = content('model', fnCall('read_file', {}, 'pending-call'));
        const tails = [
          notifications,
          [pending, ...notifications],
          [pending, ...notifications, agent],
          [pending, ...notifications, agent, ...notifications],
          [call, ...notifications, agent],
        ];
        const expectedKinds = [
          'none',
          'interrupted_prompt',
          'none',
          count ? 'interrupted_prompt' : 'none',
          'interrupted_turn',
        ];
        for (const [index, tail] of tails.entries()) {
          chat.setHistory([...compacted, ...tail]);
          const full = detectTurnInterruption(chat.getHistory());
          const window = chat.getHistoryForRecovery(50);
          expect(window).toHaveLength(tail.length);
          const bounded = detectTurnInterruption(window);
          expect(full.kind).toBe(expectedKinds[index]);
          expect(bounded.kind).toBe(full.kind);
          expect(bounded).toEqual(full);
        }
      },
    );

    const earlier = () => [
      userText('earlier prompt'),
      modelText('earlier response'),
    ];

    it('should pop a single trailing user entry', () => {
      const kept = () => [
        userText('first message'),
        modelText('first response'),
      ];
      chat.setHistory([...kept(), userText('orphaned message')]);

      const strippedEntries = chat.stripOrphanedUserEntriesFromHistory();

      expect(chat.getHistory()).toEqual(kept());
      expect(strippedEntries).toEqual([userText('orphaned message')]);
    });

    it('should pop multiple trailing user entries', () => {
      const kept = () => [
        userText('query'),
        content('model', fnCall('tool', {})),
      ];
      const orphans = () => [
        userText('IDE context'),
        content('user', fnResponse('tool', { result: 'ok' })),
      ];
      chat.setHistory([...kept(), ...orphans()]);

      const strippedEntries = chat.stripOrphanedUserEntriesFromHistory();

      expect(chat.getHistory()).toEqual(kept());
      expect(strippedEntries).toEqual(orphans());
    });

    const reminder = (body: string) =>
      userText(`${SYSTEM_REMINDER_OPEN}\n${body}\n</system-reminder>`);
    const AGENT_PAYLOAD = {
      displayText: 'done',
      author: { agentId: 'agent-1', name: 'claude-B' },
      runId: 'run-1',
      status: 'completed' as const,
    };
    const agentEnvelope = () =>
      userText(formatAgentMessageModelText(AGENT_PAYLOAD));

    it.each<[string, Content[], Content[]]>([
      [
        'preserves the startup reminder when stripping a failed first prompt',
        [reminder('ctx'), userText('failed first prompt')],
        [reminder('ctx')],
      ],
      // drainPendingAddedMcpToolsReminder's entry must survive a failed
      // prompt's pop: the tool is already in announcedDeferredToolNames, so
      // the announcement can't be re-queued and would be lost forever.
      //
      // 日本語
      // プロンプトの失敗で履歴の末尾を除く際も、drainPendingAddedMcpToolsReminder の項目は残す必要があります。
      // ツールはすでに announcedDeferredToolNames に登録されており、
      // この通知を再登録できないため、削除すると失われます。
      [
        'preserves a mid-history MCP added-tool reminder when a later prompt fails',
        [...earlier(), reminder('added: foo'), userText('failed prompt')],
        [...earlier(), reminder('added: foo')],
      ],
      // Plan-mode (and subagent/memory) reminders are an extra part of the
      // prompt's own Content. Matching parts[0] alone would keep the prompt,
      // leaking it into the next turn via appendCuratedContent; the entry is
      // popped because not every part is a reminder.
      //
      // 日本語
      // 計画モード、サブエージェント、メモリの通知は、プロンプトと同じ Content に追加した要素です。
      // parts[0] だけで判定すると失敗したプロンプトが残り、
      // appendCuratedContent 経由で次のターンに混ざります。
      // 通知でない要素を含むため、この項目は取り除きます。
      [
        'pops a failed turn whose reminder shares a Content with the prompt',
        [
          ...earlier(),
          content(
            'user',
            {
              text: `${SYSTEM_REMINDER_OPEN}\nPlan mode is active.\n</system-reminder>`,
            },
            { text: 'the actual user prompt' },
          ),
        ],
        earlier(),
      ],
      // A resumed agent_message record is its own user entry; a later
      // failed prompt must not take it along.
      //
      // 日本語
      // 再開で復元した agent_message の記録は独立したユーザー項目です。
      // 後のプロンプトが失敗した場合も、一緒に取り除いてはいけません。
      [
        'preserves a trailing session agent envelope entry',
        [...earlier(), agentEnvelope(), userText('failed prompt')],
        [...earlier(), agentEnvelope()],
      ],
      [
        'pops a failed prompt that carried a spliced agent envelope',
        [
          ...earlier(),
          content(
            'user',
            { text: formatAgentMessageModelText(AGENT_PAYLOAD) },
            { text: 'the actual user prompt' },
          ),
        ],
        earlier(),
      ],
      [
        'should be a no-op when last entry is a model response',
        [userText('hello'), modelText('hi')],
        [userText('hello'), modelText('hi')],
      ],
      ['should handle empty history', [], []],
    ])('%s', (_title, history, expected) => {
      chat.setHistory(history);
      chat.stripOrphanedUserEntriesFromHistory();
      expect(chat.getHistory()).toEqual(expected);
    });
  });

  describe('partial-push marker invariants on history mutation', () => {
    // Every history mutation (six sites below) must clear the partial-push
    // markers, or a stale `pendingPartialAssistantTurnIndex` could line up
    // with an unrelated model turn and make `popPendingPartialAssistantTurn`
    // splice the WRONG entry, losing a real response. The markers live only
    // within one sendMessageStream call (its `finally` flushes the record and
    // calls `clearPendingPartialState()`), so they are planted through the
    // private fields; each site must reset both in lockstep.
    //
    // 日本語
    // 履歴を変更する処理（以下の六箇所）は、途中の出力を追加した印を消す必要があります。
    // 古い pendingPartialAssistantTurnIndex が無関係なモデルターンと同じ位置を指すと、
    // popPendingPartialAssistantTurn が誤った項目を
    // 取り除き、実際の応答が失われます。この印は一回の sendMessageStream の中でだけ有効です。
    // finally が保留中の記録を書き出し、clearPendingPartialState() を呼びます。
    // このためテストでは private フィールドに値を直接設定し、
    // それぞれの箇所が両方の値を一緒にリセットすることを検証します。
    type PrivateFields = {
      pendingPartialAssistantTurnIndex: number | null;
      pendingPartialAssistantRecord: unknown;
    };
    function plantMarkers(c: LlmChat): void {
      const internal = c as unknown as PrivateFields;
      internal.pendingPartialAssistantTurnIndex = 0;
      internal.pendingPartialAssistantRecord = {
        model: 'test-model',
        message: [fnCall('t', {}, 'call_test')],
      };
    }
    const markers = (c: LlmChat) => {
      const internal = c as unknown as PrivateFields;
      return {
        idx: internal.pendingPartialAssistantTurnIndex,
        record: internal.pendingPartialAssistantRecord,
      };
    };

    it.each<[string, (c: LlmChat) => unknown]>([
      [
        'clearHistory() clears the partial-push markers',
        (c) => c.clearHistory(),
      ],
      // addHistory belongs between sends: with markers active it is a
      // violation that logs a warn (caller diagnosable), then clears them.
      //
      // 日本語
      // addHistory は送信と送信の間に呼びます。印が残る状態での呼び出しは規約違反なので、
      // 呼び出し元を特定できるよう警告を残し、印を消します。
      [
        'addHistory() clears the partial-push markers (violation path)',
        (c) => c.addHistory(userText('between sends')),
      ],
      [
        'setHistory() clears the partial-push markers',
        (c) => c.setHistory([userText('replacement')]),
      ],
      [
        'truncateHistory() clears the partial-push markers',
        (c) => c.truncateHistory(1),
      ],
      [
        'stripThoughtsFromHistory() clears the partial-push markers',
        (c) => c.stripThoughtsFromHistory(),
      ],
      // The tail is a model turn, so the strip is a no-op on history, but
      // the marker reset must still fire so all six sites stay uniform.
      //
      // 日本語
      // 末尾がモデルターンなので、除去処理では履歴は変わりません。
      // 六箇所で扱いをそろえるため、印のリセットはこの場合も必要です。
      [
        'stripOrphanedUserEntriesFromHistory() clears the partial-push markers',
        (c) => c.stripOrphanedUserEntriesFromHistory(),
      ],
    ])('%s', (_title, mutate) => {
      chat.setHistory([
        userText('kick off'),
        content('model', fnCall('t', {}, 'x')),
      ]);
      plantMarkers(chat);
      expect(markers(chat).idx).toBe(0);

      mutate(chat);

      expect(markers(chat).idx).toBeNull();
      expect(markers(chat).record).toBeNull();
    });
  });

  describe('repairOrphanedToolUseTurns', () => {
    // The inverse of strip: a `model[functionCall]` without a matching next
    // `user[functionResponse]` gets a synthesized error response, closing the
    // tool_use ↔ tool_result invariant for residual races (`--resume` of a
    // crash, Ctrl+Y mid-tool, abort before submitQuery, manual JSONL edits).
    //
    // 日本語
    // 末尾を除く処理とは反対に、対応する user[functionResponse] が直後にない
    // model[functionCall] に仮のエラー応答を補い、
    // 競合などが残した tool_use と tool_result の欠けた組を完成させます。
    // クラッシュ後の --resume、ツール実行中の Ctrl+Y、submitQuery 前の中断、JSONL の手動編集などが対象です。
    const readCall = (id: string, args: Record<string, unknown> = {}) =>
      fnCall('read_file', args, id);
    /** A model turn with one `read_file` call per id. （ID ごとに一つの read_file 呼び出しを含むモデルターンです。） */
    const callTurn = (...ids: string[]) =>
      content('model', ...ids.map((id) => readCall(id)));
    /** A user turn answering `id` with `output`, then `rest`. （id に output で応答し、その後に rest が続くユーザーターンです。） */
    const resultTurn = (id: string, output: string, ...rest: Part[]) =>
      content('user', fnResponse('read_file', { output }, id), ...rest);
    /** Set `history`, repair it, return the result and the new history. （history を設定して補修し、補修の結果と新しい履歴を返します。） */
    function repair(
      history: Content[],
      ...args: Parameters<LlmChat['repairOrphanedToolUseTurns']>
    ) {
      chat.setHistory(history);
      const result = chat.repairOrphanedToolUseTurns(...args);
      return { result, history: chat.getHistory() };
    }

    it('reports synthesized ids back through getSynthesizedRepairCallIds', () => {
      chat.setHistory([
        userText('open /tmp/a.txt'),
        callTurn('call-rt'),
        userText('unrelated'),
      ]);

      expect(chat.repairOrphanedToolUseTurns().injected).toEqual([
        { callId: 'call-rt', name: 'read_file' },
      ]);
      // Nothing else binds the shape `applyRepair` synthesizes to the shape
      // `isSynthesizedRepairPart` accepts. If the two drift, a late real
      // result stops replacing the placeholder and #15297 silently returns.
      //
      // 日本語
      // applyRepair が作る形式と isSynthesizedRepairPart が受け入れる形式の一致を確認するのは、このテストだけです。
      // 両者がずれると、遅れて届いた実際の結果が
      // 仮の応答を置き換えなくなり、#15297 が検知されずに再発します。
      expect(chat.getSynthesizedRepairCallIds()).toEqual(new Set(['call-rt']));
    });

    it('keeps a tool result adjacent across a removable degraded placeholder', () => {
      const history = [
        userText('open /tmp/a.txt'),
        content('model', readCall('call-1', { path: '/tmp/a.txt' })),
        modelText('(request timeout)'),
        resultTurn('call-1', 'ok'),
        resultTurn('call-1', 'ok'),
      ];
      const expectedHistory = structuredClone(history.slice(0, 4));
      chat.setHistory(history);

      expect(chat.repairOrphanedToolUseTurns()).toEqual({
        injected: [],
        droppedDuplicates: [{ callId: 'call-1', name: 'read_file' }],
      });
      expect(chat.repairOrphanedToolUseTurns()).toEqual({
        injected: [],
        droppedDuplicates: [],
      });
      expect(chat.getHistory()).toEqual(expectedHistory);
      expect(chat.getHistory(true)).toEqual([
        expectedHistory[0],
        expectedHistory[1],
        expectedHistory[3],
      ]);
    });

    it('injects a synthetic functionResponse for a trailing tool_use (Race B/C)', () => {
      // --resume after a crash between the partial-tool_use push and the
      // scheduler's tool_result: the first API call would 400 without repair.
      //
      // 日本語
      // 途中の tool_use を履歴へ追加してからスケジューラーが tool_result を送るまでの間にクラッシュし、--resume します。
      // 補修しないと、最初の API 呼び出しは HTTP 400 になります。
      const { result, history } = repair([
        userText('open /tmp/a.txt'),
        content('model', readCall('call_crash_A', { path: '/tmp/a.txt' })),
      ]);

      expect(result.injected).toEqual([
        { callId: 'call_crash_A', name: 'read_file' },
      ]);
      expect(history.length).toBe(3);
      expect(history[2]!.role).toBe('user');
      const fr = history[2]!.parts![0]!.functionResponse;
      expect(fr?.id).toBe('call_crash_A');
      expect(fr?.name).toBe('read_file');
      expect(fr?.response?.['error']).toMatch(/interrupted/i);
    });

    it('preserves selected call ids instead of synthesizing a response', () => {
      const { result, history } = repair(
        [
          userText('ask'),
          content('model', fnCall('ask_user_question', {}, 'call_auq')),
        ],
        undefined,
        { preserveCallIds: new Set(['call_auq']) },
      );

      expect(result.injected).toEqual([]);
      expect(history).toHaveLength(2);
    });

    it('hoists synthetic functionResponse to the front of an existing user turn (Race A)', () => {
      // Ctrl+Y race: strip keeps model[functionCall] (tail is model) and
      // Retry pushes a fresh user turn. The synthetic response is spliced onto
      // that turn (no stray turn between) BEFORE the text: Anthropic-compatible
      // backends need tool_result first (upstream's `hoistToolResults`), else
      // the "tool_use_id ... must have a corresponding tool_use block" 400
      // this PR escapes returns.
      //
      // 日本語
      // Ctrl+Y の競合では、末尾がモデルのため除去処理は model[functionCall] を残し、
      // 再試行で新しいユーザーターンを追加します。仮の結果は別のターンを挟まず、
      // そのユーザーターンのテキストより前に挿入します。Anthropic 互換の
      // バックエンドでは tool_result が先頭に必要です。上流の hoistToolResults も同様です。
      // この順でなければ、tool_use_id に対応する tool_use ブロックが必要だという HTTP 400 が
      // 再び発生します。この修正はそれを防ぎます。
      const { result, history } = repair([
        userText('open /tmp/a.txt'),
        content('model', readCall('call_race_A', { path: '/tmp/a.txt' })),
        userText('retry prompt'),
      ]);

      expect(result.injected.map((e) => e.callId)).toEqual(['call_race_A']);
      expect(history.length).toBe(3);
      expect(history[2]!.role).toBe('user');
      expect(history[2]!.parts!.length).toBe(2);
      expect(history[2]!.parts![0]!.functionResponse?.id).toBe('call_race_A');
      expect(history[2]!.parts![1]).toEqual({ text: 'retry prompt' });
    });

    it('hoists synthetic functionResponse AFTER pre-existing real ones (parallel partial submit)', () => {
      // One real response already present: the missing id's synthetic goes
      // between it and the text, `[real_fr, synthetic_fr, text]` (every
      // tool_result first, real-fr order preserved).
      //
      // 日本語
      // 実際の応答が一つあるので、欠けた ID の仮の応答はその応答とテキストの間に挿入します。
      // [real_fr, synthetic_fr, text] の順とし、全ての tool_result を先頭に置きながら
      // 実際の応答の順序を保ちます。
      const parts = repair([
        userText('batch read'),
        callTurn('call_A', 'call_B'),
        resultTurn('call_A', 'a', { text: 'retry prompt' }),
      ]).history[2]!.parts!;
      expect(parts.length).toBe(3);
      expect(parts[0]!.functionResponse?.id).toBe('call_A');
      expect(parts[1]!.functionResponse?.id).toBe('call_B');
      expect(parts[2]).toEqual({ text: 'retry prompt' });
    });

    it('handles parallel tool_use turns with only some responses present', () => {
      // #4176's partial push: several parallel tool_uses closed, only some
      // submitted before Ctrl+Y. Close every missing pair without duplicating
      // A's present response.
      //
      // 日本語
      // #4176 では、複数の並列 tool_use が完了したものの、Ctrl+Y までに結果を送れたのは一部だけでした。
      // 結果が欠けた呼び出しは全て補い、
      // すでにある A の応答は重複させません。
      const { result, history } = repair([
        userText('batch read'),
        content(
          'model',
          readCall('call_A', { path: '/a' }),
          readCall('call_B', { path: '/b' }),
          readCall('call_C', { path: '/c' }),
        ),
        resultTurn('call_A', 'a-content'),
      ]);

      const injectedIds = result.injected.map((e) => e.callId);
      expect(injectedIds.sort()).toEqual(['call_B', 'call_C']);
      // Same shape: synthetics merge into the existing user turn.
      //
      // 日本語
      // 同じ形にします。仮の結果を既存のユーザーターンに組み込みます。
      expect(history.length).toBe(3);
      const fr = history[2]!.parts!.map((p) => p.functionResponse?.id);
      expect(fr).toEqual(['call_A', 'call_B', 'call_C']);
      // The real `call_A` result is kept untouched.
      //
      // 日本語
      // call_A の実際の結果はそのまま残します。
      expect(
        history[2]!.parts![0]!.functionResponse?.response?.['output'],
      ).toBe('a-content');
    });

    it('is a no-op when every tool_use already has a matching response', () => {
      // Happy path: don't churn history when the invariant already holds.
      //
      // 日本語
      // 正常系です。呼び出しと結果がすでに対応していれば、履歴を変更しません。
      const happy = [
        userText('q'),
        callTurn('call_ok'),
        resultTurn('call_ok', 'fine'),
      ];
      const { result } = repair(structuredClone(happy));

      expect(result.injected).toEqual([]);
      expect(chat.getHistory()).toEqual(happy);
    });

    it('repairs multiple non-adjacent dangling tool_uses across history', () => {
      // Forward-walk stress: dangling turns at the start AND the end are
      // repaired, without re-scanning synthetic user turns just inserted.
      //
      // 日本語
      // 順方向の走査を検証します。先頭と末尾にある対応のないターンを両方補修し、
      // 挿入したばかりの仮のユーザーターンは再走査しません。
      const { result, history } = repair([
        content('model', fnCall('glob', {}, 'early_orphan')),
        userText('second user prompt'),
        content('model', readCall('late_orphan', { path: '/x' })),
      ]);

      const injectedIds = result.injected.map((e) => e.callId);
      expect(injectedIds.sort()).toEqual(['early_orphan', 'late_orphan']);
      // early_orphan's synthetic joins the existing user turn between the
      // model entries; late_orphan gets a new trailing user turn.
      //
      // 日本語
      // early_orphan の仮の応答はモデル項目の間の既存ユーザーターンに加え、
      // late_orphan には末尾に新しいユーザーターンを追加します。
      expect(history.length).toBe(4);
      expect(history[0]!.role).toBe('model');
      expect(history[1]!.role).toBe('user');
      expect(
        history[1]!.parts!.some(
          (p) => p.functionResponse?.id === 'early_orphan',
        ),
      ).toBe(true);
      expect(history[2]!.role).toBe('model');
      expect(history[3]!.role).toBe('user');
      expect(history[3]!.parts![0]!.functionResponse?.id).toBe('late_orphan');
    });

    it('ignores model turns with no functionCall parts', () => {
      const plain = [userText('hi'), modelText('hello')];
      const { result } = repair(structuredClone(plain));

      expect(result.injected).toEqual([]);
      expect(chat.getHistory()).toEqual(plain);
    });

    it('uses caller-provided reason text', () => {
      const { history } = repair(
        [userText('q'), callTurn('cid')],
        'custom reason',
      );
      const fr = history[2]!.parts![0]!.functionResponse;
      expect((fr?.response as { error?: string })?.error).toBe('custom reason');
    });

    it('hoists the real functionResponse from a non-adjacent later user turn into the adjacent one', () => {
      // Regression for [user, model[fc], user[text], user[fr_real]]: after an
      // abort and a follow-up, the late submitQuery appends the real
      // tool_result as a SEPARATE entry. Forward scanning avoids a duplicate,
      // but Anthropic-compatible backends reject a tool_result not heading the
      // IMMEDIATELY following user message: MOVE it from [3] to [2]'s head.
      //
      // 日本語
      // [user, model[fc], user[text], user[fr_real]] の並びの回帰を検証します。
      // 中断後に次のメッセージを送ると、遅れて実行した submitQuery は実際の
      // tool_result を別の項目に追加します。先の項目を走査すれば重複する仮の結果は作りません。
      // ただし Anthropic 互換バックエンドでは、直後のユーザーメッセージの先頭に
      // tool_result がないと拒否されるため、[3] から [2] の先頭へ移動します。
      const { result, history } = repair([
        userText('open /tmp/long.txt'),
        content(
          'model',
          readCall('call_nonadjacent_real', { path: '/tmp/long.txt' }),
        ),
        userText('never mind, do something else'),
        resultTurn('call_nonadjacent_real', 'real file contents'),
      ]);

      // Relocated, not synthesized: `injected` stays empty so the
      // scheduler dedup doesn't treat the callId as synthesized.
      //
      // 日本語
      // 既存の結果を移動しただけなので、injected は空のままです。
      // これにより、スケジューラーの重複除去は、この callId を仮の結果として処理しません。
      expect(result.injected).toEqual([]);
      // The source turn held only the fr, so it empties and is removed.
      //
      // 日本語
      // 移動元には functionResponse しかなかったため、移動後に空になり、取り除きます。
      expect(history.length).toBe(3);
      // The real fr now heads the next user turn, before the text.
      //
      // 日本語
      // 実際の functionResponse が、次のユーザーターンのテキストより前に置かれます。
      expect(history[2]!.parts![0]!.functionResponse?.id).toBe(
        'call_nonadjacent_real',
      );
      expect(history[2]!.parts![0]!.functionResponse?.response).toEqual({
        output: 'real file contents',
      });
      expect(history[2]!.parts![1]).toEqual({
        text: 'never mind, do something else',
      });
    });

    it('synthesizes missing fr AND hoists real fr in a parallel tool_use mismatch', () => {
      // The real fr covers only SOME parallel callIds from a non-adjacent
      // turn, so one model turn gets both fix-ups (synthesize AND hoist).
      //
      // 日本語
      // 隣接していないターンから移す実際の functionResponse は、並列呼び出しの ID の一部しか扱っていません。
      // 一つのモデルターンに対して、仮の結果の補完と既存の結果の移動を両方行います。
      const { result, history } = repair([
        userText('fan out two reads'),
        callTurn('cid_a', 'cid_b'),
        userText('follow up'),
        resultTurn('cid_a', 'real for a'),
      ]);

      // Only the synthetic cid_b is `injected`; cid_a is hoisted.
      //
      // 日本語
      // injected に入るのは仮の cid_b だけです。cid_a は既存の結果を前に移動します。
      expect(result.injected).toEqual([{ callId: 'cid_b', name: 'read_file' }]);
      // cid_a's source turn empties and is removed: 4 → 3 entries.
      //
      // 日本語
      // cid_a の移動元のターンが空になって削除され、項目は 4 件から 3 件になります。
      expect(history.length).toBe(3);
      // Adjacent turn: synthetic fr_b, hoisted real fr_a, then the text;
      // both tool_results at the head (Anthropic wire-format invariant).
      //
      // 日本語
      // 隣接するターンには仮の fr_b、移動した実際の fr_a、テキストの順に置きます。
      // Anthropic の通信形式に従い、両方の tool_result を先頭に置きます。
      const adjacentParts = history[2]!.parts!;
      expect(adjacentParts[0]!.functionResponse?.id).toBe('cid_b');
      expect(
        adjacentParts[0]!.functionResponse?.response?.['error'],
      ).toBeDefined();
      expect(adjacentParts[1]!.functionResponse?.id).toBe('cid_a');
      expect(adjacentParts[1]!.functionResponse?.response).toEqual({
        output: 'real for a',
      });
      expect(adjacentParts[2]).toEqual({ text: 'follow up' });
    });

    it('hoists real fr but preserves the source user turn when it carries other content', () => {
      // A source turn with other parts (the user's real message) must NOT be
      // deleted with its fr: cleanup only removes turns left with zero parts.
      //
      // 日本語
      // ユーザーの実際のメッセージなど、ほかの要素を含む移動元のターンは、
      // functionResponse と一緒に削除してはいけません。残る要素が 0 件のターンだけを削除します。
      const { result, history } = repair([
        userText('kick off'),
        callTurn('cid_mix'),
        userText('never mind'),
        resultTurn('cid_mix', 'data', { text: 'thanks anyway' }),
      ]);

      expect(result.injected).toEqual([]);
      // The source turn survives as a text-only message: still 4 entries.
      //
      // 日本語
      // 移動元のターンはテキスト専用のメッセージとして残り、項目数は引き続き 4 件です。
      expect(history.length).toBe(4);
      expect(history[2]!.parts![0]!.functionResponse?.id).toBe('cid_mix');
      expect(history[2]!.parts![1]).toEqual({ text: 'never mind' });
      expect(history[3]!.parts).toEqual([{ text: 'thanks anyway' }]);
    });

    it('drops duplicate functionResponse entries for the same callId across user turns', () => {
      // Critical regression: one callId echoed back twice (a late submitQuery
      // retried after repair planted one, or two late-submit paths). Hoisting
      // only the first leaves a trailing user[tool_result] that
      // Anthropic-compatible backends reject as an orphan, re-wedging the
      // session: hoist one canonical fr AND delete every duplicate.
      //
      // 日本語
      // 重要な回帰を検証します。一つの callId の結果が二回届きます。
      // 補修してから遅れた submitQuery が再試行した場合や、遅れて二つの経路が結果を送った場合です。
      // 最初の結果だけを移動すると、末尾に user[tool_result] が残ります。
      // Anthropic 互換バックエンドは対応する呼び出しがないとして拒否し、再びセッションが進まなくなります。
      // 採用する functionResponse を一つ移動し、残りの重複を全て削除します。
      const { result, history } = repair([
        userText('open file'),
        callTurn('cid_dup'),
        userText('never mind'),
        resultTurn('cid_dup', 'data'),
        resultTurn('cid_dup', 'data'),
      ]);

      expect(result.injected).toEqual([]);
      // 5 → 3: both source turns held only the duplicate fr and are
      // removed; the canonical fr heads history[2], before the text.
      //
      // 日本語
      // 項目数は 5 件から 3 件になります。両方の移動元のターンには重複する functionResponse しかないため、
      // 取り除きます。採用した functionResponse は history[2] のテキストの前に置きます。
      expect(history.length).toBe(3);
      expect(history[2]!.parts![0]!.functionResponse?.id).toBe('cid_dup');
      expect(history[2]!.parts![1]).toEqual({ text: 'never mind' });
      // No fr for cid_dup remains AFTER the adjacent turn.
      //
      // 日本語
      // 隣接するターンより後に cid_dup の functionResponse は残りません。
      const trailingHasDup = history
        .slice(3)
        .some((entry) =>
          (entry.parts ?? []).some(
            (part) => part.functionResponse?.id === 'cid_dup',
          ),
        );
      expect(trailingHasDup).toBe(false);
    });

    it('drops duplicate fr even when the canonical copy is already in the adjacent turn', () => {
      // The FIRST fr already sits in the next user turn (no hoist); duplicate
      // cleanup must still fire, or the payload keeps two `tool_result`
      // blocks for one id.
      //
      // 日本語
      // 最初の functionResponse はすでに次のユーザーターンにあるので、移動しません。
      // その場合も重複を除きます。除かなければリクエストに
      // 同じ ID に対応する二つの tool_result ブロックが残ります。
      const { result, history } = repair([
        userText('kick off'),
        callTurn('cid_adj_dup'),
        resultTurn('cid_adj_dup', 'real'),
        resultTurn('cid_adj_dup', 'real', { text: 'follow up' }),
      ]);

      expect(result.injected).toEqual([]);
      // The duplicate's source turn keeps its text (4 entries), not the fr.
      //
      // 日本語
      // 重複の移動元のターンから functionResponse だけを除き、テキストは残します。項目数は 4 件です。
      expect(history.length).toBe(4);
      expect(history[2]!.parts![0]!.functionResponse?.id).toBe('cid_adj_dup');
      expect(history[2]!.parts!.length).toBe(1);
      expect(history[3]!.parts).toEqual([{ text: 'follow up' }]);
      // Exactly one fr for that id across the following user turns.
      //
      // 日本語
      // 後続のユーザーターン全体で、その ID の functionResponse は一つだけです。
      const allFrIds = history
        .slice(2)
        .flatMap((entry) =>
          (entry.parts ?? []).map((p) => p.functionResponse?.id),
        )
        .filter((id): id is string => Boolean(id));
      expect(allFrIds).toEqual(['cid_adj_dup']);
    });
  });

  describe('replaceSynthesizedToolResponse / getSynthesizedRepairCallIds', () => {
    it('replaces the placeholder in place, preserving its slot and neighbours', () => {
      const realParts: Part[] = [
        fnResponse('read_file', { output: 'real contents' }, 'call-1'),
        { text: '[tool output persisted]' },
      ];
      chat.setHistory([
        userText('open /tmp/a.txt'),
        content('model', fnCall('read_file', { path: '/tmp/a.txt' }, 'call-1')),
        content(
          'user',
          fnResponse('read_file', { output: 'other' }, 'call-0'),
          fnResponse(
            'read_file',
            { error: ORPHAN_TOOL_USE_REPAIR_REASON },
            'call-1',
          ),
          { text: 'interleaved' },
        ),
      ]);

      expect(chat.getSynthesizedRepairCallIds()).toEqual(new Set(['call-1']));
      expect(chat.replaceSynthesizedToolResponse('call-1', realParts)).toBe(
        true,
      );

      const userParts = chat.getHistory()[2]!.parts!;
      // The placeholder's slot now holds the real parts, in order, and the
      // surrounding parts are untouched.
      //
      // 日本語
      // 仮の応答があった位置に、実際の要素が元の順に入ります。
      // 前後の要素はそのままです。
      expect(userParts.map((p) => p.functionResponse?.id)).toEqual([
        'call-0',
        'call-1',
        undefined,
        undefined,
      ]);
      expect(userParts[1]).toEqual(realParts[0]);
      expect(userParts[2]).toEqual(realParts[1]);
      expect(userParts[3]).toEqual({ text: 'interleaved' });
      // The pair stays closed and is no longer flagged as synthesized.
      //
      // 日本語
      // 呼び出しと結果の対応を保ち、仮の結果であることを示す印はなくなります。
      expect(chat.getHistoryFunctionResponseIds()).toContain('call-1');
      expect(chat.getSynthesizedRepairCallIds()).toEqual(new Set());
    });

    it('refuses to overwrite a genuine response for the same callId', () => {
      chat.setHistory([
        content('model', fnCall('read_file', {}, 'call-1')),
        content('user', fnResponse('read_file', { output: 'real' }, 'call-1')),
      ]);

      expect(chat.getSynthesizedRepairCallIds()).toEqual(new Set());
      expect(
        chat.replaceSynthesizedToolResponse('call-1', [
          fnResponse('read_file', { output: 'late duplicate' }, 'call-1'),
        ]),
      ).toBe(false);
      expect(
        chat.getHistory()[1]!.parts![0]!.functionResponse?.response,
      ).toEqual({ output: 'real' });
    });

    it('returns false when the callId is unanswered', () => {
      chat.setHistory([
        content('model', fnCall('read_file', {}, 'call-1')),
        userText('nothing here'),
      ]);

      expect(
        chat.replaceSynthesizedToolResponse('call-1', [
          fnResponse('read_file', { output: 'late' }, 'call-1'),
        ]),
      ).toBe(false);
      expect(chat.getHistoryFunctionResponseIds().size).toBe(0);
    });

    it('sends the real result — not the sentinel — on the next request (issue #15297)', async () => {
      chat.setHistory([
        content('model', fnCall('read_file', { path: '/tmp/a.txt' }, 'call-1')),
        content(
          'user',
          fnResponse(
            'read_file',
            { error: ORPHAN_TOOL_USE_REPAIR_REASON },
            'call-1',
          ),
        ),
      ]);
      expect(
        chat.replaceSynthesizedToolResponse('call-1', [
          fnResponse('read_file', { output: 'real contents' }, 'call-1'),
        ]),
      ).toBe(true);
      mockStream(textStream('understood'));

      await sendDrain('next', 'prompt-after-replace');

      const contents = requestAt(0).contents as Content[];
      const responses = contents
        .flatMap((entry) => entry.parts ?? [])
        .filter((part) => part.functionResponse?.id === 'call-1');
      // Exactly one response for the callId (pairing intact) and it is
      // the real output — the synthesized sentinel is gone from the wire.
      //
      // 日本語
      // callId の応答は一つだけで、呼び出しとの対応が保たれています。
      // 実際の出力が届き、通信データからは仮の応答を示す値がなくなります。
      expect(responses).toHaveLength(1);
      expect(responses[0]!.functionResponse?.response).toEqual({
        output: 'real contents',
      });
      expect(JSON.stringify(contents)).not.toContain('was not recorded');
    });
  });

  describe('isSynthesizedRepairPart', () => {
    it('matches only the exact single-key sentinel shape', () => {
      const sentinel = (extra: Record<string, unknown> = {}) =>
        fnResponse(
          'read_file',
          { error: ORPHAN_TOOL_USE_REPAIR_REASON, ...extra },
          'call-1',
        );

      expect(isSynthesizedRepairPart(sentinel())).toBe(true);
      // A genuine failure that quotes the sentinel inside a richer
      // response object is not a placeholder.
      //
      // 日本語
      // 詳細を含む応答オブジェクトの中に仮の応答の目印を引用しても、
      // 実際の失敗であれば仮の応答として扱いません。
      expect(isSynthesizedRepairPart(sentinel({ output: 'partial' }))).toBe(
        false,
      );
      expect(
        isSynthesizedRepairPart(
          fnResponse('read_file', { error: 'some other error' }, 'call-1'),
        ),
      ).toBe(false);
      expect(
        isSynthesizedRepairPart(
          fnResponse('read_file', { output: 'ok' }, 'call-1'),
        ),
      ).toBe(false);
      expect(isSynthesizedRepairPart({ text: 'not a response' })).toBe(false);
    });
  });

  describe('output token recovery', () => {
    function invalidStream(
      type: InvalidStreamError['type'],
    ): AsyncGenerator<GenerateContentResponse> {
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          throw new InvalidStreamError('Invalid continuation stream.', type);
        },
        async return() {
          return { done: true, value: undefined };
        },
        async throw(error?: unknown) {
          throw error;
        },
      } as AsyncGenerator<GenerateContentResponse>;
    }

    /** A one-chunk stream of `text` that stops at MAX_TOKENS. （text を一つのチャンクで配信し、MAX_TOKENS で止まるストリームです。） */
    const truncated = (text: string) => streamOf(textChunk(text, 'MAX_TOKENS'));

    /** Yields a `read_file` call `id` on `path`, then fails with `message`. （path を指定した ID が id の read_file 呼び出しを出してから、message で失敗します。） */
    const readCallThenThrow = (path: string, id: string, message: string) =>
      streamThenThrow(
        [modelChunk([fnCall('read_file', { path }, id)])],
        new Error(message),
      );

    /** A MAX_TOKENS stream whose only part is a `write_file` call. （write_file の呼び出しを唯一の要素とし、MAX_TOKENS で止まるストリームです。） */
    const truncatedWriteCall = () =>
      streamOf(
        modelChunk([fnCall('write_file', { file_path: '/x' })], 'MAX_TOKENS'),
      );

    /** A stream leaking a split `<analysis>`/`<summary>` protocol block. （プロトコル内部の analysis と summary のブロックが、複数のチャンクに分かれて出力に混ざるストリームです。） */
    const leakStream = (analysis: string, summary: string) =>
      streamOf(
        textChunk('<ana'),
        textChunk(
          `lysis>${analysis}</analysis><summary>${summary}</summary>`,
          'STOP',
        ),
      );

    /** Serve `streams` to successive calls; `served.calls` counts them. （呼び出しごとに streams の各ストリームを順に返し、served.calls に回数を記録します。） */
    function serveStreams(
      ...streams: Array<AsyncGenerator<GenerateContentResponse>>
    ) {
      const served = { calls: 0 };
      streamMock().mockImplementation(async () => streams[served.calls++]!);
      return served;
    }

    it.each([false, true])(
      'marks prefix continuations and propagates a durability refusal (%s)',
      async (refuse) => {
        const served = serveStreams(
          truncated('discarded'),
          truncated('kept prefix'),
          streamOf(stopResponse([{ text: 'suffix' }])),
        );
        const flags: boolean[] = [];
        const response = await chat.sendMessageStream(
          'gemini-pro',
          { message: 'original' },
          'prepared-continuation',
          undefined,
          {
            onPreparedRequest: async (_request, continuing) => {
              flags.push(continuing === true);
              if (refuse && continuing)
                throw new Error('Store unavailable during continuation');
            },
          },
        );
        if (refuse)
          await expect(drain(response)).rejects.toBeInstanceOf(
            LlmRequestPreparationError,
          );
        else await drain(response);
        expect(flags).toEqual([false, false, true]);
        expect(served.calls).toBe(refuse ? 2 : 3);
      },
    );

    const sendOn = (
      model: string,
      message: string | Part[],
      promptId: string,
      target: LlmChat = chat,
    ) => target.sendMessageStream(model, { message }, promptId);

    /** Send on gemini-pro (8K default output, escalates to 64K). （gemini-pro で送信します。既定の出力上限は 8K、引き上げ後は 64K です。） */
    const sendPro = (
      message: string | Part[],
      promptId: string,
      target: LlmChat = chat,
    ) => sendOn('gemini-pro', message, promptId, target);

    const lastEntry = () => chat.getHistory().at(-1)!;

    /** Joined text of the last history entry, optionally without thoughts. （履歴の最後の項目のテキストを連結します。必要に応じて思考を除きます。） */
    const lastText = (dropThoughts = false) =>
      (lastEntry().parts ?? [])
        .filter((part) => !dropThoughts || !part.thought)
        .map((part) => ('text' in part ? part.text : ''))
        .join('');

    const continuationOf = (event: StreamEvent) =>
      (event as { isContinuation?: boolean }).isContinuation;

    const isUnsignedThought = (part: Part) =>
      Boolean(part.thought && part.text && !part.thoughtSignature);

    /** A recovery continuation led by its own thought part. （独自の思考要素で始まる復旧時の続行です。） */
    const thinkingContinuation = (): Part[] => [
      { text: 'planning the rest', thought: true },
      { text: 'shared recovery suffix and continuation' },
    ];

    /** A recovery continuation that calls a tool. （ツールを呼び出す復旧時の続行です。） */
    const toolContinuation = (): Part[] => [
      { text: 'continuing', ...fnCall('tool', {}, 'c1') },
    ];

    /**
     * Serve a discarded MAX_TOKENS initial response, a MAX_TOKENS escalated
     * turn (`previous`) and a STOP recovery turn (`continuation`), send
     * `message` on gemini-pro and drain. Returns the recovery prompt the
     * model received (the user turn carrying "Output token limit hit").
     *
     * 日本語
     * MAX_TOKENS で破棄する初回応答、MAX_TOKENS に達した引き上げ後のターン previous、STOP で終わる復旧ターン continuation を順に返します。gemini-pro で message を送信し、ストリームを最後まで読み取ります。モデルが受け取った復旧プロンプト（"Output token limit hit" を含むユーザーターン）を返します。
     */
    async function runRecovery(
      previous: string | Part[],
      continuation: string | Part[],
      message: string,
      promptId: string,
    ): Promise<string | undefined> {
      const parts = (p: string | Part[]) =>
        typeof p === 'string' ? [{ text: p }] : p;
      const streams = [
        truncated('discarded initial'),
        streamOf(modelChunk(parts(previous), 'MAX_TOKENS')),
        streamOf(modelChunk(parts(continuation), 'STOP')),
      ];
      let callIndex = 0;
      const userPayloads: string[] = [];
      streamMock().mockImplementation(async (params) => {
        const lastTurn = (params.contents as Content[] | undefined)?.at(-1);
        const text =
          lastTurn?.role === 'user' ? lastTurn.parts?.[0]?.text : undefined;
        if (typeof text === 'string') userPayloads.push(text);
        return streams[callIndex++]!;
      });
      await drain(await sendPro(message, promptId));
      return userPayloads.find((p) => p.includes('Output token limit hit'));
    }

    /** One expect per adjacent pair: no two neighbours share a role. （隣接する組ごとにアサーションを一つ実行し、同じ役割が続かないことを確認します。） */
    function expectAlternatingRoles(history: Content[]) {
      for (let i = 1; i < history.length; i++) {
        expect(history[i]!.role).not.toBe(history[i - 1]!.role);
      }
    }

    /** The internal recovery prompt never reaches durable history. （内部の復旧プロンプトは永続化する履歴に残りません。） */
    function expectNoRecoveryPrompt(history: Content[]) {
      const flattened = JSON.stringify(history);
      expect(flattened).not.toContain('Output token limit hit');
      expect(flattened).not.toContain('Resume directly');
    }

    /** History ends on a model turn carrying a functionCall. （履歴は functionCall を含むモデルターンで終わります。） */
    function expectEndsOnFunctionCall() {
      const last = lastEntry();
      expect(last.role).toBe('model');
      expect(
        last.parts?.some((p) => 'functionCall' in p && p.functionCall),
      ).toBe(true);
    }

    /** Sends a cancellable 'write long answer' on a recording chat. （記録器付きのチャットで、中断可能な 'write long answer' を送信します。） */
    async function startCancellable(
      controller: AbortController,
      streams: Array<AsyncGenerator<GenerateContentResponse>>,
      promptId: string,
    ) {
      const recordAssistantTurn = vi.fn();
      const recordingChat = chatWithRecorder(recordAssistantTurn);
      const served = serveStreams(...streams);
      const stream = await recordingChat.sendMessageStream(
        'gemini-pro',
        {
          message: 'write long answer',
          config: { abortSignal: controller.signal },
        },
        promptId,
      );
      return { recordAssistantTurn, recordingChat, served, stream };
    }

    const SUFFIX_BLOCK =
      /<previous_response_suffix>\n([\s\S]*)\n<\/previous_response_suffix>/;

    /** Exactly one opening and one closing suffix delimiter (two expects). （追記部分には開始の区切りと終了の区切りが一つずつあります。それぞれを検証します。） */
    function expectOneDelimiterPair(message: string) {
      expect((message.match(/<previous_response_suffix>/g) ?? []).length).toBe(
        1,
      );
      expect(
        (message.match(/<\/previous_response_suffix>/g) ?? []).length,
      ).toBe(1);
    }

    it('keeps an output-recovery control prompt from owning a durable snapshot', async () => {
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 131_072,
      });
      mockCompress(noop(71_349));
      let catalog = 'catalog A';
      mockConfig.getAutoMemoryContext = () => catalog;
      const recordMemoryCatalogSnapshot = vi.fn();
      const target = newChat({
        recorder: {
          recordAssistantTurn: vi.fn(),
          recordMemoryCatalogSnapshot,
        },
      });
      const streams = [
        streamOf(
          textChunk('partial essay…', 'MAX_TOKENS', {
            promptTokenCount: 71_349,
            totalTokenCount: 121_071,
          }),
        ),
        streamOf(modelChunk([{ text: 'still truncated' }], 'MAX_TOKENS')),
        streamOf(modelChunk([{ text: ' …and done.' }], 'STOP')),
      ];
      const requests: Content[][] = [];
      let served = 0;
      streamMock().mockImplementation(async (request) => {
        requests.push(structuredClone(request.contents as Content[]));
        const stream = streams[served]!;
        served += 1;
        // The escalated request is assembled before this point and reuses the
        // durable request's contents; a mid-turn memory write (the model's own
        // manage-memory tool refreshing the catalog) is the reachable producer
        // of a catalog change by the time the recovery request is built.
        //
        // 日本語
        // 引き上げ後のリクエストはこの時点より前に組み立て、永続化対象のリクエストの内容を再利用します。
        // その後、復旧リクエストを組み立てるまでにカタログが変わる実際の経路は、
        // ターン途中のメモリへの書き込みで、モデル自身の manage-memory ツールが
        // カタログを更新する場合です。
        if (served === 2) catalog = 'catalog B';
        return stream;
      });

      await drain(await sendPro('answer', 'recovery-snapshot-owner', target));

      // Initial send, escalation, recovery: the recovery request really ran.
      //
      // 日本語
      // 初回送信、上限引き上げ、復旧の順であり、実際に復旧リクエストまで実行しました。
      expectStreamCalls(3);
      // Only the durable request may journal a snapshot: a recovery control
      // prompt is popped right after, so a snapshot journalled for it would
      // resurrect on resume a prefix the live session never kept.
      //
      // 日本語
      // スナップショットを記録できるのは、永続化するリクエストだけです。
      // 復旧の制御用プロンプトは直後に取り除くので、それを記録すると、
      // 実行中のセッションには残らなかった先頭部分が再開時に復元されてしまいます。
      expect(recordMemoryCatalogSnapshot).toHaveBeenCalledOnce();
      expect(recordMemoryCatalogSnapshot.mock.calls[0]![0].text).toContain(
        'catalog A',
      );
      expect(JSON.stringify(target.getHistory())).not.toContain('catalog B');
      // The durable request carries the snapshot; the recovery control prompt
      // carries the request-only catalog instead, so the wire never receives
      // two competing catalogs and the discarded turn owns no snapshot.
      //
      // 日本語
      // スナップショットは永続化対象のリクエストに含め、復旧の制御用プロンプトには
      // リクエスト専用のカタログを渡します。これにより競合する二つのカタログを送らず、
      // 破棄したターンがスナップショットを持つこともありません。
      const marked = (parts: Part[]) =>
        parts.filter(
          (part) =>
            part.partMetadata?.['qwen-code:memory-catalog-snapshot'] === true,
        );
      expect(
        marked(requests[0]!.flatMap((entry) => entry.parts ?? [])),
      ).toHaveLength(1);
      const recoveryParts = requests[2]!.flatMap((entry) => entry.parts ?? []);
      expect(marked(recoveryParts)).toEqual([]);
      expect(
        recoveryParts.some(
          (part) =>
            part.partMetadata?.['qwen-code:reattach-boundary'] === true &&
            part.text === 'catalog B',
        ),
      ).toBe(true);
    });

    it('budgets the recovery request from the catalog-bearing walk without usage', async () => {
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 131_072,
      });
      mockCompress(noop());
      let catalog = 'CATALOG_A' + 'x'.repeat(40_000);
      mockConfig.getAutoMemoryContext = () => catalog;
      const target = newChat();
      const streams = [
        streamOf(textChunk('partial essay…', 'MAX_TOKENS')),
        streamOf(modelChunk([{ text: 'still truncated' }], 'MAX_TOKENS')),
        streamOf(modelChunk([{ text: ' …and done.' }], 'STOP')),
      ];
      const requests: Content[][] = [];
      const maxOutputTokens: Array<number | undefined> = [];
      let served = 0;
      streamMock().mockImplementation(async (request) => {
        requests.push(structuredClone(request.contents as Content[]));
        maxOutputTokens.push(request.config?.maxOutputTokens);
        const stream = streams[served]!;
        served += 1;
        if (served === 2) catalog = 'CATALOG_B' + 'y'.repeat(40_000);
        return stream;
      });

      await drain(await sendPro('answer', 'recovery-catalog-budget', target));

      expectStreamCalls(3);
      // No usage ever arrived, so only the walk sizes the recovery request.
      //
      // 日本語
      // 使用量を一度も受け取っていないため、復旧リクエストの大きさは走査だけで見積もります。
      const recovery = requests[2]!;
      const serialized = JSON.stringify(recovery);
      // The request-only catalog replaces the superseded snapshot, so the
      // stale catalog is gone and the current one appears exactly once.
      //
      // 日本語
      // リクエスト専用のカタログで古いスナップショットを置き換えます。
      // 古いカタログは消え、最新のカタログが一度だけ現れます。
      expect(serialized.split('CATALOG_B')).toHaveLength(2);
      expect(serialized).not.toContain('CATALOG_A');
      expect(maxOutputTokens[2]).toBe(
        clampOutputTokensToWindow(
          maxOutputTokens[1]!,
          131_072,
          estimateContentTokens(recovery) + 20_000,
        ),
      );
    });

    it('escalates an empty MAX_TOKENS response instead of retrying it as an empty stream', async () => {
      vi.useFakeTimers();
      const requestedMaxOutputTokens: Array<number | undefined> = [];
      streamMock().mockImplementation(async (request) => {
        const maxOutputTokens = request.config?.maxOutputTokens;
        requestedMaxOutputTokens.push(maxOutputTokens);
        return maxOutputTokens !== undefined && maxOutputTokens > 8_192
          ? textStream('Completed after escalation.')
          : streamOf(modelChunk([], 'MAX_TOKENS'));
      });

      const stream = await sendPro(
        'complete the tool call',
        'prompt-empty-max-tokens-escalation',
      );
      const events = await collectStreamWithFakeTimers(stream, 25_000);

      expect(requestedMaxOutputTokens).toEqual([8_192, 64_000]);
      expect(eventsOfType(events, StreamEventType.RETRY)).toEqual([
        { type: StreamEventType.RETRY, maxOutputTokensEscalated: 64_000 },
      ]);
      // #16417 M5: the per-response limit the Turn reads must track the
      // escalation — a MAX_TOKENS cut during the escalated round names the
      // escalated limit, not the initial grant.
      //
      // 日本語
      // #16417 の M5 を検証します。Turn が読む応答ごとの上限は、引き上げ後の値と一致する必要があります。
      // 引き上げ後のラウンドが MAX_TOKENS で切れると、
      // 初回の割り当てではなく引き上げ後の上限を示します。
      expect(chat.getLastRequestMaxOutputTokens()).toBe(64_000);
      expect(mockLogContentRetry).not.toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({ error_type: 'NO_RESPONSE_TEXT' }),
      );
      expect(chat.getHistory()).toEqual([
        userText('complete the tool call'),
        modelText('Completed after escalation.'),
      ]);
    });

    it('records the initial clamp as the request maxOutputTokens (#16417 M4)', async () => {
      // M4: deleting the initial-clamp assignment leaves this getter
      // undefined on the ordinary first-send path, so a MAX_TOKENS cut in
      // that round cannot name the limit — the assignment is load-bearing
      // even when no escalation or recovery follows.
      //
      // 日本語
      // M4 を検証します。初回の上限調整での代入を削除すると、
      // 通常の初回送信でゲッターが undefined を返します。
      // そのラウンドが MAX_TOKENS で途切れた場合に上限を伝えられないため、
      // 上限引き上げや復旧を続けて行わない場合も、この代入が必要です。
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 131_072,
      });
      serveStreams(streamOf(textChunk('hello', 'STOP')));
      await drain(
        await sendOn('claude-sonnet-4-6', 'hi', 'prompt-initial-clamp'),
      );
      expect(chat.getLastRequestMaxOutputTokens()).toBe(
        requestAt(0).config?.maxOutputTokens,
      );
    });

    it('re-clamps maxOutputTokens on each recovery send as the prompt grows (window invariant)', async () => {
      // #5950 at recovery time: 131,072 window, 71,349 prompt, 64K ceiling.
      // The initial 49,722 grant truncates; the ~121K recovery prompt would
      // overflow by ~40K on that stale grant, so the loop re-clamps per
      // iteration (here to the 4,000 floor).
      //
      // 日本語
      // #5950 の復旧時の検証です。コンテキスト枠は 131,072、プロンプトは 71,349、出力上限は 64K です。
      // 初回の 49,722 の出力枠では応答が途中までになります。約 121K の復旧プロンプトに
      // 古い出力枠を足すと約 40K 超えるため、復旧ループの繰り返しごとに上限を再調整します。
      // この場合は下限の 4,000 にします。
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 131_072,
      });
      mockCompress(noop(71_349));
      serveStreams(
        streamOf(
          textChunk('partial essay…', 'MAX_TOKENS', {
            promptTokenCount: 71_349,
            totalTokenCount: 121_071, // output = 49,722 (the full grant)（出力は 49,722 で、割り当てた全てのトークンを使います。）
          }),
        ),
        textStream(' …and done.'),
      );

      chat.setLastPromptTokenCount(71_349);
      await drain(
        await sendOn('claude-sonnet-4-6', 'hi', 'prompt-recovery-reclamp'),
      );

      // Escalation is a no-op (room binds below 64K): initial + recovery only.
      //
      // 日本語
      // 残りの枠が 64K より小さいため、上限は引き上げられません。初回と復旧だけを実行します。
      expectStreamCalls(2);
      // Initial: char/4("hi") = 1 token, x1.5 safety factor (ceil'd) = 2,
      // room = 131072 − 71351 − 10000 = 49721 (below the 64K ceiling).
      //
      // 日本語
      // 初回、hi の文字数を 4 で割ると推定 1 トークンです。安全係数 1.5 を掛けて切り上げると 2 です。
      // 残りは 131072 − 71351 − 10000 = 49721 で、上限 64K より小さくなります。
      expect(requestAt(0).config?.maxOutputTokens).toBe(49_721);
      // Recovery: the prompt grew to ~121K → the 4,000 floor, not 49,721.
      //
      // 日本語
      // 復旧ではプロンプトが約 121K に増えたため、49,721 ではなく下限の 4,000 を使います。
      expect(requestAt(1).config?.maxOutputTokens).toBe(4_000);
      // #16417 P2: the per-response limit the Turn reads must track the
      // recovery re-clamp, not the initial grant — otherwise a MAX_TOKENS
      // cut in the recovery round would name a stale, oversized limit.
      //
      // 日本語
      // #16417 の P2 を検証します。Turn が読む応答ごとの上限は、
      // 初回の割り当てではなく復旧時に再調整した値と一致する必要があります。
      // 初回の値を使い続けると、復旧ラウンドで MAX_TOKENS に達したときに古い過大な上限を示してしまいます。
      expect(chat.getLastRequestMaxOutputTokens()).toBe(
        requestAt(1).config?.maxOutputTokens,
      );
    });

    it('re-clamps recovery sends even when an intermediate response omits usage metadata', async () => {
      // Codex round 4: the FIRST truncated response reports usage, the SECOND
      // omits it; the count-based estimate freezes while history grows ~64K
      // per iteration, so the padded fresh-walk estimate must overrule it.
      //
      // 日本語
      // Codex のレビュー第 4 ラウンドに対応します。途中で切れた一回目の応答は使用量を報告し、二回目は省略します。
      // 履歴が繰り返しごとに約 64K 増える一方、使用量に基づく推定値は更新されないため、
      // 余裕を加えた最新の走査結果を優先する必要があります。
      mockGeneratorConfig({
        model: 'claude-sonnet-4-6',
        contextWindowSize: 180_000,
      });
      mockCompress(noop(5_000));
      // ~64K estimated tokens of partial output each, so the walk sees growth.
      //
      // 日本語
      // 途中までの出力はそれぞれ推定約 64K トークンなので、走査の結果にも増加が反映されます。
      serveStreams(
        streamOf(
          textChunk('y'.repeat(256_000), 'MAX_TOKENS', {
            promptTokenCount: 5_000,
            totalTokenCount: 69_000, // output = 64,000 (the full grant)（出力は 64,000 で、割り当てられた枠を全て使います。）
          }),
        ),
        truncated('z'.repeat(256_000)), // provider omitted usageMetadata（プロバイダーは usageMetadata を省略しました。）
        textStream(' fin.'),
      );

      chat.setLastPromptTokenCount(5_000);
      await drain(
        await sendOn('claude-sonnet-4-6', 'hi', 'prompt-recovery-stale-usage'),
      );

      expectStreamCalls(3);
      // Iteration 1: plenty of room, the ceiling binds.
      //
      // 日本語
      // 一回目は十分な余裕があり、設定上限まで割り当てます。
      expect(requestAt(1).config?.maxOutputTokens).toBe(64_000);
      // Iteration 2: the stale ~69K estimate would re-grant 64,000; the padded
      // walk (~148K: two partials + pad) wins, ≈ 180K − 148K − 10K = 22K.
      //
      // 日本語
      // 二回目では、古い約 69K の推定を使うと再び 64,000 を割り当てます。
      // 二つの途中出力に余裕を足した走査結果は約 148K なので、約 180K − 148K − 10K = 22K を使います。
      const recovery2Max = requestAt(2).config?.maxOutputTokens;
      expect(recovery2Max).toBeLessThan(30_000);
      expect(recovery2Max).toBeGreaterThanOrEqual(4_000);
    });

    it.each([
      ['escalation', 'throw'],
      ['escalation', 'close'],
      ['recovery', 'throw'],
      ['recovery', 'close'],
      ['later recovery', 'throw'],
      ['later recovery', 'close'],
    ] as const)(
      'preserves cancelled %s output via %s without internal user messages',
      async (phase, exitMode) => {
        const controller = new AbortController();
        const abortError = new DOMException('Cancelled', 'AbortError');
        const streams = [truncated('INITIAL')];
        if (phase !== 'escalation') streams.push(truncated('BASE'));
        if (phase === 'later recovery')
          streams.push(truncated('FIRST CONTINUATION'));
        streams.push(
          streamThenThrow(
            [
              modelChunk([{ text: 'CANCELLED THOUGHT', thought: true }]),
              modelChunk([{ text: 'CANCELLED BODY' }]),
            ],
            abortError,
          ),
        );
        const { recordAssistantTurn, recordingChat, served, stream } =
          await startCancellable(controller, streams, 'cancel-output');
        let receivedBody = false;
        for (let i = 0; i < 20; i++) {
          const next = await stream.next();
          expect(next.done).toBe(false);
          if (
            !next.done &&
            someChunk([next.value], (parts) =>
              parts.some((part) => part.text === 'CANCELLED BODY'),
            )
          ) {
            receivedBody = true;
            break;
          }
        }
        expect(receivedBody).toBe(true);
        expect(served.calls).toBe(streams.length);
        controller.abort('qwen:user-cancel');
        if (exitMode === 'close') await stream.return(undefined);
        else await expect(stream.next()).rejects.toBe(abortError);
        const history = recordingChat.getHistory();
        expect(history.map((entry) => entry.role)).toEqual(['user', 'model']);
        expect(history[0]?.parts).toEqual([{ text: 'write long answer' }]);
        const recorded = JSON.stringify(history[1]);
        expect(recorded).toContain('CANCELLED THOUGHT');
        expect(recorded).toContain('CANCELLED BODY');
        if (phase !== 'escalation') expect(recorded).toContain('BASE');
        if (phase === 'later recovery')
          expect(recorded).toContain('FIRST CONTINUATION');
        const cancelledRecords = recordAssistantTurn.mock.calls.filter(
          ([record]) =>
            JSON.stringify(record.message).includes('CANCELLED BODY'),
        );
        expect(cancelledRecords).toHaveLength(1);
        expect(JSON.stringify(cancelledRecords[0])).toContain(
          'CANCELLED THOUGHT',
        );
      },
    );

    it.each(['escalation', 'recovery'] as const)(
      'removes internal recovery prompts when %s is cancelled before content',
      async (phase) => {
        const controller = new AbortController();
        const streams = [truncated('INITIAL')];
        if (phase === 'recovery') streams.push(truncated('BASE'));
        streams.push(
          (async function* () {
            yield* [];
            controller.abort('qwen:user-cancel');
          })(),
        );
        const { recordAssistantTurn, recordingChat, served, stream } =
          await startCancellable(controller, streams, 'empty-recovery');
        await expect(drain(stream)).rejects.toBe('qwen:user-cancel');
        expect(served.calls).toBe(streams.length);
        expect(recordingChat.getHistory()).toEqual([
          userText('write long answer'),
          ...(phase === 'recovery' ? [modelText('BASE')] : []),
        ]);
        expect(
          recordAssistantTurn.mock.calls.every(
            ([record]) => record.message.length > 0,
          ),
        ).toBe(true);
      },
    );

    it('should enter recovery loop when escalated response is also truncated', async () => {
      // initial (MAX_TOKENS) → escalated (MAX_TOKENS) → recovery (STOP).
      //
      // 日本語
      // 初回は MAX_TOKENS、引き上げ後も MAX_TOKENS、復旧は STOP です。
      serveStreams(
        truncated('Hello'),
        truncated(' world'),
        textStream(' ending.'),
      );
      const events = await collect(
        await sendPro('write a long essay', 'prompt-recovery'),
      );

      const retries = eventsOfType(events, StreamEventType.RETRY);
      // Escalation RETRY (isContinuation unset), then recovery (true).
      //
      // 日本語
      // まず上限引き上げの RETRY で isContinuation は未設定、その後の復旧では true です。
      expect(retries.length).toBe(2);
      expect(retries[0]!.type).toBe(StreamEventType.RETRY);
      expect(continuationOf(retries[0]!)).toBe(undefined);
      expect(continuationOf(retries[1]!)).toBe(true);
      expectStreamCalls(3);
    });

    it('retries protocol-tag leaks during max-tokens escalation', async () => {
      vi.useFakeTimers();
      serveStreams(
        truncated('Hello'),
        leakStream('discard escalated attempt', 'DISCARD_ESCALATED_ATTEMPT'),
        textStream('Hello world'),
      );
      const events = await collectAdvancing(
        await sendPro('write a long essay', 'prompt-escalation-protocol-retry'),
      );

      expectStreamCalls(3);
      expect(eventsOfType(events, StreamEventType.RETRY).length).toBe(2);
      expect(chat.getLastModelMessageText()).toBe('Hello world');
      expect(
        JSON.stringify(chat.getHistory()).includes('DISCARD_ESCALATED_ATTEMPT'),
      ).toBe(false);
    });

    it('preserves current user image bytes during output recovery', async () => {
      vi.mocked(mockConfig.getChatCompression).mockReturnValue({
        maxRecentImagesToRetain: 0,
        imagePayloadThreshold: 1,
      });
      serveStreams(
        truncated('initial'),
        truncated('escalated'),
        textStream('done'),
      );
      await drain(
        await sendPro(
          [
            { text: 'describe this image' },
            { inlineData: { mimeType: 'image/png', data: 'current-shot' } },
          ],
          'prompt-recovery-image',
        ),
      );
      expect(JSON.stringify(requestAt(2).contents)).toContain(
        '"data":"current-shot"',
      );
    });

    it('should skip no-op escalation and recover directly for high-output models', async () => {
      serveStreams(truncated('Hello'), textStream(' ending.'));
      const events = await collect(
        await sendOn(
          'gemini-3-pro',
          'write a long essay',
          'prompt-direct-recovery',
        ),
      );

      const retries = eventsOfType(events, StreamEventType.RETRY);
      expect(retries.length).toBe(1);
      expect(continuationOf(retries[0]!)).toBe(true);
      expect(
        (retries[0] as { maxOutputTokensEscalated?: number })
          .maxOutputTokensEscalated,
      ).toBeUndefined();
      expectStreamCalls(2);
      expect(lastText()).toBe('Hello ending.');
    });

    it('retries protocol-tag leaks during direct output recovery', async () => {
      vi.useFakeTimers();
      serveStreams(
        truncated('Hello'),
        leakStream('discard recovery attempt', 'DISCARD_RECOVERY_ATTEMPT'),
        textStream(' world'),
      );
      const events = await collectAdvancing(
        await sendOn(
          'gemini-3-pro',
          'write a long essay',
          'prompt-direct-recovery-protocol-retry',
        ),
      );

      expectStreamCalls(3);
      const retries = eventsOfType(events, StreamEventType.RETRY);
      expect(retries).toHaveLength(2);
      expect(retries.map(continuationOf)).toEqual([true, true]);
      expect(chat.getLastModelMessageText()).toBe('Hello world');
      expect(chat.getHistory()).toEqual([
        userText('write a long essay'),
        modelText('Hello world'),
      ]);
    });

    it('should coalesce overlapping recovery continuation text', async () => {
      await runRecovery(
        'Alpha shared recovery suffix',
        'shared recovery suffix and continuation',
        'write a long essay',
        'prompt-recovery-overlap',
      );
      expect(lastEntry().role).toBe('model');
      expect(lastText()).toBe('Alpha shared recovery suffix and continuation');
    });

    const replayedBlock = '### 常用语法速查\n| 语法 | 说明 |';
    const markdownTail = `Intro\n${replayedBlock}\ntail that was truncated`;

    // Rows: previous turn, continuation, user message, prompt id, and the
    // expected merged text (omitted: the continuation is appended verbatim).
    //
    // 日本語
    // 各行は直前のターン、続行分、ユーザーメッセージ、プロンプト ID、結合後の期待値です。
    // 期待値を省くと、続行分をそのまま追記します。
    it.each<[string, string, string, string, string, string?]>([
      [
        'should coalesce recovery text that replays a previous tail anchor',
        markdownTail,
        `${replayedBlock}\nnew suffix`,
        'write a long mermaid answer',
        'prompt-recovery-contained-replay',
        `${markdownTail}\nnew suffix`,
      ],
      // Regression: the contained-prefix fallback stripped leading prose on
      // any substring match; it now needs a Markdown structural anchor, so
      // openers like "In summary," survive a match against the previous tail.
      //
      // 日本語
      // 重複除去の代替判定が部分文字列の一致だけで先頭の本文を削除していた回帰を検証します。
      // 現在は Markdown の構造上の区切りが必要なので、
      // "In summary," のような書き出しが直前の末尾と一致しても残ります。
      [
        'should preserve prose continuation that coincidentally repeats an opener phrase',
        'We covered cats. In summary, this concludes the cat section.',
        'In summary, the answer is 42 and the dog section follows.',
        'write something',
        'prompt-recovery-prose-opener',
      ],
      // A long phrase matched far above the truncation tail (no structural
      // anchor, not adjacent to the cut) must not be replay-stripped.
      //
      // 日本語
      // 長い語句が切断箇所よりずっと前で一致し、Markdown の構造上の区切りがなく
      // 切断箇所に隣接しない場合は、重複として除いてはいけません。
      [
        'should not strip prose that coincides with a far-earlier substring of the previous turn',
        `Here is the rest of the explanation.\n${'lorem ipsum dolor sit amet '.repeat(20)}\nthe model was cut off here`,
        'Here is the rest of the explanation continued.',
        'write something',
        'prompt-recovery-far-prose',
      ],
      // Regression: `previousTailContainsAtLineBoundary` rejects mid-paragraph
      // matches even for a structural continuation (e.g. quoting "### Heading"
      // as prose); here it follows "some text", not a newline: kept verbatim.
      //
      // 日本語
      // previousTailContainsAtLineBoundary は、続行の先頭が Markdown の構造に見えても段落内の一致を除外します。
      // たとえば "### Heading" を本文で引用するケースです。
      // この場合は改行でなく "some text" に続くため、そのまま残します。
      [
        'should preserve continuation when its structural prefix appears mid-paragraph in the previous tail (line-boundary rejection)',
        'some text ### Heading and then more inline prose follows',
        '### Heading\nfresh continuation that should not be stripped',
        'write something with a heading',
        'prompt-recovery-line-boundary-reject',
      ],
      // Regression: `startsWithMarkdownStructuralAnchor` rejects single-cell
      // pipes like `|expression|` (a GFM row has >= 3 pipes or is `|---|`).
      // The fragment recurs at a line boundary mid-`previous`, so the
      // suffix-anchored scan cannot match; only the contained-prefix fallback
      // could strip it.
      //
      // 日本語
      // startsWithMarkdownStructuralAnchor は、|expression| のようにパイプで囲んだ一つの表現を除外します。
      // GFM の表の行として扱うには、パイプが 3 本以上あるか、|---| の形式である必要があります。
      // 同じ断片は previous の途中の行境界に現れるため、
      // 末尾を起点にした走査では一致しません。
      // 途中の一致も調べる代替判定だけが、これを取り除く可能性があります。
      [
        'should preserve prose continuation that opens with a single-cell pipe expression matching mid-tail',
        'We define the expression as follows:\n|expression| evaluates to a scalar value.\nWe also note other facts here.',
        '|expression| evaluates to a scalar value. Continuing the derivation now.',
        'continue the derivation',
        'prompt-recovery-single-cell-pipe-prose',
      ],
      // `getRecoveryContinuationSuffix` normalization: the replayed prefix ends
      // with `\n`, the previous tail (cut after the heading) and the suffix do
      // not, so a `\n` is prepended to keep the block boundary.
      //
      // 日本語
      // getRecoveryContinuationSuffix の正規化を検証します。再出力した先頭部分の末尾に
      // 改行がありますが、見出しで切れた直前の末尾と続行の残りにはありません。
      // ブロックの境界を保つため、続行の残りの先頭に改行を追加します。
      [
        'should insert a newline separator when the replayed prefix ends with newline but previous tail does not',
        'Intro paragraph.\n### Section',
        '### Section\nbody prose continuation',
        'write a structured answer',
        'prompt-recovery-newline-normalization',
        'Intro paragraph.\n### Section\nbody prose continuation',
      ],
      // Full-overlap guard: previousText.endsWith(continuationText) with >=
      // RECOVERY_OVERLAP_MIN_BYTES of overlap drops the continuation.
      //
      // 日本語
      // 完全に重複する場合の判定です。previousText.endsWith(continuationText) が真で、
      // 重複が RECOVERY_OVERLAP_MIN_BYTES 以上なら、続行分を取り除きます。
      [
        'should drop continuation entirely when it exactly replays the previous tail',
        'leading content. tail-fragment',
        'tail-fragment',
        'write something',
        'prompt-recovery-full-overlap',
        'leading content. tail-fragment',
      ],
      // Regression: `RECOVERY_OVERLAP_MIN_BYTES = 6` admits a 2-char CJK
      // overlap (3 bytes each), and "我们" / "但是" recur across unrelated
      // sentences; the >= 4 code-point floor keeps the continuation verbatim.
      //
      // 日本語
      // RECOVERY_OVERLAP_MIN_BYTES = 6 では、CJK の 2 文字（各 3 バイト）の一致も検出します。
      // 「我们」や「但是」は関係のない文にも繰り返し現れるため、
      // コードポイントが 4 個以上という条件で、続行分を誤って消さずそのまま残します。
      [
        'should preserve a coincidental 2-character CJK overlap (byte floor insufficient for CJK)',
        '在分析数据之前我们',
        '我们需要先完成准备工作。',
        '帮我分析数据',
        'prompt-recovery-cjk-floor',
      ],
      // Regression: providers may re-emit the replayed block indented; the
      // substring match must strip that whitespace too, or the duplicate leaks.
      //
      // 日本語
      // プロバイダーは再出力したブロックにインデントを付けることがあります。
      // 部分文字列の一致を取り除く際にこの空白も処理しないと、重複が残ります。
      [
        'should dedup a replayed structural prefix even when the continuation has leading whitespace',
        markdownTail,
        `  ${replayedBlock}\nnew suffix`,
        'write a long markdown answer',
        'prompt-recovery-leading-whitespace',
        `${markdownTail}\nnew suffix`,
      ],
    ])(
      '%s',
      async (_title, previous, continuation, message, promptId, expected) => {
        await runRecovery(previous, continuation, message, promptId);
        expect(lastText()).toBe(expected ?? previous + continuation);
      },
    );

    it('should leave continuation untouched when the previous turn has no plain text', async () => {
      // Empty-text branches (thought-only previous turn): the suffix helper
      // passes the continuation through and buildOutputRecoveryMessage adds
      // no <previous_response_suffix> block.
      //
      // 日本語
      // テキストが空で、直前のターンに思考しかない場合の分岐です。
      // 末尾を求める処理は続行分をそのまま返し、buildOutputRecoveryMessage は
      // previous_response_suffix のブロックを追加しません。
      const recoveryMessage = await runRecovery(
        [{ text: 'thinking through the problem', thought: true }],
        'fresh continuation text',
        'write something',
        'prompt-recovery-thought-only',
      );
      expect(lastText(true)).toBe('fresh continuation text');
      expect(recoveryMessage).toBeDefined();
      expect(recoveryMessage).not.toContain('<previous_response_suffix>');
    });

    it('should dedup recovery continuation when the continuation begins with a thought part', async () => {
      // Regression: parts are ordered `[thoughtPart?, ...consolidated]`, but
      // appendRecoveryContinuationParts read only `nextParts[0]` (the thought
      // for thinking models), skipping dedup and leaking the replayed overlap;
      // it must scan past the thought.
      //
      // 日本語
      // 要素は [thoughtPart?, ...consolidated] の順です。
      // appendRecoveryContinuationParts が nextParts[0] だけを読むと、思考モデルでは思考を読み、
      // 重複除去をせずに再出力した重複範囲が残ります。
      // 思考を飛ばして走査する必要があります。
      await runRecovery(
        'Alpha shared recovery suffix',
        thinkingContinuation(),
        'write a long essay',
        'prompt-recovery-thinking-continuation',
      );
      expect(lastText(true)).toBe(
        'Alpha shared recovery suffix and continuation',
      );
    });

    it.each(['', ' and the rest of the answer'])(
      'keeps a distinct final phase when a MAX_TOKENS continuation overlaps%s',
      async (suffix) => {
        const commentary = {
          text: 'The shared recovery text is long enough to deduplicate.',
          responsesMessage: { id: 'msg_c', phase: 'commentary' },
        };
        const final = {
          text: commentary.text + suffix,
          responsesMessage: { id: 'msg_f', phase: 'final_answer' },
        };
        serveStreams(
          truncated('discarded initial'),
          streamOf(modelChunk([commentary], 'MAX_TOKENS')),
          streamOf(modelChunk([final], 'STOP')),
        );
        await sendDrain('write an answer', 'recovery-phases');
        expect(chat.getHistory().at(-1)?.parts).toEqual([commentary, final]);
      },
    );

    it('should keep the recovery thought before the merged text part (thought-signature provenance)', async () => {
      // Thinking providers (Gemini 2.5+, Anthropic, o-series) validate that a
      // thought precedes its content; the sibling thinking-continuation test
      // pins only the joined text, so pin the ordering here.
      //
      // 日本語
      // Gemini 2.5 以降、Anthropic、o シリーズなどの思考対応プロバイダーは、
      // 思考が対応するコンテンツより前にあることを検証します。思考付きの続行の別テストは
      // 結合したテキストだけを検証するため、ここでは要素の順序を確認します。
      await runRecovery(
        'Alpha shared recovery suffix',
        thinkingContinuation(),
        'write a long essay',
        'prompt-recovery-thinking-continuation-order',
      );
      const parts = lastEntry().parts ?? [];
      const thoughtIdx = parts.findIndex((part) => part.thought === true);
      const mergedTextIdx = parts.findIndex((part) =>
        part.text?.includes('Alpha shared recovery suffix'),
      );
      expect(thoughtIdx).toBeGreaterThanOrEqual(0);
      expect(mergedTextIdx).toBeGreaterThanOrEqual(0);
      expect(thoughtIdx).toBeLessThan(mergedTextIdx);
    });

    it('drops a dangling unsigned thought episode reintroduced by recovery coalescing when the continuation calls a tool', async () => {
      // The per-stream trailing pop fires only when THAT stream has a tool
      // call, yet MAX_TOKENS recovery needs a truncated turn without one. A
      // tool-calling continuation is merged by coalesceRecoveryPairs, whose
      // dedup anchor ignores thoughts, burying the unsigned episode beside the
      // functionCall: without a re-check this reopens the permanent wedge.
      //
      // 日本語
      // ストリームごとの末尾除去は、そのストリームにツール呼び出しがある場合だけ行います。
      // 一方、MAX_TOKENS の復旧には、ツール呼び出しなしで途中までのターンが必要です。
      // ツール呼び出しを含む続行は coalesceRecoveryPairs が結合し、
      // 思考を無視して重複を調べるため、署名なしの思考が functionCall のそばに埋もれます。
      // もう一度検査しなければ、セッションが復旧不能になる問題が再発します。
      await runRecovery(
        [{ text: 'thinking about it', thought: true }],
        toolContinuation(),
        'do a task',
        'prompt-recovery-dangling-episode',
      );
      const parts = lastEntry().parts ?? [];
      expect(parts.some(isUnsignedThought)).toBe(false);
      expect(parts.some((part) => part.functionCall)).toBe(true);
    });

    it('keeps a SIGNED trailing reasoning episode on the truncated turn when coalescing recovery pairs', async () => {
      // Complement to the drop above (only the pop was pinned here, so an
      // over-pop passed the whole suite): a SIGNED episode completed before
      // truncation is replayable and must survive a tool-calling continuation.
      //
      // 日本語
      // 上の除去テストと対になります。除去だけを検証していたときは、
      // 必要な要素まで取り除いても全てのテストが通りました。
      // 切断前に完了した署名付きのエピソードは再送可能で、続行にツール呼び出しがあっても残す必要があります。
      await runRecovery(
        [signed('complete episode', 'sig-kept')],
        toolContinuation(),
        'do a task',
        'prompt-recovery-signed-episode',
      );
      const parts = lastEntry().parts ?? [];
      const kept = parts.find((p) => p.thought && p.thoughtSignature);
      expect(kept?.thoughtSignature).toBe('sig-kept');
      expect(kept?.text).toBe('complete episode');
      expect(parts.some((p) => p.functionCall)).toBe(true);
      // Order is replay-load-bearing: signature-validating providers reject an
      // episode trailing its tool call; presence checks alone survive swapping
      // the final concat to `[...nextParts, ...mergedParts]`.
      //
      // 日本語
      // 再送時は順序が重要です。署名を検証するプロバイダーは、ツール呼び出しの後にあるエピソードを拒否します。
      // 要素の存在だけを検査しても、最後の連結を
      // [...nextParts, ...mergedParts] に入れ替えた誤りは検出できません。
      expect(parts.findIndex((p) => p.thought)).toBeLessThan(
        parts.findIndex((p) => p.functionCall),
      );
    });

    it('keeps a dangling unsigned trailing episode when coalescing recovery pairs and the continuation calls NO tool', async () => {
      // Negative control for the coalescing drop gate (continuation has a
      // functionCall): with plain text there is no tool_use to wedge, so the
      // episode is KEPT. Pins the FALSE branch a hardcoded `true` would pass.
      //
      // 日本語
      // 結合時の除去判定の、条件が偽になる例を確認します。
      // 続行に functionCall がある場合と異なり、プレーンテキストなら行き詰まりの原因となる tool_use がなく、
      // エピソードを保持します。条件を常に true にした誤りを検出できます。
      await runRecovery(
        [{ text: 'thinking about it', thought: true }],
        'continuing',
        'do a task',
        'prompt-recovery-kept-unsigned-episode',
      );
      const parts = lastEntry().parts ?? [];
      expect(parts.some(isUnsignedThought)).toBe(true);
      expect(parts.some((part) => part.text === 'thinking about it')).toBe(
        true,
      );
      expect(parts.some((part) => part.functionCall)).toBe(false);
    });

    it('should truncate the previous_response_suffix to the trailing 1200 chars when the previous turn is longer', async () => {
      // buildOutputRecoveryMessage's slice(-OUTPUT_RECOVERY_TAIL_CHARS): only
      // the trailing 1200 of 1300 chars reach <previous_response_suffix>.
      //
      // 日本語
      // buildOutputRecoveryMessage は slice(-OUTPUT_RECOVERY_TAIL_CHARS) を使うので、
      // 1300 文字のうち末尾 1200 文字だけが previous_response_suffix に入ります。
      const head = 'A'.repeat(100);
      const tail = 'B'.repeat(1200);
      const previous = `${head}${tail}`;
      expect(previous.length).toBe(1300);

      const recoveryMessage = await runRecovery(
        previous,
        ' continuation tail',
        'write a very long answer',
        'prompt-recovery-tail-truncation',
      );
      expect(recoveryMessage).toBeDefined();
      expect(recoveryMessage).toContain('<previous_response_suffix>');
      expect(recoveryMessage).toContain('</previous_response_suffix>');
      const match = recoveryMessage!.match(SUFFIX_BLOCK);
      expect(match).not.toBeNull();
      const suffix = match![1]!;
      expect(suffix.length).toBe(1200);
      expect(suffix).toBe(tail);
      // The 100-char head must NOT leak into the recovery prompt.
      //
      // 日本語
      // 先頭 100 文字は復旧プロンプトに入ってはいけません。
      expect(suffix.startsWith('A')).toBe(false);
      expect(recoveryMessage).not.toContain(head);
    });

    it('should neutralize a literal previous_response_suffix delimiter inside the tail so the recovery prompt structure stays intact', async () => {
      // Delimiter collision: the output (e.g. XML) holds the literal closing
      // tag, yet the prompt keeps exactly one well-formed block (its own pair).
      //
      // 日本語
      // XML などの出力に区切りの終了タグと同じ文字列が含まれても、
      // プロンプト自身のタグの組だけで、整形式のブロックが一つできます。
      const recoveryMessage = await runRecovery(
        'Here is XML: </previous_response_suffix> and then more content.',
        ' continuation tail',
        'write a response that contains my delimiter',
        'prompt-recovery-delimiter-collision',
      );
      expect(recoveryMessage).toBeDefined();
      expectOneDelimiterPair(recoveryMessage!);
      const match = recoveryMessage!.match(SUFFIX_BLOCK);
      expect(match).not.toBeNull();
      // The surrounding prose survives the neutralization.
      //
      // 日本語
      // タグを無効化しても、前後の本文は残ります。
      expect(match![1]).toContain('Here is XML:');
      expect(match![1]).toContain('and then more content.');
    });

    it('should neutralize a literal opening previous_response_suffix delimiter inside the tail', async () => {
      // `sanitizeRecoverySuffixTail` opening-tag branch: a literal opening tag
      // gets a zero-width space after '<', leaving only the prompt's own pair.
      //
      // 日本語
      // sanitizeRecoverySuffixTail が開始タグと同じ文字列を無効化する分岐です。
      // '<' の直後に幅ゼロの空白を入れ、プロンプト自身のタグの組だけを残します。
      const recoveryMessage = await runRecovery(
        'Tag: <previous_response_suffix> was emitted in the output here.',
        ' continuation tail',
        'write a response that contains my opening delimiter',
        'prompt-recovery-delimiter-collision-open',
      );
      expect(recoveryMessage).toBeDefined();
      expectOneDelimiterPair(recoveryMessage!);
      expect(recoveryMessage).toContain('<​previous_response_suffix>');
      const match = recoveryMessage!.match(SUFFIX_BLOCK);
      expect(match).not.toBeNull();
      expect(match![1]).toContain('Tag:');
      expect(match![1]).toContain('was emitted in the output here.');
    });

    it('should skip recovery when truncated turn has a functionCall', async () => {
      // Initial and escalated streams both end functionCall + MAX_TOKENS;
      // recovery must NOT run (a user turn after a functionCall is invalid).
      //
      // 日本語
      // 初回と上限引き上げ後のストリームはどちらも functionCall と MAX_TOKENS で終わります。
      // functionCall の直後にユーザーターンを置けないため、復旧を行ってはいけません。
      serveStreams(truncatedWriteCall(), truncatedWriteCall());
      const events = await collect(
        await sendPro('write a file', 'prompt-recovery-skip'),
      );

      // Only the escalation RETRY fires; no continuation RETRY.
      //
      // 日本語
      // 上限引き上げの RETRY だけが発生し、続行の RETRY は発生しません。
      const continuations = eventsOfType(events, StreamEventType.RETRY).filter(
        (e) => continuationOf(e) === true,
      );
      expect(continuations.length).toBe(0);
      expectStreamCalls(2);
      expectEndsOnFunctionCall();
    });

    it('keeps protocol tag leak budget during output continuation', async () => {
      vi.useFakeTimers();
      serveStreams(
        truncated('initial'),
        truncated('escalated'),
        invalidStream('PROTOCOL_TAG_LEAK'),
        invalidStream('PROTOCOL_TAG_LEAK'),
        invalidStream('PROTOCOL_TAG_LEAK'),
      );
      await collectStreamWithFakeTimers(
        await sendPro('essay', 'prompt-recovery-protocol-leak-budget'),
        35_000,
      );

      expectStreamCalls(5);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(2);
      expect(mockLogContentRetry).toHaveBeenLastCalledWith(
        mockConfig,
        expect.objectContaining({
          attempt_number: 1,
          error_type: 'PROTOCOL_TAG_LEAK',
        }),
      );
    });

    it('keeps continuation retry budgets independent across error types', async () => {
      vi.useFakeTimers();
      serveStreams(
        truncated('initial'),
        truncated('escalated'),
        invalidStream('NO_FINISH_REASON'),
        invalidStream('NO_FINISH_REASON'),
        invalidStream('PROTOCOL_TAG_LEAK'),
        textStream(' recovered'),
      );
      const events = await collectStreamWithFakeTimers(
        await sendPro('essay', 'prompt-recovery-mixed-invalid-streams'),
        15_000,
      );

      expectStreamCalls(6);
      expect(mockLogContentRetry).toHaveBeenCalledTimes(3);
      expect(mockLogContentRetry).toHaveBeenLastCalledWith(
        mockConfig,
        expect.objectContaining({
          attempt_number: 0,
          error_type: 'PROTOCOL_TAG_LEAK',
          retry_delay_ms: 2000,
        }),
      );
      expect(hasChunkText(events, ' recovered')).toBe(true);
    });

    it('should cap recovery attempts at MAX_OUTPUT_RECOVERY_ATTEMPTS (3)', async () => {
      // Every stream is text + MAX_TOKENS (no functionCall).
      //
      // 日本語
      // 全てのストリームはテキストと MAX_TOKENS だけで、functionCall は含みません。
      streamMock().mockImplementation(async () => truncated('x'));
      await drain(await sendPro('infinite loop test', 'prompt-recovery-cap'));
      // 1 initial + 1 escalation + 3 recovery.
      //
      // 日本語
      // 初回 1 回、上限引き上げ 1 回、復旧 3 回です。
      expectStreamCalls(5);
    });

    it('should pop dangling recovery message and emit STOP chunk when recovery throws', async () => {
      serveStreams(
        truncated('partial'),
        truncated('still partial'),
        // No chunks: processStreamResponse rejects with NO_FINISH_REASON.
        //
        // 日本語
        // チャンクがないため、processStreamResponse は NO_FINISH_REASON で失敗します。
        streamOf<GenerateContentResponse>(),
      );
      const events = await collect(
        await sendPro('recovery fails', 'prompt-recovery-fail'),
      );

      // The last chunk is the catch's synthetic STOP chunk.
      //
      // 日本語
      // 最後のチャンクは catch が作った仮の STOP チャンクです。
      const lastChunk = eventsOfType(events, StreamEventType.CHUNK).at(-1)!;
      expect(
        (lastChunk as { value: GenerateContentResponse }).value.candidates?.[0]
          ?.finishReason,
      ).toBe('STOP');
      // No dangling recovery user message: roles alternate, so providers don't
      // reject the next turn as consecutive same-role content.
      //
      // 日本語
      // 復旧用のユーザーメッセージは取り残されません。役割の交互順を保つため、
      // プロバイダーが次のターンを同じ役割の連続として拒否することはありません。
      const history = chat.getHistory();
      expectAlternatingRoles(history);
      // The tail is the escalated model turn with real parts, no placeholder.
      //
      // 日本語
      // 末尾は実際の出力を含む、上限引き上げ後のモデルターンです。仮の出力はありません。
      const last = history.at(-1)!;
      expect(last.role).toBe('model');
      expect(last.parts!.length).toBeGreaterThan(0);
    });

    it('should pop both the partial model turn AND the recovery user message when recovery throws after a functionCall', async () => {
      // Pop ordering: the recovery stream yields a functionCall and throws, so
      // history ends [..., user(OUTPUT_RECOVERY_MESSAGE), model(partial fc)]
      // and a naive "pop if last is user" strands the control prompt. The
      // catch pops the model turn FIRST, then the user turn, and clears the
      // partial-push markers so the `finally` JSONL flush cannot resurrect it.
      //
      // 日本語
      // 復旧ストリームが functionCall を出した後に失敗した場合の、末尾の除去順序です。
      // 履歴の末尾は [..., user(OUTPUT_RECOVERY_MESSAGE), model(partial fc)] になります。
      // 末尾がユーザーターンの場合だけ取り除くと、制御用のプロンプトが残ります。
      // catch では先にモデルターン、次にユーザーターンを取り除き、
      // 途中出力の印も消して、finally の JSONL の書き出しで復元されないようにします。
      serveStreams(
        truncated('initial'), // → escalation（上限引き上げへ進みます。）
        truncated('escalated'), // → recovery iteration 1（復旧の一回目へ進みます。）
        readCallThenThrow(
          '/tmp/r.txt',
          'call_recovery_throw',
          'synthetic recovery mid-tool_use cut',
        ),
      );
      // The catch swallows the error and emits a synthetic STOP chunk.
      //
      // 日本語
      // catch はエラーを再送出せず、仮の STOP チャンクを出します。
      await drain(
        await sendPro(
          'recovery throws after functionCall',
          'prompt-recovery-fc-throw',
        ),
      );

      const history = chat.getHistory();
      // A stranded control prompt would pollute history and bias later turns.
      //
      // 日本語
      // 制御用プロンプトが残ると、履歴に混ざって以降のターンに影響します。
      expectNoRecoveryPrompt(history);
      // The partial model[functionCall] goes too: a dangling tool_use gets a
      // synthetic `error` response next send and the late real result is
      // deduped away ("execution result was not recorded" for a success).
      //
      // 日本語
      // 途中の model[functionCall] も取り除きます。対応のない tool_use が残ると、
      // 次の送信で仮の error の応答が補われ、遅れて届いた実際の結果が
      // 重複として除かれます。成功していても「execution result was not recorded」と表示されます。
      expect(
        history.some((entry) =>
          (entry.parts ?? []).some(
            (part) => part.functionCall?.id === 'call_recovery_throw',
          ),
        ),
      ).toBe(false);
      expectAlternatingRoles(history);
      // The escalated response stays as the user-visible answer.
      //
      // 日本語
      // 上限引き上げ後の応答が、ユーザーへの回答として残ります。
      expect(history.at(-1)!.role).toBe('model');
      expect(lastText()).toContain('escalated');
    });

    it('should stop recovery mid-loop when a later iteration emits functionCall', async () => {
      // Cross-iteration guard: iteration 1 returns text, iteration 2 a
      // functionCall; the loop must break before iteration 3 adds a user turn.
      //
      // 日本語
      // 復旧の繰り返しをまたぐ検証です。一回目はテキスト、二回目は functionCall を返します。
      // 三回目の繰り返しでユーザーターンを追加する前に、ループを抜ける必要があります。
      serveStreams(
        truncated('initial'),
        truncated('escalated'),
        truncated('recovery 1 text'),
        truncatedWriteCall(),
      );
      await drain(await sendPro('mixed recovery', 'prompt-recovery-mixed'));

      // 1 initial + 1 escalation + 2 recovery; iteration 3 never calls.
      //
      // 日本語
      // 初回 1 回、上限引き上げ 1 回、復旧 2 回で、復旧の三回目は呼び出しません。
      expectStreamCalls(4);
      expectEndsOnFunctionCall();
    });

    it('should coalesce successful recovery iterations into the preceding model turn', async () => {
      // Two iterations then STOP; uncoalesced, OUTPUT_RECOVERY_MESSAGE would
      // persist as a user turn and bias every later model call.
      //
      // 日本語
      // 復旧を二回行ってから STOP で終わります。ターンをまとめなければ
      // OUTPUT_RECOVERY_MESSAGE がユーザーターンとして残り、以降全てのモデル呼び出しに影響します。
      serveStreams(
        truncated('A'),
        truncated('B'),
        truncated('C'),
        textStream('D'),
      );
      await drain(await sendPro('essay', 'prompt-recovery-coalesce'));

      const history = chat.getHistory();
      // The recovery pairs fold back into one user + one model turn.
      //
      // 日本語
      // 復旧で追加した対をまとめて、ユーザーターン一つとモデルターン一つに戻します。
      expect(history.length).toBe(2);
      expect(history[0]!.role).toBe('user');
      expect(history[1]!.role).toBe('model');
      expectNoRecoveryPrompt(history);
      // Escalation and recovery content merge in order (B → C → D).
      //
      // 日本語
      // 上限引き上げ後と復旧の内容は B、C、D の順に結合します。
      expect(lastText()).toBe('BCD');
    });

    it('rolls back an escalated partial tool call when the stream fails', async () => {
      // The escalated attempt pushes a partial model[functionCall] and stages
      // its recording before failing; both roll back so later sends and
      // resumes don't repair an incomplete call with a synthetic result.
      //
      // 日本語
      // 上限引き上げ後の試行は失敗前に途中の model[functionCall] を追加し、記録を準備します。
      // 両方をロールバックし、以降の送信と再開の際に
      // 未完了の呼び出しが仮の結果で補修されないようにします。
      const recordAssistantTurn = vi.fn();
      const chatWithRecording = chatWithRecorder(recordAssistantTurn);
      serveStreams(
        truncated('partial answer'), // → escalation（上限引き上げへ進みます。）
        // The escalated request is cut mid-tool_use.
        //
        // 日本語
        // 上限を引き上げたリクエストは、tool_use の途中で切断されます。
        readCallThenThrow(
          '/tmp/escalated.txt',
          'call_escalation_throw',
          'synthetic mid-tool_use cut on escalated stream',
        ),
      );

      const stream = await sendPro(
        'kick off',
        'prompt-escalation-flush',
        chatWithRecording,
      );
      // Escalation errors do not retry, so the cut escapes.
      //
      // 日本語
      // 上限引き上げ時のエラーでは再試行しないため、切断エラーが伝播します。
      await expect(drain(stream)).rejects.toThrow(/synthetic mid-tool_use cut/);

      expect(chatWithRecording.getHistory()).toEqual([userText('kick off')]);
      const recordedHasPartial = recordAssistantTurn.mock.calls.some((call) =>
        (
          call[0] as { message?: Array<{ functionCall?: { id?: string } }> }
        )?.message?.some((p) => p.functionCall?.id === 'call_escalation_throw'),
      );
      expect(recordedHasPartial).toBe(false);
    });
  });
  describe('redactApprovedPlanFromHistory', () => {
    // The scheduler's post-approval rewrite: an approved plan would otherwise
    // stay in history as the model's own call arg and be regurgitated (#6237).
    //
    // 日本語
    // スケジューラーが承認後に履歴を書き換えます。書き換えなければ、承認済みの計画が
    // モデル呼び出しの引数として履歴に残り、モデルが再び出力する場合があります（#6237）。
    const REPLACEMENT = '[Plan approved and saved to /tmp/p.md]';

    const chatWith = (history: Content[]) =>
      new LlmChat({} as unknown as Config, {}, history);

    /** A chat whose only turn is a model call `name(args)` with `id`. （ID が id のモデル呼び出し name(args) を唯一のターンとして持つチャットです。） */
    const chatWithCall = (
      id: string,
      name: string,
      args: Record<string, unknown>,
    ) => chatWith([content('model', fnCall(name, args, id))]);

    const redact = (target: LlmChat, id: string, expectedPlan?: string) =>
      target.redactApprovedPlanFromHistory(id, REPLACEMENT, expectedPlan);

    const planArg = (target: LlmChat) =>
      target.getHistory()[0]!.parts![0]!.functionCall!.args!['plan'];

    it('rewrites only the plan arg of the matching exit_plan_mode call', () => {
      const chat = chatWith([
        userText('plan it'),
        content(
          'model',
          { text: 'My plan follows.' },
          fnCall(
            'exit_plan_mode',
            { plan: 'SECRET BIG PLAN', originalRequest: 'plan it' },
            'call-plan',
          ),
        ),
      ]);

      expect(redact(chat, 'call-plan')).toBe(true);

      const entry = chat.getHistory()[1]!;
      const call = entry.parts![1]!.functionCall!;
      expect(call.args!['plan']).toBe(REPLACEMENT);
      expect(call.args!['originalRequest']).toBe('plan it');
      expect(call.id).toBe('call-plan');
      expect(entry.parts![0]).toEqual({ text: 'My plan follows.' });
      expect(JSON.stringify(chat.getHistory())).not.toContain(
        'SECRET BIG PLAN',
      );
    });

    it('returns false when no matching call id or tool name exists', () => {
      const chat = chatWithCall('call-other', 'write_file', {
        plan: 'not a plan tool',
      });
      expect(redact(chat, 'call-plan')).toBe(false);
      expect(redact(chat, 'call-other')).toBe(false);
      expect(planArg(chat)).toBe('not a plan tool');
    });

    it('returns false when expectedPlan differs from the in-history plan', () => {
      const chat = chatWithCall('call-plan', 'exit_plan_mode', {
        plan: 'SECRET BIG PLAN',
      });
      // Never-lie invariant: a stale/different on-disk plan blocks the
      // rewrite entirely; a matching expectedPlan still rewrites.
      //
      // 日本語
      // 計画への参照は実際の内容と一致する必要があります。ディスクにある計画が古いか異なる場合は、
      // 一切書き換えません。expectedPlan が一致する場合は引き続き書き換えます。
      expect(redact(chat, 'call-plan', 'a different plan')).toBe(false);
      expect(planArg(chat)).toBe('SECRET BIG PLAN');
      expect(redact(chat, 'call-plan', 'SECRET BIG PLAN')).toBe(true);
    });

    it('returns false when the matching call has no string plan arg', () => {
      const chat = chatWithCall('call-plan', 'exit_plan_mode', {});
      expect(redact(chat, 'call-plan')).toBe(false);
    });
  });

  describe('redactApprovedPlansInHistory (load-side, #6237)', () => {
    // The recording JSONL keeps the full plan arg (captured before the tool
    // runs), so --resume re-feeds it; this pass runs on every wholesale load.
    //
    // 日本語
    // JSONL にはツール実行前に記録した計画の引数全体が残るため、
    // --resume はそれを読み込み直します。この処理は履歴全体の読み込みのたびに実行します。
    const PLAN = '## Plan\n\nresume leak fixture';
    const PLAN_PATH = '/plans/session.md';

    const planCall = (id: string, args: Record<string, unknown>) =>
      content('model', fnCall('exit_plan_mode', args, id));
    const planVerdict = (id: string, output: string) =>
      content('user', fnResponse('exit_plan_mode', { output }, id));

    const approvedHistory = (): Content[] => [
      userText('plan it'),
      planCall('call-a', { plan: PLAN, originalRequest: 'plan it' }),
      planVerdict(
        'call-a',
        'User approved. You can now start coding. Start with updating your todo list if applicable.',
      ),
    ];

    const planAt = (history: Content[], index = 1) =>
      history[index]!.parts![0]!.functionCall!.args!['plan'];

    /** A chat whose config points at `planFile`, loaded via setHistory. （設定が planFile を指し、setHistory で読み込んだチャットです。） */
    function setHistoryWithPlanFile(planFile: string) {
      const chat = new LlmChat(
        {
          getPlanFilePath: () => planFile,
          getToolRegistry: () => undefined,
        } as unknown as Config,
        {},
        [],
      );
      chat.setHistory(approvedHistory());
      return chat.getHistory();
    }

    // The node:fs mock reads mockFileSystem: writing the plan is a Map insert.
    //
    // 日本語
    // node:fs のモックは mockFileSystem を読むので、計画の書き込みは Map に値を追加して再現します。
    function withPlanFile(planFile: string, fn: () => void) {
      mockFileSystem.set(planFile, PLAN);
      try {
        fn();
      } finally {
        mockFileSystem.delete(planFile);
      }
    }

    it('rewrites approved calls whose plan matches the on-disk file', () => {
      const out = redactApprovedPlansInHistory(
        approvedHistory(),
        PLAN,
        PLAN_PATH,
      );
      expect(out).not.toBeNull();
      const call = out![1]!.parts![0]!.functionCall!;
      expect(call.args!['plan']).toBe(approvedPlanRedactionText(PLAN_PATH));
      expect(call.args!['originalRequest']).toBe('plan it');
      expect(JSON.stringify(out)).not.toContain('resume leak fixture');
    });

    it('redacts only the approved call when a rejected call shares the plan text', () => {
      const out = redactApprovedPlansInHistory(
        [
          userText('plan it'),
          planCall('call-rejected', { plan: PLAN }),
          planVerdict(
            'call-rejected',
            'Plan execution was not approved. Remaining in plan mode.',
          ),
          planCall('call-approved', { plan: PLAN }),
          planVerdict(
            'call-approved',
            'User approved. You can now start coding.',
          ),
        ],
        PLAN,
        PLAN_PATH,
      );
      expect(out).not.toBeNull();
      // The rejected call keeps its plan (the model needs it for revision).
      //
      // 日本語
      // 拒否した呼び出しでは、モデルが修正に使えるよう計画を残します。
      expect(planAt(out!)).toBe(PLAN);
      expect(planAt(out!, 3)).toBe(approvedPlanRedactionText(PLAN_PATH));
    });

    it('returns null when the response was not an approval', () => {
      const history = approvedHistory();
      history[2] = planVerdict(
        'call-a',
        'Plan execution was not approved. Remaining in plan mode.',
      );
      expect(redactApprovedPlansInHistory(history, PLAN, PLAN_PATH)).toBeNull();
    });

    it('returns null when the on-disk plan differs (stale file)', () => {
      expect(
        redactApprovedPlansInHistory(
          approvedHistory(),
          'a different, later plan',
          PLAN_PATH,
        ),
      ).toBeNull();
    });

    it('is applied by setHistory when the plan file exists', () => {
      const planFile = '/plans/wired-session.md';
      withPlanFile(planFile, () => {
        expect(planAt(setHistoryWithPlanFile(planFile))).toBe(
          approvedPlanRedactionText(planFile),
        );
      });
    });

    it('is applied by the constructor for rehydrated history', () => {
      const planFile = '/plans/ctor-session.md';
      withPlanFile(planFile, () => {
        const chat = new LlmChat(
          { getPlanFilePath: () => planFile } as unknown as Config,
          {},
          approvedHistory(),
        );
        expect(planAt(chat.getHistory())).toBe(
          approvedPlanRedactionText(planFile),
        );
      });
    });

    it('setHistory leaves history alone when no plan file exists', () => {
      expect(planAt(setHistoryWithPlanFile('/plans/never-written.md'))).toBe(
        PLAN,
      );
    });
  });

  describe('redactStructuredOutputArgsForRecording', () => {
    // The recording JSONL is re-fed on `--continue` / `--resume`; for
    // `--json-schema` runs the structured_output args ARE the user's payload
    // (on stdout), and recording them contradicts ToolCallEvent redaction.
    //
    // 日本語
    // --continue や --resume は JSONL の記録を再び読み込みます。
    // --json-schema を指定した実行では、structured_output の引数が標準出力に出るユーザーのペイロードそのものです。
    // これを記録すると、ToolCallEvent でペイロードを伏せる処理と整合しません。

    it('replaces args on a structured_output functionCall with the placeholder', () => {
      const payload = {
        extracted: 'sensitive answer',
        score: 0.9,
        details: { token: 'shhhh' },
      };
      const result = redactStructuredOutputArgsForRecording(
        fnCall('structured_output', payload, 'call-1'),
      );
      expect(result).not.toBeNull();
      expect(result!.functionCall.name).toBe('structured_output');
      expect(result!.functionCall.id).toBe('call-1');
      expect(result!.functionCall.args).toEqual({
        __redacted: 'structured_output payload (see stdout result)',
      });
      // The original payload must NOT survive in any field of the output.
      //
      // 日本語
      // 出力のどのフィールドにも元のペイロードが残らないことを確認します。
      expect(JSON.stringify(result)).not.toContain('sensitive answer');
      expect(JSON.stringify(result)).not.toContain('shhhh');
    });

    it('passes non-structured_output functionCalls through untouched', () => {
      const original = {
        id: 'call-2',
        name: 'write_file',
        args: { path: '/tmp/x', content: 'hello' },
      };
      const result = redactStructuredOutputArgsForRecording({
        functionCall: original,
      });
      expect(result).not.toBeNull();
      expect(result!.functionCall).toEqual(original);
      // Identity is not required; the args must equal the input (no redaction).
      //
      // 日本語
      // オブジェクトの同一性は不要ですが、引数の内容は入力と一致する必要があります。このケースでは伏せ字にしません。
      expect(result!.functionCall.args).toEqual({
        path: '/tmp/x',
        content: 'hello',
      });
    });

    it('preserves thoughtSignature on ordinary function calls', () => {
      const result = redactStructuredOutputArgsForRecording({
        functionCall: { id: 'call-read', name: 'read_file', args: {} },
        thoughtSignature: 'sig-record',
      });

      expect(result).toEqual({
        functionCall: { id: 'call-read', name: 'read_file', args: {} },
        thoughtSignature: 'sig-record',
      });
    });

    it('preserves thoughtSignature while redacting structured output args', () => {
      const result = redactStructuredOutputArgsForRecording({
        functionCall: {
          id: 'call-output',
          name: 'structured_output',
          args: { sensitive: 'payload' },
        },
        thoughtSignature: 'sig-record',
      });

      expect(result).toEqual({
        functionCall: {
          id: 'call-output',
          name: 'structured_output',
          args: { __redacted: 'structured_output payload (see stdout result)' },
        },
        thoughtSignature: 'sig-record',
      });
    });

    it('returns null for parts with no functionCall', () => {
      expect(redactStructuredOutputArgsForRecording({ text: 'hi' })).toBeNull();
      expect(redactStructuredOutputArgsForRecording({})).toBeNull();
    });

    it('does not mutate the input part', () => {
      const original = fnCall(
        'structured_output',
        { ok: true, data: [1, 2, 3] },
        'call-3',
      );
      const snapshot = JSON.parse(JSON.stringify(original));
      redactStructuredOutputArgsForRecording(original);
      expect(original).toEqual(snapshot);
    });
  });

  /** Pin the idle-clear config `compressFast` reads. （compressFast が読む、アイドル時の消去設定を固定します。） */
  const pinFastCompressionIdleClear = () =>
    vi.mocked(mockConfig.getClearContextOnIdle).mockReturnValue({
      toolResultsThresholdMinutes: 30,
      toolResultsNumToKeep: 1,
    });

  /** A question and a model answer with a long thought `compressFast` drops. （質問と、長い思考を含むモデル回答です。その思考を compressFast が削除します。） */
  const thoughtHistory = (): Content[] => [
    userText('question'),
    content(
      'model',
      { text: 'reasoning '.repeat(100), thought: true },
      { text: 'answer' },
    ),
  ];

  // Compression logic is tested in chatCompressionService.test.ts; this
  // covers LlmChat's per-chat state: the consecutiveFailures breaker, token
  // counts, history replacement and conditional telemetry mirroring.
  //
  // 日本語
  // 圧縮ロジック自体は chatCompressionService.test.ts でテストしています。ここでは LlmChat の
  // チャット単位の状態を検証します。連続失敗による停止の consecutiveFailures、トークン数、
  // 履歴の置き換え、条件付きのテレメトリ反映が対象です。
  describe('tryCompress (per-chat state)', () => {
    /** Mock the service at the boundary with a canned result. （サービスとの境界でモックを使い、用意した結果を返します。） */
    const mockCompressionService = (result: 'compressed' | 'failed-inflated') =>
      mockCompress(
        result === 'compressed'
          ? compressResult(
              CompressionStatus.COMPRESSED,
              [userText('summary'), modelText('ok'), userText('latest')],
              1000,
              200,
              true,
            )
          : compressResult(
              CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
              null,
              1000,
              1100,
            ),
      );

    const checkpointWith = (estimated: boolean) =>
      expect.objectContaining({
        info: expect.objectContaining({ newTokenCountIsEstimated: estimated }),
      });

    /** `compressFast` on a fresh chat holding `thoughtHistory()`. （thoughtHistory() を持つ新しいチャットで compressFast を実行します。） */
    function compressFastChat(
      seededApiCount?: number,
      recorder?: Record<string, unknown>,
    ) {
      pinFastCompressionIdleClear();
      const fastChat = newChat({
        history: thoughtHistory(),
        recorder,
      });
      if (seededApiCount !== undefined) {
        fastChat.seedResumeTokenCounts(seededApiCount, 0, false);
      }
      return { fastChat, info: fastChat.compressFast().info };
    }

    it('replaces history and updates per-chat lastPromptTokenCount on COMPRESSED', async () => {
      mockCompressionService('compressed');
      chat.setHistory([userText('a'), modelText('b'), userText('c')]);

      const info = await chat.tryCompress('p1');

      expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(chat.getHistory()).toHaveLength(3);
      expect(chat.getHistory()[0]).toEqual(userText('summary'));
      expect(chat.getLastPromptTokenCount()).toBe(200);
    });

    it('awaits the Managed checkpoint including pending input before applying compressed history', async () => {
      const compress = mockCompressionService('compressed');
      const before = [userText('old question'), modelText('old answer')];
      chat.setHistory(before);
      let release: () => void = () => {};
      let observed: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        observed = resolve;
      });
      const observer = vi.fn(async () => {
        observed();
        await gate;
      });
      chat.setCompressionObserver(observer, { restoreRecentFiles: false });
      const pending = userText('new question');
      markApiHistoryPrompt(pending, 'hosted');
      const running = chat.tryCompress('hosted', false, undefined, {
        pendingUserMessage: pending,
      });
      await ready;
      expect(chat.getHistory()).toEqual(before);
      expect(observer).toHaveBeenCalledWith(
        expect.objectContaining({
          compressedHistory: [
            userText('summary'),
            modelText('ok'),
            userText('latest'),
            pending,
          ],
          summaryPrefixLength: 3,
          promptIds: [null, null, null, 'hosted'],
        }),
      );
      expect(compress.mock.calls[0][1].restoreRecentFiles).toBe(false);
      release();
      await running;
      expect(chat.getHistory()).toEqual([
        userText('summary'),
        modelText('ok'),
        userText('latest'),
      ]);
    });

    it('passes the retained-operation boundary and prompt ownership to the checkpoint', async () => {
      const retained = modelText('latest original response');
      markApiHistoryPrompt(retained, 'original-prompt');
      const compressed = compressResult(
        CompressionStatus.COMPRESSED,
        [
          userText('summary'),
          modelText('Understood.'),
          userText('Recent operation follows.'),
          retained,
        ],
        1000,
        200,
        true,
      );
      compressed.info.summaryPrefixLength = 3;
      mockCompress(compressed);
      const observer = vi.fn();
      chat.setCompressionObserver(observer);
      const pending = userText('next question');
      markApiHistoryPrompt(pending, 'next-prompt');

      await chat.tryCompress('next-prompt', true, undefined, {
        pendingUserMessage: pending,
      });

      expect(observer).toHaveBeenCalledWith(
        expect.objectContaining({
          summaryPrefixLength: 3,
          compressedHistory: [
            userText('summary'),
            modelText('Understood.'),
            userText('Recent operation follows.'),
            retained,
            pending,
          ],
          promptIds: [null, null, null, 'original-prompt', 'next-prompt'],
        }),
      );
      expect(chat.getHistoryShallow()[3]).toEqual(retained);
    });

    it('keeps live history unchanged when the Managed compression checkpoint is refused', async () => {
      mockCompressionService('compressed');
      const before = [userText('old question'), modelText('old answer')];
      chat.setHistory(before);
      chat.setCompressionObserver(async () => {
        throw new Error('checkpoint refused');
      });
      await expect(chat.tryCompress('hosted', true)).rejects.toThrow(
        'checkpoint refused',
      );
      expect(chat.getHistory()).toEqual(before);
    });

    it('mirrors lastPromptTokenCount to the global telemetry only when wired', async () => {
      mockCompressionService('compressed');
      // `chat` was constructed with telemetryService=uiTelemetryService.
      //
      // 日本語
      // chat は telemetryService=uiTelemetryService を指定して作成済みです。
      await chat.tryCompress('p2');
      expect(uiTelemetryService.setLastPromptTokenCount).toHaveBeenCalledWith(
        200,
      );

      // A subagent-style chat without telemetryService must NOT touch the
      // global singleton (constructor docstring); its own counter updates.
      //
      // 日本語
      // telemetryService のないサブエージェントのようなチャットは、グローバルなシングルトンに
      // 触れてはいけません。自身のカウンターだけを更新します（コンストラクターの説明を参照）。
      const subagentChat = new LlmChat(mockConfig, config, []);
      vi.mocked(uiTelemetryService.setLastPromptTokenCount).mockClear();
      mockCompressionService('compressed');
      const info = await subagentChat.tryCompress('p3');
      expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(subagentChat.getLastPromptTokenCount()).toBe(200);
      expect(uiTelemetryService.setLastPromptTokenCount).not.toHaveBeenCalled();
    });

    it('increments consecutiveFailures and forwards it to subsequent unforced auto-compactions', async () => {
      const compressSpy = mockCompressionService('failed-inflated');

      const first = await chat.tryCompress('p1');
      expect(first.compressionStatus).toBe(
        CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
      );
      expect(compressSpy).toHaveBeenCalledTimes(1);

      // LlmChat must forward the incremented counter to the next unforced
      // call (the service's threshold logic is tested in its own suite).
      //
      // 日本語
      // LlmChat は増加したカウンターを、次の強制指定のない呼び出しへ渡す必要があります。
      // サービスの閾値の判定は、そのサービスのテストスイートで確認します。
      compressSpy.mockClear();
      compressSpy.mockResolvedValue(compressResult(CompressionStatus.NOOP));
      await chat.tryCompress('p2');
      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(compressSpy.mock.calls[0][1].consecutiveFailures).toBe(1);
    });

    it('forwards force=true to the compression service', async () => {
      const compressSpy = mockCompressionService('compressed');
      await chat.tryCompress('p1', true);
      expect(compressSpy.mock.calls[0][1].force).toBe(true);
    });

    it('derives a compression baseline when no API token count is available', async () => {
      const compressSpy = mockCompressionService('compressed');
      chat.setHistory([userText('x'.repeat(4000)), modelText('acknowledged')]);

      await chat.tryCompress('p-zero-baseline', true);

      expect(compressSpy.mock.calls[0][1].originalTokenCount).toBeGreaterThan(
        0,
      );
      expect(chat.isLastPromptTokenCountEstimated()).toBe(true);
    });

    it('retains estimated provenance across repeated compression', async () => {
      const compressSpy = mockCompressionService('compressed');

      await chat.tryCompress('p-estimated-first', true);
      expect(chat.isLastPromptTokenCountEstimated()).toBe(true);
      await chat.tryCompress('p-estimated-second', true);

      expect(compressSpy).toHaveBeenCalledTimes(2);
      expect(chat.isLastPromptTokenCountEstimated()).toBe(true);
    });

    it('persists estimated provenance in a compression checkpoint', async () => {
      const recordChatCompression = vi.fn();
      const recordingChat = newChat({
        history: [userText('history without usage'), modelText('response')],
        recorder: { recordChatCompression },
      });
      mockCompressionService('compressed');

      await recordingChat.tryCompress('p-estimated-checkpoint', true);

      expect(recordChatCompression).toHaveBeenCalledWith(checkpointWith(true));
    });

    it('preserves an authoritative compression count from the service', async () => {
      const recordChatCompression = vi.fn();
      const recordingChat = newChat({
        history: [userText('history'), modelText('response')],
        recorder: { recordChatCompression },
      });
      mockCompress(
        compressResult(
          CompressionStatus.COMPRESSED,
          [userText('summary'), modelText('ok')],
          1000,
          200,
          false,
        ),
      );

      const info = await recordingChat.tryCompress('p-authoritative', true);

      expect(info.newTokenCountIsEstimated).toBe(false);
      expect(recordingChat.isLastPromptTokenCountEstimated()).toBe(false);
      expect(recordChatCompression).toHaveBeenCalledWith(checkpointWith(false));
    });

    it('marks and records the locally adjusted fast-compression count as estimated', () => {
      const recordChatCompression = vi.fn();
      const { fastChat, info } = compressFastChat(1000, {
        recordChatCompression,
      });

      expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(info.newTokenCount).toBeGreaterThan(0);
      expect(info.newTokenCount).toBeLessThan(1000);
      expect(fastChat.isLastPromptTokenCountEstimated()).toBe(true);
      expect(recordChatCompression).toHaveBeenCalledWith(checkpointWith(true));
      expect(
        recordChatCompression.mock.calls[0][0].summaryPrefixLength,
      ).toBeUndefined();
    });

    it.each([false, true])(
      'records the full-compaction prefix during fast compression (attachment: %s)',
      async (attachment) => {
        pinFastCompressionIdleClear();
        const compacted = await composePostCompactHistory([], 'Summary.', {
          maxFiles: 0,
          planModeActive: attachment,
        });
        const recordChatCompression = vi.fn();
        const fastChat = newChat({
          history: [...compacted, ...thoughtHistory()],
          recorder: { recordChatCompression },
        });
        const result = fastChat.compressFast();
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSED,
        );
        expect(recordChatCompression).toHaveBeenCalledOnce();
        expect(recordChatCompression.mock.calls[0][0].summaryPrefixLength).toBe(
          attachment ? 3 : 2,
        );
        expect(
          recordChatCompression.mock.calls[0][0].compressedHistory.slice(
            0,
            compacted.length,
          ),
        ).toEqual(compacted);
      },
    );

    // Issue #9309: /compress-fast then /compress banners use two scales (API
    // count incl. system prompt + tools vs a history-only re-estimate), so
    // each exposes its estimated side instead of implying lost context.
    //
    // 日本語
    // #9309 では、/compress-fast に続いて /compress を実行すると、通知が違う基準を使います。
    // システムプロンプトとツールを含む API のカウントを使う場合と、履歴だけを再推定する場合があるため、
    // コンテキストが失われたように見えないよう、それぞれで推定した側に印を付けます。
    it('exposes provenance on fast-compression info: API baseline authoritative, adjusted count estimated', () => {
      const { info } = compressFastChat(5000);

      expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(info.originalTokenCountIsEstimated).toBe(false);
      expect(info.newTokenCountIsEstimated).toBe(true);
    });

    it('marks the fast-compression baseline as estimated when no API count exists', () => {
      const { info } = compressFastChat();

      expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(info.originalTokenCount).toBeGreaterThan(0);
      expect(info.originalTokenCountIsEstimated).toBe(true);
    });

    it('reports original-count provenance on the summarize path after a fast compression', async () => {
      pinFastCompressionIdleClear();
      const compressSpy = mockCompressionService('compressed');
      chat.setHistory(thoughtHistory());
      chat.seedResumeTokenCounts(5000, 0, false);

      // /compress-fast leaves the stored count estimate-derived...
      //
      // 日本語
      // /compress-fast が保存したカウントは推定値です。
      chat.compressFast();
      expect(chat.isLastPromptTokenCountEstimated()).toBe(true);
      const adjustedAfterFast = chat.getLastPromptTokenCount();

      // ...so /compress re-estimates locally and marks "before" as estimated.
      //
      // 日本語
      // そのため /compress はローカルで再推定し、圧縮前の値を推定値として示します。
      const info = await chat.tryCompress('p-after-fast', true);

      expect(compressSpy.mock.calls[0][1].originalTokenCount).not.toBe(
        adjustedAfterFast,
      );
      expect(info.originalTokenCountIsEstimated).toBe(true);
    });

    it.each([
      { estimated: false, options: undefined, expected: 321 },
      { estimated: true, options: undefined, expected: 0 },
      {
        estimated: false,
        options: { precomputedEffectiveTokens: 6000 },
        expected: 0,
      },
      {
        estimated: false,
        options: {
          originalTokenCountOverride: { count: 6000, isEstimated: false },
        },
        expected: 0,
      },
    ])(
      'only forwards unaccounted output for a prompt-only API baseline: %j',
      async ({ estimated, options, expected }) => {
        const compressSpy = mockCompressionService('compressed');
        chat.setHistory([userText('a'), modelText('b')]);
        chat.seedResumeTokenCounts(5000, 321, estimated);
        await chat.tryCompress('output-accounting', true, undefined, options);
        expect(compressSpy.mock.calls[0][1].unaccountedOutputTokens).toBe(
          expected,
        );
      },
    );

    it('reports an authoritative original count when the API count is fresh', async () => {
      mockCompressionService('compressed');
      chat.setHistory([userText('a'), modelText('b')]);
      chat.seedResumeTokenCounts(5000, 0, false);

      const info = await chat.tryCompress('p-authoritative-original', true);

      expect(info.originalTokenCountIsEstimated).toBe(false);
    });

    it.each<
      [string, string, Parameters<LlmChat['tryCompress']>[3], number, boolean]
    >([
      // Auto-compaction publishes the precomputed effective count (API base +
      // estimated pending message / previous output): a projection, so it
      // keeps the `~` marker (review probe on #9568).
      //
      // 日本語
      // 自動圧縮は、あらかじめ計算した実効トークン数を表示します。これは API の値を基準に、
      // 送信待ちのメッセージと前回の出力の推定値を加味したものです。
      // 推定値なので ~ を残します（#9568 のレビューで確認）。
      [
        'marks the precomputed effective count as estimated even when the stored API count is authoritative',
        'p-precomputed-effective-estimated',
        {
          precomputedEffectiveTokens: 6200,
          pendingUserMessage: userText('next'),
          trigger: 'auto',
        },
        6200,
        true,
      ],
      // No provider count: the limit/config/default fallback is a projection.
      //
      // 日本語
      // プロバイダーのカウントがない場合に、上限、設定、既定値から得る代替値は推定です。
      [
        'keeps a fallback override estimated while publishing its count',
        'p-override-fallback-estimated',
        {
          originalTokenCountOverride: { count: 128_000, isEstimated: true },
          precomputedEffectiveTokens: 128_000,
          trigger: 'auto',
        },
        128_000,
        true,
      ],
      // Only a provider-reported actual count may drop the `~` marker.
      //
      // 日本語
      // ~ を外せるのは、プロバイダーが報告した実測値だけです。
      [
        'treats a provider-reported actualTokens override as authoritative',
        'p-override-actual-authoritative',
        {
          originalTokenCountOverride: { count: 135_000, isEstimated: false },
          precomputedEffectiveTokens: 135_000,
          trigger: 'auto',
        },
        135_000,
        false,
      ],
    ])('%s', async (_title, promptId, options, sentCount, estimated) => {
      const compressSpy = mockCompressionService('compressed');
      chat.setHistory([userText('a'), modelText('b')]);
      chat.seedResumeTokenCounts(5000, 0, false);

      const info = await chat.tryCompress(promptId, true, undefined, options);

      expect(compressSpy.mock.calls[0][1].originalTokenCount).toBe(sentCount);
      expect(info.originalTokenCountIsEstimated).toBe(estimated);
    });
  });

  // #9454: API counts describe the serialization of the route (model + auth
  // + endpoint) that produced them. /model keeps this LlmChat, so the old
  // route's counts must not anchor admission, clamp or compression.
  //
  // 日本語
  // #9454 では、API のカウントが、その値を返したルート（モデル、認証、
  // エンドポイント）でシリアライズしたデータの大きさを表します。
  // /model 後も同じ LlmChat を使うため、送信可否、上限の調整、圧縮に旧ルートの値を使ってはいけません。
  describe('pressure-aware tool submission (#2566)', () => {
    // 1M window: auto-compaction triggers at 850_000 tokens. A seeded report
    // just below it leaves (850_000 - 846_010 - new) / 1.5 ≈ 2.6k tokens of
    // headroom, i.e. a ~10k-char budget, under the 25k static default.
    //
    // 日本語
    // コンテキスト枠が 1M なら、自動圧縮は 850_000 トークンで起動します。
    // 直前の初期値を設定すると、余裕は (850_000 - 846_010 - 新規分) / 1.5 で約 2.6K トークンです。
    // 約 10K 文字に相当し、固定の既定値 25K 文字を下回ります。
    const NEAR_AUTO = 846_000;
    beforeEach(() => {
      mockConfig.getTruncateToolOutputThreshold = () => 25_000;
      mockConfig.isTruncateToolOutputThresholdExplicit = () => false;
      mockConfig.getToolOutputBatchBudget = () => 200_000;
      mockGeneratorConfig({ contextWindowSize: 1_000_000 });
      vi.spyOn(chat, 'tryCompress').mockResolvedValue({
        compressionStatus: CompressionStatus.NOOP,
        originalTokenCount: 0,
        newTokenCount: 0,
      });
    });
    const result = (id = 'anonymous-result', fill = 'x') =>
      fnResponse('shell', { output: fill.repeat(20_000) }, id);
    /** The characters of the `field` slot across the `index`th request. （index 番目のリクエストで field に入る全ての文字を数えます。） */
    const slotChars = (index: number, field: 'output' | 'error') =>
      (requestAt(index).contents as Content[])
        .flatMap((entry) => entry.parts ?? [])
        .map((part) => part.functionResponse?.response?.[field])
        .reduce<number>(
          (total, text) => total + (typeof text === 'string' ? text.length : 0),
          0,
        );
    const resultChars = (index: number) => slotChars(index, 'output');
    /** The string outputs of the `index`th request's function responses. （index 番目のリクエストの関数応答から、文字列の出力を取り出します。） */
    const resultOutputs = (index: number) =>
      (requestAt(index).contents as Content[])
        .flatMap((entry) => entry.parts ?? [])
        .map((part) => part.functionResponse?.response?.['output'])
        .filter((output): output is string => typeof output === 'string');
    /** A per-tool-layer spill envelope whose recovery pointer sits at the front. （ツール単位の上限を超えた結果を表す形式です。復元用の参照を先頭に置きます。） */
    const spillEnvelope = (
      n: number,
      base = '/home/runner/.qwen/tmp/project-temp-dir',
    ) =>
      `<persisted-output>\nOutput too large (512 KB). Full output saved to: ${base}/shell_${'a'.repeat(12)}${n}.log\nFull output sha256: ${'f'.repeat(64)}\nNote: this file may be cleaned up after 24 hours.\n\nPreview (up to 2100 chars):\n${'p'.repeat(1_900)}\n</persisted-output>`;
    const reportUsage = async (promptTokenCount: number, target = chat) => {
      mockStreamsOnce(
        textStream('ok', {
          promptTokenCount,
          totalTokenCount: promptTokenCount + 10,
        }),
        textStream('done'),
      );
      await sendDrain('start', 'first', target);
    };

    it('does not certify a truncation the send never applied', async () => {
      await reportUsage(NEAR_AUTO);
      // Far smaller than any budget this send can offer, so the result ships
      // byte-identical: the pressure measurement must not leave a stamp that
      // reads as "truncated, applied_budget 0" on those very parts.
      //
      // 日本語
      // 今回の送信に割り当て得る予算の最小値よりも十分に小さいため、結果はバイト単位で変わらずに届きます。
      // 容量逼迫の計測で、これらの要素そのものに
      // "truncated, applied_budget 0" と読める印を付けてはいけません。
      await sendDrain(
        [fnResponse('shell', { output: 'y'.repeat(200) }, 'intact-result')],
        'second',
      );
      const dispatched = (requestAt(1).contents as Content[]).flatMap(
        (entry) => entry.parts ?? [],
      );
      const responses = dispatched.filter((part) => part.functionResponse);
      expect(responses.length).toBeGreaterThan(0);
      for (const part of responses) {
        const provenance = getToolOutputProvenance(part);
        expect(provenance?.truncated ?? false).toBe(false);
        expect(provenance?.budget).toBeUndefined();
      }
      expect(resultChars(1)).toBe(200);
    });

    it('shrinks results to the headroom left before auto-compaction', async () => {
      await reportUsage(NEAR_AUTO);
      await sendDrain(
        attachToolOutputProvenance([result()], {
          callId: 'anonymous-result',
          toolName: 'shell',
          promptId: 'second',
          toolType: 'native',
        }),
        'second',
      );
      expect(resultChars(1)).toBeLessThan(20_000);
      expect(resultChars(1)).toBeLessThan(12_000);
      const sent = (requestAt(1).contents as Content[])
        .flatMap((content) => content.parts ?? [])
        .find((part) => part.functionResponse?.id === 'anonymous-result')!;
      expect(getToolOutputProvenance(sent)?.budgetSource).toBe('send_guard');
      expect(
        vi
          .mocked(logToolResultSize)
          .mock.calls.some(([, event]) =>
            event.call_id?.startsWith('send-boundary-'),
          ),
      ).toBe(false);
      expect(
        vi.mocked(chat.tryCompress).mock.calls.at(-1)?.[3]
          ?.precomputedEffectiveTokens,
      ).toBeLessThan(850_000);
    });

    const fixedInputSetters = [
      [
        'resolved system instruction',
        (changed: boolean) =>
          chat.setSystemInstructionResolver(() =>
            changed ? 'x'.repeat(20_000) : 'base',
          ),
      ],
      [
        'system instruction',
        (changed: boolean) =>
          chat.setSystemInstruction(changed ? 'x'.repeat(20_000) : 'base'),
      ],
      [
        'session-start context',
        (changed: boolean) =>
          chat.setSessionStartContext(changed ? 'x'.repeat(20_000) : 'base'),
      ],
      [
        'tool declarations',
        (changed: boolean) =>
          chat.setTools([
            {
              functionDeclarations: [
                {
                  description: changed ? 'x'.repeat(20_000) : 'base',
                  name: 'inspect',
                },
              ],
            },
          ]),
      ],
    ] as const;

    it.each(fixedInputSetters)(
      'falls back after changed %s without clearing token counters',
      async (_name, rebind) => {
        rebind(false);
        await reportUsage(NEAR_AUTO);
        const counters = [
          chat.getLastPromptTokenCount(),
          chat.getLastOutputTokenCount(),
          chat.getLastCachedContentTokenCount(),
        ];
        rebind(true);
        expect([
          chat.getLastPromptTokenCount(),
          chat.getLastOutputTokenCount(),
          chat.getLastCachedContentTokenCount(),
        ]).toEqual(counters);
        await sendDrain([result()], 'second');
        expect(resultChars(1)).toBe(20_000);
      },
    );

    it.each(fixedInputSetters)(
      'retains pressure headroom after equivalent %s',
      async (_name, rebind) => {
        rebind(false);
        chat.setTools([
          { functionDeclarations: [{ name: 'inspect', description: 'base' }] },
        ]);
        await reportUsage(NEAR_AUTO);
        rebind(false);
        await sendDrain([result()], 'second');
        expect(resultChars(1)).toBeLessThan(12_000);
      },
    );

    it('does not reanchor an old response after tools change in flight', async () => {
      const pendingResponse = async function* () {
        chat.setTools([
          {
            functionDeclarations: [
              { name: 'new_tool', description: 'x'.repeat(20_000) },
            ],
          },
        ]);
        yield* textStream('ok', {
          promptTokenCount: NEAR_AUTO,
          totalTokenCount: NEAR_AUTO + 10,
        });
      };
      mockStreamsOnce(pendingResponse(), textStream('done'));
      await sendDrain('start', 'first');
      expect(chat.getLastPromptTokenCount()).toBe(NEAR_AUTO);
      expect(chat.getLastOutputTokenCount()).toBe(10);
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBe(20_000);
    });

    // A pressure-monitor `compact_history` can replace the history between
    // dispatch and acceptance; its token count must not anchor the next send.
    //
    // 日本語
    // 容量を監視する compact_history により、送信と受理の間で履歴が置き換わることがあります。
    // このリクエストのトークン数を次の送信の基準にしてはいけません。
    it('does not reanchor a response whose history was replaced in flight', async () => {
      const pendingResponse = async function* () {
        yield* textStream('ok', {
          promptTokenCount: NEAR_AUTO,
          totalTokenCount: NEAR_AUTO + 10,
        });
        chat.setHistory([userText('compacted'), modelText('ack')]);
      };
      mockStreamsOnce(pendingResponse(), textStream('done'));
      await sendDrain('start', 'first');
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBe(20_000);
    });

    it('does not reanchor a retried response after fixed inputs change during backoff', async () => {
      // `request` is built once, so the retry still carries the pre-change
      // system instruction; its usage must not anchor the next send.
      //
      // 日本語
      // request は一度だけ組み立てるため、再試行にも変更前の
      // システム指示が含まれます。この使用量を次の送信の基準にしてはいけません。
      mockRetryWithBackoff.mockImplementationOnce(async (apiCall) => {
        await apiCall().catch(() => {});
        chat.setSystemInstruction('x'.repeat(20_000));
        return apiCall();
      });
      streamMock()
        .mockRejectedValueOnce(new Error('network error for request https://x'))
        .mockResolvedValueOnce(
          textStream('ok', {
            promptTokenCount: NEAR_AUTO,
            totalTokenCount: NEAR_AUTO + 10,
          }),
        );
      mockStreamsOnce(textStream('done'));
      await sendDrain('start', 'first');
      expectStreamCalls(2);
      // Both dispatches of the first send carry the same pre-change fixed
      // inputs, so neither usage report covers the new system instruction.
      //
      // 日本語
      // 最初の送信の二回のリクエストには、同じ変更前の固定入力が含まれます。
      // どちらの使用量にも、新しいシステム指示の分は含まれません。
      expect(requestAt(1).config?.systemInstruction).toBe(
        requestAt(0).config?.systemInstruction,
      );
      await sendDrain([result()], 'second');
      expect(resultChars(2)).toBe(20_000);
    });

    it('leaves results alone when the session is far from auto-compaction', async () => {
      await reportUsage(500_000);
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBe(20_000);
    });

    it('does not shrink once usage is past auto-compaction, which owns that case', async () => {
      // A budget computed from non-positive headroom used to floor at 1 char
      // and replace every result with a one-character stub.
      //
      // 日本語
      // 余裕が 0 以下の場合に計算した予算は、以前は下限の 1 文字になり、
      // 全ての結果を 1 文字の代替テキストに置き換えていました。
      await reportUsage(900_000);
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBe(20_000);
    });

    it('shares the budget across parallel results and keeps user steering', async () => {
      await reportUsage(NEAR_AUTO);
      await sendDrain(
        [
          result('first-result'),
          result('second-result', 'y'),
          { text: 'Preserve this user instruction.' },
        ],
        'second',
      );
      expect(resultChars(1)).toBeLessThan(12_000);
      expect(
        (requestAt(1).contents as Content[])
          .flatMap((entry) => entry.parts ?? [])
          .some((part) => part.text === 'Preserve this user instruction.'),
      ).toBe(true);
    });

    it('shrinks a batch whose total exceeds the headroom, not just one result', async () => {
      await reportUsage(840_000);
      await sendDrain(
        [0, 1, 2, 3].map((n) =>
          fnResponse('shell', { output: 'x'.repeat(24_000) }, `big-${n}`),
        ),
        'second',
      );
      expect(resultChars(1)).toBeLessThanOrEqual(30_000);
    });

    it('keeps parallel previews below the real compaction gate without a per-result floor', async () => {
      await reportUsage(849_500);
      vi.mocked(chat.tryCompress).mockRestore();
      const firePreCompactEvent = vi
        .fn()
        .mockRejectedValue(new Error('unexpected real PreCompact admission'));
      vi.mocked(mockConfig.getHookSystem).mockReturnValue({
        firePreCompactEvent,
        isManaged: () => true,
      } as unknown as ReturnType<Config['getHookSystem']>);
      const compress = vi.spyOn(ChatCompressionService.prototype, 'compress');
      await sendDrain(
        Array.from({ length: 8 }, (_, n) =>
          fnResponse(
            'shell',
            { output: `${spillEnvelope(n)}${'x'.repeat(18_000)}` },
            `spilled-${n}`,
          ),
        ),
        'second',
      );
      const pending = compress.mock.calls.at(-1)?.[1];
      expect(pending?.precomputedEffectiveTokens).toBeLessThan(850_000);
      expect(firePreCompactEvent).not.toHaveBeenCalled();
      expect(resultChars(1)).toBeLessThanOrEqual(1_333);
    });

    it.each([849_000, 848_000])(
      'keeps real spaced producer paths whole through the send boundary at %s tokens',
      async (usage) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'chat recovery '));
        try {
          await reportUsage(usage);
          const producers = await Promise.all(
            Array.from({ length: 8 }, (_, n) =>
              truncateAndSaveToFile(
                'x'.repeat(30_000),
                `shell-${n}`,
                dir,
                20_000,
                Infinity,
              ),
            ),
          );
          await sendDrain(
            producers.flatMap((producer, n) =>
              convertToFunctionResponse(
                'shell',
                `spilled-${n}`,
                producer.content,
                { persistedOutputFiles: [producer.outputFile!] },
              ),
            ),
            'second',
          );
          const outputs = resultOutputs(1);
          expect(outputs).toHaveLength(8);
          expect(resultChars(1)).toBeLessThan((850_000 - usage) * 4);
          for (const [n, output] of outputs.entries()) {
            const artifact = producers[n].outputFile!;
            expect(artifact).toBeDefined();
            expect(output).toContain(artifact);
            expect(output.split(artifact).join('')).not.toContain(dir);
            expect(output.length).toBeLessThan(producers[n].content.length);
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    it('charges media before sharing the remaining headroom between previews', async () => {
      const stat = { dev: 1, ino: 100 } as Stats;
      vi.mocked(fsPromises.stat).mockResolvedValue(stat);
      const markReadEvictedFromHistory = vi.fn().mockReturnValue(true);
      vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
        markReadEvictedFromHistory,
      } as unknown as ReturnType<Config['getFileReadCache']>);
      mockStreamsOnce(
        streamOf(
          modelChunk(
            [fnCall('read_file', { file_path: 'media.png' }, 'media-result')],
            undefined,
            { promptTokenCount: NEAR_AUTO, totalTokenCount: NEAR_AUTO + 10 },
          ),
        ),
        textStream('done'),
      );
      await sendDrain('read', 'first');
      await sendDrain(
        [
          {
            functionResponse: {
              id: 'media-result',
              name: 'read_file',
              response: { output: 'x'.repeat(20_000) },
              parts: [
                { inlineData: { mimeType: 'image/png', data: 'BASE64' } },
              ],
            },
          },
          result(),
        ],
        'second',
      );
      expect(markReadEvictedFromHistory).toHaveBeenCalledWith(stat);
      expect(resultChars(1)).toBeLessThan(8_000);
      expect(resultOutputs(1).every((output) => output.length < 4_000)).toBe(
        true,
      );
      expect(
        vi.mocked(chat.tryCompress).mock.calls.at(-1)?.[3]
          ?.precomputedEffectiveTokens,
      ).toBeLessThan(850_000);
    });

    // Regression (review R12-2): a forked chat cuts its own history, so the
    // per-path cache disarm must not be wrapped in the fork guard — otherwise
    // the shared cache keeps a stale resident claim for text only the cut
    // version survives in the fork. Cache-global and registry-level clears
    // stay non-fork only.
    //
    // 日本語
    // レビュー R12-2 の回帰を検証します。分岐したチャットも自分の履歴内の内容を短縮するため、
    // 分岐していない場合だけに、パス単位のキャッシュ無効化を限定してはいけません。
    // 限定すると、分岐先に短縮版しか残っていないのに、共有キャッシュは
    // 元のテキストが履歴にあるという古い記録を保持します。キャッシュ全体とレジストリ全体の消去は、
    // 引き続き分岐していない場合だけに行います。
    it('a forked chat disarms its own cut read entries without touching shared or registry state', async () => {
      const stat = { dev: 1, ino: 100 } as Stats;
      vi.mocked(fsPromises.stat).mockResolvedValue(stat);
      const markReadEvictedFromHistory = vi.fn().mockReturnValue(true);
      const markAllReadsEvictedFromHistory = vi.fn();
      const clear = vi.fn();
      const clearLoadedSkills = vi.fn();
      vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
        markReadEvictedFromHistory,
        markAllReadsEvictedFromHistory,
        clear,
      } as unknown as ReturnType<Config['getFileReadCache']>);
      vi.mocked(mockConfig.getToolRegistry).mockReturnValue({
        getTool: vi.fn(() => ({ clearLoadedSkills })),
      } as unknown as ReturnType<Config['getToolRegistry']>);
      mockStreamsOnce(
        streamOf(
          modelChunk(
            [fnCall('read_file', { file_path: 'big.ts' }, 'read-1')],
            undefined,
            { promptTokenCount: NEAR_AUTO, totalTokenCount: NEAR_AUTO + 10 },
          ),
        ),
        textStream('done'),
      );
      await sendDrain('read', 'first');
      chat.isForkedChat = true;
      await sendDrain(
        [
          {
            functionResponse: {
              id: 'read-1',
              name: 'read_file',
              response: { output: 'x'.repeat(20_000) },
            },
          },
          result(),
        ],
        'second',
      );
      // The pressure cut happened on the fork's own history:
      //
      // 日本語
      // 容量が逼迫したため、分岐先自身の履歴で内容を短縮しました。
      expect(resultChars(1)).toBeLessThan(20_000);
      // …and the shared cache was told exactly once, per path — never
      // blanket-cleared, never silently left stale:
      //
      // 日本語
      // 共有キャッシュには対象パスごとに一度だけ通知しました。
      // キャッシュ全体を消去したり、古い記録を黙って残したりしていません。
      expect(markReadEvictedFromHistory).toHaveBeenCalledWith(stat);
      expect(markAllReadsEvictedFromHistory).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      expect(clearLoadedSkills).not.toHaveBeenCalled();
    });

    it('keeps a small-window send below auto instead of restoring the static output', async () => {
      mockGeneratorConfig({ contextWindowSize: 32_768 });
      await reportUsage(27_000);
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBeLessThan(4_000);
      expect(
        vi.mocked(chat.tryCompress).mock.calls.at(-1)?.[3]
          ?.precomputedEffectiveTokens,
      ).toBeLessThan(27_852.8);
    });

    it('leaves tool output for compaction when positive headroom is less than one character', async () => {
      mockGeneratorConfig({ contextWindowSize: 1_000_013 });
      await reportUsage(849_977);
      await sendDrain([result()], 'second');
      expect(resultOutputs(1)).toEqual(['x'.repeat(20_000)]);
      expect(
        vi.mocked(chat.tryCompress).mock.calls.at(-1)?.[3]
          ?.precomputedEffectiveTokens,
      ).toBeGreaterThanOrEqual(850_011.05);
    });

    it.each([Number.POSITIVE_INFINITY, 0])(
      'keeps a disabled aggregate budget unchanged when adaptive headroom rounds to zero (%s)',
      async (batchBudget) => {
        mockGeneratorConfig({ contextWindowSize: 1_000_013 });
        mockConfig.getToolOutputBatchBudget = () => batchBudget;
        await reportUsage(849_977);
        await sendDrain([result()], 'second');
        expect(resultChars(1)).toBe(20_000);
      },
    );

    it('preserves file read rights when the send guard cuts shell output', async () => {
      const clear = vi.fn();
      vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
        clear,
      } as unknown as ReturnType<Config['getFileReadCache']>);
      await reportUsage(NEAR_AUTO);
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBeLessThan(20_000);
      expect(clear).not.toHaveBeenCalled();
    });

    it('disarms a resolved bridged cut read without clearing prior-read rights', async () => {
      const stat = { dev: 1, ino: 100 } as Stats;
      vi.mocked(fsPromises.stat).mockResolvedValue(stat);
      const markReadEvictedFromHistory = vi.fn().mockReturnValue(true);
      const markAllReadsEvictedFromHistory = vi.fn();
      const clear = vi.fn();
      vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
        clear,
        markReadEvictedFromHistory,
        markAllReadsEvictedFromHistory,
      } as unknown as ReturnType<Config['getFileReadCache']>);
      mockStreamsOnce(
        streamOf(
          modelChunk(
            [
              fnCall(
                'tool_call',
                { name: 'read_file', arguments: { file_path: 'cut.txt' } },
                'read-cut',
              ),
            ],
            undefined,
            { promptTokenCount: NEAR_AUTO, totalTokenCount: NEAR_AUTO + 10 },
          ),
        ),
        textStream('done'),
      );
      await sendDrain('read', 'first');
      await sendDrain(
        [fnResponse('tool_call', { output: 'x'.repeat(20_000) }, 'read-cut')],
        'second',
      );
      expect(resultChars(1)).toBeLessThan(12_000);
      expect(markReadEvictedFromHistory).toHaveBeenCalledWith(stat);
      expect(markAllReadsEvictedFromHistory).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
    });

    it('disarms the tools’ normalised file path, not the raw @-completion argument', async () => {
      // The recorders key the cache by `unescapePath(file_path.trim())`, so the
      // escaped form history keeps cannot name the entry this cut armed.
      //
      // 日本語
      // 記録処理は unescapePath(file_path.trim()) をキャッシュのキーに使います。
      // 履歴に残るエスケープ済みの形式では、短縮時に対象とした項目を指定できません。
      const stat = { dev: 1, ino: 100 } as Stats;
      vi.mocked(fsPromises.stat).mockResolvedValue(stat);
      const markReadEvictedFromHistory = vi.fn().mockReturnValue(true);
      const markAllReadsEvictedFromHistory = vi.fn();
      const clear = vi.fn();
      vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
        clear,
        markReadEvictedFromHistory,
        markAllReadsEvictedFromHistory,
      } as unknown as ReturnType<Config['getFileReadCache']>);
      mockStreamsOnce(
        streamOf(
          modelChunk(
            [
              fnCall(
                'tool_call',
                {
                  name: 'read_file',
                  arguments: { file_path: '/repo/My\\ Project/cut.txt' },
                },
                'escaped-cut',
              ),
            ],
            undefined,
            { promptTokenCount: NEAR_AUTO, totalTokenCount: NEAR_AUTO + 10 },
          ),
        ),
        textStream('done'),
      );
      await sendDrain('read', 'first');
      await sendDrain(
        [
          fnResponse(
            'tool_call',
            { output: 'x'.repeat(20_000) },
            'escaped-cut',
          ),
        ],
        'second',
      );

      expect(vi.mocked(fsPromises.stat)).toHaveBeenCalledWith(
        '/repo/My Project/cut.txt',
      );
      expect(markReadEvictedFromHistory).toHaveBeenCalledWith(stat);
      expect(markAllReadsEvictedFromHistory).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
    });

    it('clears the read cache when worker invalidation of a cut read fails', async () => {
      const stat = { dev: 1, ino: 100 } as Stats;
      vi.mocked(fsPromises.stat).mockResolvedValue(stat);
      const markReadEvictedFromHistory = vi.fn().mockReturnValue(true);
      const clear = vi.fn();
      vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
        clear,
        markReadEvictedFromHistory,
        markAllReadsEvictedFromHistory: vi.fn(),
      } as unknown as ReturnType<Config['getFileReadCache']>);
      mockConfig.getExecutionEnvironment = () =>
        ({
          invalidateReadCache: vi
            .fn()
            .mockRejectedValue(new Error('executor closed')),
        }) as unknown as ReturnType<Config['getExecutionEnvironment']>;
      mockStreamsOnce(
        streamOf(
          modelChunk(
            [
              fnCall(
                'tool_call',
                { name: 'read_file', arguments: { file_path: 'cut.txt' } },
                'rpc-cut',
              ),
            ],
            undefined,
            { promptTokenCount: NEAR_AUTO, totalTokenCount: NEAR_AUTO + 10 },
          ),
        ),
        textStream('done'),
      );
      await sendDrain('read', 'first');
      await sendDrain(
        [fnResponse('tool_call', { output: 'x'.repeat(20_000) }, 'rpc-cut')],
        'second',
      );
      expect(resultChars(1)).toBeLessThan(12_000);
      expect(clear).toHaveBeenCalledOnce();
    });

    it('disarms a cut edit result, not just a cut read', async () => {
      const stat = { dev: 1, ino: 100 } as Stats;
      vi.mocked(fsPromises.stat).mockResolvedValue(stat);
      const markReadEvictedFromHistory = vi.fn().mockReturnValue(true);
      const markAllReadsEvictedFromHistory = vi.fn();
      const clear = vi.fn();
      vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
        clear,
        markReadEvictedFromHistory,
        markAllReadsEvictedFromHistory,
      } as unknown as ReturnType<Config['getFileReadCache']>);
      mockStreamsOnce(
        streamOf(
          modelChunk(
            [fnCall('edit', { file_path: 'cut.txt' }, 'edit-cut')],
            undefined,
            { promptTokenCount: NEAR_AUTO, totalTokenCount: NEAR_AUTO + 10 },
          ),
        ),
        textStream('done'),
      );
      await sendDrain('edit', 'first');
      await sendDrain(
        [fnResponse('edit', { output: 'x'.repeat(20_000) }, 'edit-cut')],
        'second',
      );
      expect(resultChars(1)).toBeLessThan(12_000);
      expect(markReadEvictedFromHistory).toHaveBeenCalledWith(stat);
      expect(markAllReadsEvictedFromHistory).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
    });

    // A hook's `updatedInput` rewrites the executed args while history keeps
    // the model-authored path, and a worker-executed read's residency lives in
    // the worker's own FileReadCache, unreachable from this process. Preserve
    // the batch for normal compaction instead of cutting it.
    //
    // 日本語
    // フックの updatedInput は実際に実行する引数を書き換えますが、履歴にはモデルが指定したパスが残ります。
    // ワーカーで読み込んだファイルの記録はワーカー自身の FileReadCache にあり、
    // このプロセスから参照できません。
    // 一括処理の結果をここで短縮せず、通常の圧縮に任せます。
    it.each([
      [HookEventName.PreToolUse, 'Bash', false],
      [HookEventName.PermissionRequest, 'Bash', false],
      [HookEventName.PreToolUse, 'read_file', true],
      [HookEventName.PermissionRequest, '*', true],
    ] as const)(
      'only preserves a read for a matching %s hook (%s)',
      async (event, matcher, retargetPossible) => {
        const hookSystem = new HookSystem({
          ...mockConfig,
          getAllowedHttpHookUrls: () => [],
          getAllowPrivateNetworkHooks: () => false,
        } as unknown as Config);
        hookSystem.addSessionHook(mockConfig.getSessionId(), event, matcher, {
          type: HookType.Command,
          command: 'true',
        });
        vi.mocked(mockConfig.getHookSystem).mockReturnValue(hookSystem);
        mockConfig.hasHooksForEvent = (name: string) => name === event;
        vi.mocked(fsPromises.stat).mockResolvedValue(
          undefined as unknown as Stats,
        );
        const invalidateReadCache = vi.fn();
        mockConfig.getExecutionEnvironment = () =>
          ({ invalidateReadCache }) as unknown as ReturnType<
            Config['getExecutionEnvironment']
          >;
        const markAllReadsEvictedFromHistory = vi.fn();
        const clear = vi.fn();
        vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
          clear,
          markReadEvictedFromHistory: vi.fn(),
          markAllReadsEvictedFromHistory,
        } as unknown as ReturnType<Config['getFileReadCache']>);
        mockStreamsOnce(
          streamOf(
            modelChunk(
              [fnCall('read_file', { file_path: 'a.txt' }, 'matched-read')],
              undefined,
              { promptTokenCount: NEAR_AUTO, totalTokenCount: NEAR_AUTO + 10 },
            ),
          ),
          textStream('done'),
        );
        await sendDrain('read', 'first');
        await sendDrain(
          [
            fnResponse(
              'read_file',
              { output: 'x'.repeat(20_000) },
              'matched-read',
            ),
          ],
          'second',
        );
        if (retargetPossible) {
          expect(resultChars(1)).toBe(20_000);
          expect(invalidateReadCache).not.toHaveBeenCalled();
          expect(markAllReadsEvictedFromHistory).not.toHaveBeenCalled();
          expect(clear).not.toHaveBeenCalled();
        } else {
          expect(resultChars(1)).toBeLessThan(12_000);
          expect(invalidateReadCache).toHaveBeenCalled();
          expect(markAllReadsEvictedFromHistory).toHaveBeenCalled();
        }
      },
    );

    // A hook can only retarget a *read* off the paths derivable here; a shell
    // batch carries no such path, so a hook must not preserve it.
    //
    // 日本語
    // フックがここで求められるパスの外に処理先を変更できるのは、読み取りだけです。
    // シェルの一括処理には該当するパスがないので、フックを理由に短縮対象から外してはいけません。
    it('still shrinks a shell-only cut batch when a PreToolUse hook is configured', async () => {
      mockConfig.hasHooksForEvent = (name: string) => name === 'PreToolUse';
      await reportUsage(NEAR_AUTO);
      await sendDrain([result('shell-only')], 'second');
      expect(resultChars(1)).toBeLessThan(12_000);
    });

    it.each([
      ['pressure', 200_000],
      ['aggregate', 1_000],
    ])(
      'preserves a batch whose historical read arguments lack a path under %s budget',
      async (_kind, budget) => {
        mockConfig.getToolOutputBatchBudget = () => budget;
        const markAllReadsEvictedFromHistory = vi.fn();
        vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
          markAllReadsEvictedFromHistory,
        } as unknown as ReturnType<Config['getFileReadCache']>);
        mockStreamsOnce(
          streamOf(
            modelChunk([fnCall('read_file', {}, 'repaired-read')], undefined, {
              promptTokenCount: NEAR_AUTO,
              totalTokenCount: NEAR_AUTO + 10,
            }),
          ),
          textStream('done'),
        );
        await sendDrain('read', 'first');
        await sendDrain(
          [
            fnResponse(
              'read_file',
              { output: 'x'.repeat(20_000) },
              'repaired-read',
            ),
            result('parallel-shell', 'y'),
          ],
          'second',
        );
        expect(resultOutputs(1)).toEqual([
          'x'.repeat(20_000),
          'y'.repeat(20_000),
        ]);
        expect(markAllReadsEvictedFromHistory).not.toHaveBeenCalled();
        expect(
          vi.mocked(chat.tryCompress).mock.calls.at(-1)?.[3]
            ?.precomputedEffectiveTokens,
        ).toBeGreaterThanOrEqual(850_000);
      },
    );

    it('charges the protected plan lifecycle prefix before shrinking appended hook text', async () => {
      const reminder = getPlanModeSystemReminder(false);
      await reportUsage(NEAR_AUTO);
      await sendDrain(
        [
          fnResponse(
            'enter_plan_mode',
            { output: `${reminder}\n\n${'h'.repeat(20_000)}` },
            'plan',
          ),
        ],
        'second',
      );
      expect(resultOutputs(1)[0]).toMatch(reminder);
      expect(resultChars(1)).toBeLessThanOrEqual(10_640);
      expect(
        vi.mocked(chat.tryCompress).mock.calls.at(-1)?.[3]
          ?.precomputedEffectiveTokens,
      ).toBeLessThan(850_000);
    });

    it('leaves the file read cache alone when the guard cuts nothing', async () => {
      const clear = vi.fn();
      vi.mocked(mockConfig.getFileReadCache).mockReturnValue({
        clear,
      } as unknown as ReturnType<Config['getFileReadCache']>);
      await reportUsage(500_000);
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBe(20_000);
      expect(clear).not.toHaveBeenCalled();
    });

    it('charges exempt tool output to the headroom instead of shrinking around it', async () => {
      await reportUsage(NEAR_AUTO);
      await sendDrain(
        [
          fnResponse('search_memory', { output: 'm'.repeat(48_000) }, 'mem'),
          result(),
        ],
        'second',
      );
      // The exempt text alone exceeds the headroom by far more than the
      // conservative factor, so nothing is shrunk and the memory result travels
      // whole on top of the budget.
      //
      // 日本語
      // 適用除外のテキストだけで、安全係数を考慮しても余裕を大幅に超えています。
      // この場合は何も短縮せず、メモリの結果全体を
      // 予算の対象外として送信します。
      expect(resultChars(1)).toBe(68_000);
    });

    it('budgets an exempt tool error like a plain result instead of cutting it twice', async () => {
      await reportUsage(NEAR_AUTO);
      await sendDrain(
        [
          fnResponse('search_memory', { error: 'e'.repeat(8_000) }, 'mem'),
          result(),
        ],
        'second',
      );
      // Only `output` is exempt-protected, so the error text is charged to the
      // same shared batch budget as a plain 8k result: it is neither held
      // out of the headroom estimate (which would make the budget 4,000 and
      // stub both parts to 2,000) nor left whole.
      //
      // 日本語
      // 適用除外になるのは output だけです。エラーテキストは
      // 通常の 8K の結果と同じ一括処理の共通予算に計上します。
      // 余裕の推定から外すと、予算が 4,000 になり、
      // 二つの要素が 2,000 ずつに短縮されます。エラーテキスト全体を残す扱いにもなりません。
      expect(resultChars(1)).toBe(slotChars(1, 'error'));
      expect(resultChars(1) + slotChars(1, 'error')).toBeLessThanOrEqual(
        10_640,
      );
      expect(
        vi.mocked(chat.tryCompress).mock.calls.at(-1)?.[3]
          ?.precomputedEffectiveTokens,
      ).toBeLessThan(850_000);
    });

    it('keeps the tighter of the aggregate budget and the headroom', async () => {
      mockConfig.getToolOutputBatchBudget = () => 5_000;
      await reportUsage(NEAR_AUTO);
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBeLessThanOrEqual(5_000);
    });

    it('leaves results whole when the aggregate budget is disabled', async () => {
      mockConfig.getToolOutputBatchBudget = () => Number.POSITIVE_INFINITY;
      await reportUsage(NEAR_AUTO);
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBe(20_000);
    });

    it('applies the default window when the route reports none', async () => {
      mockGeneratorConfig();
      await reportUsage(163_000);
      await sendDrain([result()], 'second');
      expect(resultChars(1)).toBeLessThan(20_000);
    });

    it.each(['explicit', 'estimated', 'restored', 'foreign', 'other-chat'])(
      'keeps static output for %s ownership',
      async (mode) => {
        await reportUsage(NEAR_AUTO);
        let target = chat;
        if (mode === 'explicit')
          mockConfig.isTruncateToolOutputThresholdExplicit = () => true;
        if (mode === 'estimated') chat.setLastPromptTokenCount(NEAR_AUTO, true);
        if (mode === 'restored') chat.setHistory(chat.getHistory());
        if (mode === 'foreign')
          vi.mocked(mockConfig.getModelRouteIdentity).mockReturnValue(
            'other-route',
          );
        if (mode === 'other-chat') {
          target = newChat();
          vi.spyOn(target, 'tryCompress').mockResolvedValue({
            compressionStatus: CompressionStatus.NOOP,
            originalTokenCount: 0,
            newTokenCount: 0,
          });
        }
        await sendDrain([result()], 'second', target);
        expect(resultChars(1)).toBe(20_000);
      },
    );

    it('does not reuse a report once a later request was dispatched', async () => {
      await reportUsage(NEAR_AUTO);
      // Cancel the follow-up before it accepts a turn, so the anchor can only be
      // cleared by the dispatch itself: a completing response would clear it too
      // and hide a missing dispatch-time clear.
      //
      // 日本語
      // ターンを受理する前に次の送信をキャンセルし、基準値を消去できるのを送信処理だけに限定します。
      // 応答を完了させると受信側も値を消すため、
      // 送信時に消去を忘れる不具合が見えなくなります。
      const followUp = await send('follow-up', 'second');
      await followUp.next();
      await followUp.return(undefined);
      mockStreamsOnce(textStream('done'));
      await sendDrain([result()], 'third');
      expect(resultChars(2)).toBe(20_000);
    });
  });
  describe('tool result injection accounting', () => {
    beforeEach(() => {
      mockConfig.getToolOutputBatchBudget = () => 200000;
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
        authType: AuthType.USE_OPENAI,
        model: 'test-model',
        contextWindowSize: 1000000,
      });
      vi.spyOn(chat, 'tryCompress').mockResolvedValue({
        compressionStatus: CompressionStatus.NOOP,
        originalTokenCount: 0,
        newTokenCount: 0,
      });
    });
    const result = () =>
      attachToolOutputProvenance(
        [
          fnResponse(
            'shell',
            { output: 'x'.repeat(20000) },
            'anonymous-result',
          ),
        ],
        {
          callId: 'anonymous-result',
          toolName: 'shell',
          toolType: 'native',
          promptId: 'p',
          rawSize: { chars: 20000, estimatedTokens: 5000 },
          truncated: false,
        },
      );
    const injected = (index: number) => requestAt(index).contents as Content[];
    const resultChars = (index: number) =>
      measureToolOutput(
        injected(index)
          .flatMap((entry) => entry.parts ?? [])
          .filter((part) => part.functionResponse),
      ).chars;

    it('records the submitted result once per tool call', async () => {
      mockStreamsOnce(textStream('done'), textStream('again'));
      await sendDrain(result(), 'first');
      expect(
        vi
          .mocked(logToolResultSize)
          .mock.calls.filter(([, event]) => event.layer === 'injection'),
      ).toHaveLength(1);
      const event = vi
        .mocked(logToolResultSize)
        .mock.calls.find(([, entry]) => entry.layer === 'injection')![1];
      expect(event.raw_content_length).toBe(20000);
      expect(event.injected_content_length).toBe(resultChars(0));
      await sendDrain('next', 'second');
      expect(
        vi
          .mocked(logToolResultSize)
          .mock.calls.filter(([, entry]) => entry.layer === 'injection'),
      ).toHaveLength(1);
    });

    it.each(['constructor', 'setHistory'] as const)(
      'does not recount %s history while counting new fork results',
      async (load) => {
        const inherited = result();
        const history = [
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  name: 'shell',
                  args: {},
                  id: 'anonymous-result',
                },
              },
            ],
          },
          { role: 'user', parts: inherited },
          modelText('parent complete'),
        ];
        if (load === 'constructor') chat = new LlmChat(mockConfig, {}, history);
        else chat.setHistory(history);
        vi.spyOn(chat, 'tryCompress').mockResolvedValue({
          compressionStatus: CompressionStatus.NOOP,
          originalTokenCount: 0,
          newTokenCount: 0,
        });
        const fresh = attachToolOutputProvenance(
          [fnResponse('shell', { output: 'fresh' }, 'fork-result')],
          {
            callId: 'fork-result',
            toolName: 'shell',
            toolType: 'native',
            promptId: 'fork',
            truncated: false,
          },
        );
        mockStreamsOnce(textStream('done'), textStream('again'));
        await sendDrain(fresh, 'fork');
        await sendDrain('next', 'replay');
        const events = vi
          .mocked(logToolResultSize)
          .mock.calls.filter(([, event]) => event.layer === 'injection')
          .map(([, event]) => event);
        expect(events).toHaveLength(1);
        expect(events[0].call_id).toBe('fork-result');
        expect(events[0].prompt_id).toBe('fork');
      },
    );

    // A result parked through addHistory has not been submitted to the
    // generator yet, so its one owed injection event must survive until the
    // turn that actually carries it.
    //
    // 日本語
    // addHistory で保留した結果は、まだ生成器へ送っていません。
    // 配信が必要な挿入イベントを一つ残し、
    // 実際にこの結果を送るターンで配信する必要があります。
    it('counts a parked result once on the turn that submits it', async () => {
      chat.addHistory({ role: 'user', parts: result() });
      mockStreamsOnce(textStream('done'), textStream('again'));
      await sendDrain('next', 'parked');
      await sendDrain('next', 'again');
      const events = vi
        .mocked(logToolResultSize)
        .mock.calls.filter(([, event]) => event.layer === 'injection')
        .map(([, event]) => event);
      expect(events).toHaveLength(1);
      expect(events[0].call_id).toBe('anonymous-result');
      expect(events[0].prompt_id).toBe('p');
    });

    it('records each parallel result and preserves user steering', async () => {
      const second = attachToolOutputProvenance(
        [fnResponse('read_file', { output: 'y'.repeat(20000) }, 'second')],
        {
          callId: 'second',
          toolName: 'read_file',
          toolType: 'native',
          promptId: 'p',
          rawSize: { chars: 20000, estimatedTokens: 5000 },
          truncated: false,
        },
      );
      mockStreamsOnce(textStream('done'));
      await sendDrain(
        [...result(), ...second, { text: 'Preserve this user instruction.' }],
        'first',
      );
      expect(
        injected(0)
          .flatMap((entry) => entry.parts ?? [])
          .some((part) => part.text === 'Preserve this user instruction.'),
      ).toBe(true);
      expect(
        vi
          .mocked(logToolResultSize)
          .mock.calls.filter(([, event]) => event.layer === 'injection'),
      ).toHaveLength(2);
    });

    it('counts a retried generator request once', async () => {
      mockRetryWithBackoff.mockImplementation(async (apiCall) => {
        try {
          return await apiCall();
        } catch {
          return apiCall();
        }
      });
      streamMock()
        .mockRejectedValueOnce(new Error('temporary transport failure'))
        .mockResolvedValueOnce(textStream('done'));
      await sendDrain(result(), 'retry');
      expect(streamMock()).toHaveBeenCalledTimes(2);
      expect(
        vi
          .mocked(logToolResultSize)
          .mock.calls.filter(([, event]) => event.layer === 'injection'),
      ).toHaveLength(1);
    });

    it('does not count a request cancelled before generator dispatch', async () => {
      const controller = new AbortController();
      controller.abort();
      const stream = await chat.sendMessageStream(
        'test-model',
        { message: result(), config: { abortSignal: controller.signal } },
        'cancelled',
      );
      await expect(drain(stream)).rejects.toThrow();
      expect(streamMock()).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(logToolResultSize)
          .mock.calls.filter(([, event]) => event.layer === 'injection'),
      ).toHaveLength(0);
    });
  });

  describe('route-scoped token counts (#9454)', () => {
    const switchRoute = (routeKey: string) => {
      vi.mocked(mockConfig.getModelRouteIdentity).mockReturnValue(routeKey);
    };

    /** Route each model to `<model>@route`, and keyless reads to `active`. （各モデルを <model>@route に割り当て、キーを指定しない読み取りでは active を使用します。） */
    const routePerModel = (active = 'active@route') =>
      vi
        .mocked(mockConfig.getModelRouteIdentity)
        .mockImplementation((model) => (model ? `${model}@route` : active));

    async function recordTokenUsage(
      targetChat: LlmChat,
      usageMetadata: NonNullable<GenerateContentResponse['usageMetadata']>,
      model = 'test-model',
    ): Promise<void> {
      streamMock().mockResolvedValueOnce(textStream('ok', usageMetadata));
      await drain(
        await targetChat.sendMessageStream(
          model,
          { message: 'record usage' },
          `prompt-usage-${usageMetadata.promptTokenCount}`,
        ),
      );
    }

    const usage = (tokens: number, cachedContentTokenCount?: number) => ({
      promptTokenCount: tokens,
      totalTokenCount: tokens,
      ...(cachedContentTokenCount === undefined
        ? {}
        : { cachedContentTokenCount }),
    });

    const rescueChatWith = (history: Content[], recordsCompression = false) =>
      newChat({
        history,
        recorder: {
          recordAssistantTurn: vi.fn(),
          // Hard-rescue records a success after the post-compression guard.
          //
          // 日本語
          // 上限到達時の救済は、圧縮後の判定を通過してから成功を記録します。
          ...(recordsCompression ? { recordChatCompression: vi.fn() } : {}),
        },
      });

    // An oversized chat whose ACTIVE route recorded `activeCount`, per-model
    // routes, and a compression resolving `result` after the real service's
    // keyless reads adopt the ACTIVE route (consuming its retained entry).
    //
    // 日本語
    // 現在有効なルートで activeCount を記録した上限超過のチャットと、モデルごとのルートを用意します。
    // 実際のサービスはキーなしで読み取る際に現在有効なルートを採用し、
    // 一時保持した項目を消費してから、圧縮の結果 result を返します。
    function activeRouteRescue(
      activeCount: number,
      result: ReturnType<typeof compressResult>,
      recordsCompression = false,
    ) {
      switchRoute('active@route');
      const target = rescueChatWith(
        [userText('x'.repeat(720_000))],
        recordsCompression,
      );
      target.setLastPromptTokenCount(activeCount, false);
      routePerModel();
      vi.spyOn(
        ChatCompressionService.prototype,
        'compress',
      ).mockImplementationOnce(async (chatToCompress) => {
        chatToCompress.getLastPromptTokenCount();
        chatToCompress.isLastPromptTokenCountEstimated();
        return result;
      });
      return target;
    }

    const compressedTo = (history: Content[], newTokenCount: number) =>
      compressed(180_000, newTokenCount, history);

    const sendOverride = (target: LlmChat, promptId: string) =>
      target.sendMessageStream(
        'override-model',
        { message: 'continue' },
        promptId,
      );

    /** An override send answered by `stream` after an in-send compression. （送信中に圧縮した後、stream が応答するモデル指定付きの送信です。） */
    async function sendAfterInSendCompression(
      stream: AsyncGenerator<GenerateContentResponse>,
      promptId: string,
    ) {
      const stampChat = activeRouteRescue(
        150_000,
        compressedTo([userText('summary')], 60_000),
        true,
      );
      streamMock().mockResolvedValueOnce(stream);
      await drain(await sendOverride(stampChat, promptId));
      return stampChat;
    }

    /** The override send rejects with `error` before any request. （モデル指定付きの送信はリクエストを送る前に error で失敗します。） */
    async function expectRescueRejects(
      target: LlmChat,
      promptId: string,
      error = /compression status: COMPRESSED/i,
    ) {
      await expect(sendOverride(target, promptId)).rejects.toThrow(error);
      expect(mockContentGenerator.generateContentStream).not.toHaveBeenCalled();
    }

    const earlierTurnChat = () =>
      rescueChatWith([userText('earlier turn'), modelText('ack')]);

    /** Per-model routes, then a rescue whose compression stays too large. （モデルごとのルートを設定し、圧縮後もサイズが大きすぎる救済処理を実行します。） */
    async function expectStillLargeRescue(target: LlmChat, promptId: string) {
      routePerModel();
      mockCompressOnce(
        compressedTo(
          [userText('still large summary'), modelText('ack')],
          177_000,
        ),
      );
      await expectRescueRejects(target, promptId);
    }

    const promptMirror = () => uiTelemetryService.setLastPromptTokenCount;
    const cachedMirror = () =>
      uiTelemetryService.setLastCachedContentTokenCount;

    it('clears all retained routes when suppressed catalogs become visible', () => {
      let catalog = '';
      mockConfig.getAutoMemoryContext = () => catalog;
      chat.setHistory([
        content('user', getAutoMemorySnapshot([], 'catalog')!),
        modelText('answer'),
      ]);
      chat.seedResumeTokenCounts(321, 45);
      expect(chat.getLastPromptTokenCount()).toBe(321);
      switchRoute('other-active@route');
      expect(chat.getLastPromptTokenCount()).toBe(0);
      chat.seedResumeTokenCounts(654, 67);
      expect(chat.getLastPromptTokenCount()).toBe(654);
      // The earlier route switch already zeroed both mirrors; clear them so
      // only the flip's own writes can satisfy these assertions.
      //
      // 日本語
      // 以前のルート切り替えで、反映先の値は両方ともすでに 0 になっています。
      // 今回の切り替えによる書き込みだけを検証できるよう、それまでの書き込みの記録を消します。
      vi.mocked(promptMirror()).mockClear();
      vi.mocked(cachedMirror()).mockClear();
      catalog = 'catalog';
      expect(chat.peekLastPromptTokenCount()).toBe(0);
      expect(promptMirror()).not.toHaveBeenCalled();
      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(chat.getLastOutputTokenCount()).toBe(0);
      expect(chat.getLastCachedContentTokenCount()).toBe(0);
      expect(promptMirror()).toHaveBeenCalledWith(0);
      expect(cachedMirror()).toHaveBeenCalledWith(0);
      switchRoute('gemini-pro@test0001');
      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(chat.getLastOutputTokenCount()).toBe(0);
    });

    it('invalidates API-reported counts when the model route changes', () => {
      chat.setLastPromptTokenCount(691_000, false);
      expect(chat.getLastPromptTokenCount()).toBe(691_000);

      // /model switch: the same chat instance survives with its history.
      //
      // 日本語
      // /model で切り替えても、同じチャットのインスタンスと履歴が残ります。
      switchRoute('anthropic-model@beef1234');

      // Safety decisions fall back to the history walk (count 0) and the
      // mirror is zeroed too, else the limit gate and banners keep using it.
      //
      // 日本語
      // 上限などの判定ではカウントが 0 になるので履歴を走査し、反映先の値も 0 にします。
      // 反映先を消さないと、上限の判定と通知が古い値を使い続けます。
      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(chat.getLastOutputTokenCount()).toBe(0);
      expect(chat.isLastPromptTokenCountEstimated()).toBe(false);
      expect(promptMirror()).toHaveBeenCalledWith(0);
    });

    it('keeps counts authoritative while the route is unchanged', () => {
      chat.setLastPromptTokenCount(50_000, false);
      expect(chat.getLastPromptTokenCount()).toBe(50_000);
      expect(chat.getLastOutputTokenCount()).toBe(0);
      expect(chat.isLastPromptTokenCountEstimated()).toBe(false);
      expect(chat.getLastPromptTokenCount()).toBe(50_000);
    });

    it('keeps a foreign count intact across a keyless display read (#9506)', () => {
      // A count stamped under another route (e.g. the vision bridge's) must
      // survive /context's keyless ACTIVE-route read, which used to zero the
      // only slot before the session-token-limit gate's keyed read.
      //
      // 日本語
      // 画像処理用のブリッジなど、別のルートにひも付けて記録したトークン数は、
      // /context がキーを付けずに現在有効なルートを読んでも保持します。従来は、
      // セッションのトークン上限の判定がキー付きで読む前に、唯一のスロットを 0 にしていました。
      chat.setLastPromptTokenCount(500_000, false);
      switchRoute('other-active@route');

      // Not leaked to the active route...
      //
      // 日本語
      // 現在有効なルートの値としては読み取られません。
      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(promptMirror()).toHaveBeenCalledWith(0);
      // ...and not destroyed: the gate's keyed read restores it exactly.
      //
      // 日本語
      // 元の値は消えず、上限の判定がキー付きで読むと正確に復元されます。
      expect(chat.getLastPromptTokenCount('gemini-pro@test0001')).toBe(500_000);
      expect(chat.getLastPromptTokenCount()).toBe(0);
    });

    it('restores retained counts when the route switches back (#9506)', () => {
      chat.seedResumeTokenCounts(321, 45, true);
      switchRoute('anthropic-model@beef1234');
      expect(chat.peekLastPromptTokenCount()).toBe(0);
      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(chat.getLastOutputTokenCount()).toBe(0);

      // Back on the original route: the exact retained prompt, output and
      // provenance, not the zero a foreign touch used to leave behind.
      //
      // 日本語
      // 元のルートに戻ると、保持したプロンプトと出力のカウント、由来がそのまま戻ります。
      // 従来は別ルートからの読み取りによって 0 になっていました。
      switchRoute('gemini-pro@test0001');
      vi.mocked(promptMirror()).mockClear();
      expect(chat.peekLastPromptTokenCount()).toBe(321);
      expect(promptMirror()).not.toHaveBeenCalled();
      expect(chat.getLastPromptTokenCount()).toBe(321);
      expect(chat.getLastOutputTokenCount()).toBe(45);
      expect(chat.isLastPromptTokenCountEstimated()).toBe(true);
    });

    it('invalidates seeded resume counts after a later route change', () => {
      chat.seedResumeTokenCounts(321, 45, false);
      expect(chat.getLastPromptTokenCount()).toBe(321);
      expect(chat.getLastOutputTokenCount()).toBe(45);

      switchRoute('other-model@1234abcd');

      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(chat.getLastOutputTokenCount()).toBe(0);
    });

    it('accepts counts recorded on the new route after a switch', () => {
      chat.setLastPromptTokenCount(691_000, false);
      switchRoute('anthropic-model@beef1234');
      expect(chat.getLastPromptTokenCount()).toBe(0);

      chat.setLastPromptTokenCount(120_000, false);
      expect(chat.getLastPromptTokenCount()).toBe(120_000);
      expect(chat.isLastPromptTokenCountEstimated()).toBe(false);
    });

    it('invalidates a stale count before sending on the new route', async () => {
      chat.setLastPromptTokenCount(691_000, false);
      switchRoute('anthropic-model@beef1234');
      streamMock().mockImplementation(async () => {
        expect(promptMirror()).toHaveBeenCalledWith(0);
        return textStream();
      });

      await sendDrain('new route', 'prompt-route-switch');
    });

    it('invalidates a stale route count before manual compression sizing', async () => {
      // Manual /compress reaches tryCompress without sendMessageStream's
      // entry invalidation, and tryCompress reads the count field directly.
      //
      // 日本語
      // 手動の /compress は、sendMessageStream の入り口で行う無効化を経由せず tryCompress に達します。
      // tryCompress はカウントのフィールドを直接読みます。
      chat.setLastPromptTokenCount(691_000, false);
      switchRoute('anthropic-model@beef1234');
      const compressSpy = mockCompress(compressResult(CompressionStatus.NOOP));

      await chat.tryCompress('prompt-manual-compress', true);

      // Empty history sizes the attempt at 0, not the stale 691_000.
      //
      // 日本語
      // 履歴が空なので、古い 691_000 を使わず 0 で試行の大きさを計算します。
      expect(compressSpy).toHaveBeenCalledTimes(1);
      expect(compressSpy.mock.calls[0]?.[1].originalTokenCount).toBe(0);
    });

    /** A fast-compressible chat whose 691_000 API count predates a switch. （高速圧縮できるチャットで、API のカウント 691_000 は切り替えより前の値です。） */
    function fastChatAfterSwitch(routeKey: string) {
      pinFastCompressionIdleClear();
      const fastChat = newChat({
        history: thoughtHistory(),
        recorder: { recordChatCompression: vi.fn() },
      });
      fastChat.setLastPromptTokenCount(691_000, false);
      switchRoute(routeKey);
      return fastChat;
    }

    it('invalidates a stale route count before fast-compression sizing', () => {
      // compressFast, the third entrypoint, reads the raw count field for
      // its apiBaseline; the baseline must fall back to the history walk.
      //
      // 日本語
      // 三つ目の入り口である compressFast は、apiBaseline 用に生のカウントフィールドを読みます。
      // 基準値は履歴の走査から求める必要があります。
      const fastChat = fastChatAfterSwitch('anthropic-model@beef1234');

      const { info } = fastChat.compressFast();

      expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(info.originalTokenCount).toBeLessThan(691_000);
      expect(fastChat.getLastPromptTokenCount()).toBeLessThan(691_000);
    });

    it('zeroes the telemetry cached-content mirror when invalidating a foreign count', () => {
      // A cached count left next to the zeroed prompt count gives /context
      // an inconsistent capacity picture.
      //
      // 日本語
      // プロンプトのカウントを 0 にした後にキャッシュのカウントを残すと、
      // /context が矛盾したコンテキスト容量を表示します。
      chat.setLastPromptTokenCount(691_000, false);
      switchRoute('anthropic-model@beef1234');

      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(cachedMirror()).toHaveBeenCalledWith(0);
    });

    it('does not mirror cached content without a route-stamped prompt count', async () => {
      mockStream(textStream('cached', usage(0, 42)));

      await sendDrain('cached-only', 'prompt-cached-only');
      switchRoute('anthropic-model@beef1234');
      expect(chat.getLastPromptTokenCount()).toBe(0);
      expect(cachedMirror()).not.toHaveBeenCalledWith(42);
    });

    it('stores, clears, and retains cached content per route', async () => {
      await recordTokenUsage(chat, usage(100, 42));

      expect(chat.getLastPromptTokenCount()).toBe(100);
      expect(chat.getLastCachedContentTokenCount()).toBe(42);
      expect(cachedMirror()).toHaveBeenCalledWith(42);

      switchRoute('other-model@route');
      expect(chat.getLastCachedContentTokenCount()).toBe(0);
      switchRoute('gemini-pro@test0001');
      expect(chat.getLastCachedContentTokenCount()).toBe(42);

      await recordTokenUsage(chat, usage(120));
      expect(chat.getLastCachedContentTokenCount()).toBe(0);
    });

    it('clears cached content when non-API writers replace the prompt count', async () => {
      await recordTokenUsage(chat, usage(65_267, 64_653));

      chat.setLastPromptTokenCount(10_000, true);
      expect(chat.getLastCachedContentTokenCount()).toBe(0);

      await recordTokenUsage(chat, usage(65_267, 64_653));
      chat.setHistory(thoughtHistory());

      const result = chat.compressFast();

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(chat.getLastCachedContentTokenCount()).toBe(0);
      expect(cachedMirror()).toHaveBeenLastCalledWith(0);
    });

    it('restores the request route key when a failed hard-rescue rolls counts back', async () => {
      // Hard-rescue fires only for non-exact sends, whose request route can
      // differ from the active one. tryCompress re-stamps the key to the
      // ACTIVE route mid-rescue; rollback must restore it with the counts, or
      // the override count rides the active key past invalidation (#9454).
      //
      // 日本語
      // 上限到達時の救済は厳密なカウントを使えない送信だけで行い、そのリクエストのルートが
      // 現在有効なルートと異なる場合があります。tryCompress は救済の途中で
      // 現在有効なルートのキーを付け直します。ロールバックではカウントと一緒にキーも戻さないと、
      // 指定した別ルートのカウントが現在有効なキーで残り、無効化を免れます（#9454）。
      routePerModel();
      const rescueChat = earlierTurnChat();
      // Authoritative count from an earlier override-route turn.
      //
      // 日本語
      // 以前に別ルートを指定したターンから得た実測カウントです。
      switchRoute('override-model@route');
      rescueChat.setLastPromptTokenCount(176_999, false);

      await expectStillLargeRescue(
        rescueChat,
        'prompt-hard-rescue-route-key-restore',
      );
      // The restored count belongs to the override route: an active-route
      // read must invalidate it, not inherit it.
      //
      // 日本語
      // 復元したカウントは、別途指定したルートのものです。
      // 現在有効なルートで読み取るときは、引き継がずに無効にする必要があります。
      expect(rescueChat.getLastPromptTokenCount()).toBe(0);
    });

    it('restores the retention map when a failed hard-rescue rolls counts back (#9506)', async () => {
      // The rescue's compression consumes retained entries and a success
      // clears the map; unrestored, the resurrected route's over-limit count
      // survives nowhere and its next token-limit gate read passes with 0.
      //
      // 日本語
      // 救済時の圧縮は一時保持中の項目を消費し、成功すると保持マップを空にします。
      // 保持マップを戻さないと、復元したルートの上限を超えるカウントがどこにも残らず、
      // 次にトークン上限を調べた際に 0 として通過してしまいます。
      const rescueChat = activeRouteRescue(
        190_000,
        compressedTo([userText('still large summary')], 178_000),
      );

      await expectRescueRejects(
        rescueChat,
        'prompt-rescue-retention-map-restore',
      );
      expect(rescueChat.getLastPromptTokenCount('active@route')).toBe(190_000);
      expect(rescueChat.getLastPromptTokenCount('override-model@route')).toBe(
        0,
      );
    });

    it('restores the output token count when a failed hard-rescue rolls counts back (#9506)', async () => {
      // The rescue's COMPRESSED stamp zeroes lastOutputTokenCount; rollback
      // must restore it with prompt count, provenance, route key and map, or
      // the next additive estimate under-counts by the last response's size.
      //
      // 日本語
      // 救済時の COMPRESSED の記録は lastOutputTokenCount を 0 にします。
      // ロールバックではプロンプトのカウント、その由来、ルートキー、保持マップと一緒に出力のカウントを戻します。
      // 戻さなければ、次の推定が直前の応答の分だけ過少になります。
      switchRoute('override-model@route');
      const rescueChat = earlierTurnChat();
      await recordTokenUsage(
        rescueChat,
        {
          promptTokenCount: 170_000,
          totalTokenCount: 178_000,
          candidatesTokenCount: 8_000,
          cachedContentTokenCount: 42_000,
        },
        'override-model',
      );
      expect(rescueChat.getLastCachedContentTokenCount()).toBe(42_000);
      streamMock().mockClear();

      await expectStillLargeRescue(
        rescueChat,
        'prompt-hard-rescue-output-restore',
      );
      // Read through the resurrected slot's (override) route key.
      //
      // 日本語
      // 復元したスロットを、別途指定したルートのキーで読み取ります。
      switchRoute('override-model@route');
      expect(rescueChat.getLastPromptTokenCount()).toBe(170_000);
      expect(rescueChat.getLastOutputTokenCount()).toBe(8_000);
      expect(rescueChat.getLastCachedContentTokenCount()).toBe(42_000);
    });

    it('re-adopts the request route after the compression service flips the slots (#9506)', async () => {
      // The service's keyless reads flip a non-exact override send's slots to
      // the active route's retained counts; when the summary then fails, the
      // stop check must size from the history walk, not the flipped count.
      //
      // 日本語
      // サービスがキーなしで読み取ると、厳密なカウントを使えない別ルート指定の送信では、
      // スロットが現在有効なルートに保持された値に切り替わります。その後で要約に失敗したとき、
      // 送信を止めるかどうかは、切り替わったカウントではなく履歴の走査で判断します。
      const rescueChat = activeRouteRescue(
        150_000,
        compressResult(
          CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
          null,
          180_000,
        ),
      );

      await expectRescueRejects(
        rescueChat,
        'prompt-rescue-flip-re-adopt',
        /Context is too large to send safely/i,
      );
      expect(rescueChat.getLastPromptTokenCount('active@route')).toBe(150_000);
    });

    it('retains a foreign-keyed slot occupant when the usage stamp re-keys (#9506)', async () => {
      // Mid-send compression can leave the slots keyed to the ACTIVE route
      // when usage arrives for the REQUEST route; the stamp must retain the
      // occupant, or the active route's next keyed read returns 0 and
      // bypasses the session token limit.
      //
      // 日本語
      // 送信中の圧縮で、スロットのキーが現在有効なルートになったまま、
      // リクエスト側のルートの使用量が届く場合があります。記録する際は既存のスロットの値を退避します。
      // 退避しないと、現在有効なルートの次のキー付き読み取りが 0 を返し、
      // セッションのトークン上限を誤って通過します。
      const stampChat = await sendAfterInSendCompression(
        textStream('ok', { promptTokenCount: 61_000, totalTokenCount: 62_000 }),
        'prompt-stamp-retains-occupant',
      );

      expect(stampChat.getLastPromptTokenCount('override-model@route')).toBe(
        61_000,
      );
      expect(stampChat.getLastPromptTokenCount('active@route')).toBe(60_000);
    });

    it('stamps the compressed count under the request route when the send ends without usage (#9506)', async () => {
      // In-send compression runs for the REQUEST route, but
      // setLastPromptTokenCount re-keys the count to the ACTIVE route. A send
      // ending without usage (abort, 400: reactive overflow's case) never
      // stamps its own, so its gate would read 0 despite the compressed count.
      //
      // 日本語
      // 送信中の圧縮はリクエスト側のルートに対して行いますが、
      // setLastPromptTokenCount は現在有効なルートにキーを付け直します。
      // 中断や 400（エラー後の圧縮のケース）で使用量が届かないまま終わると、
      // 送信自身のカウントを記録せず、圧縮後の値があっても上限の判定で 0 を読みます。
      const stampChat = await sendAfterInSendCompression(
        streamOf(textChunk('ok', 'STOP')),
        'prompt-compression-stamps-request-route',
      );

      expect(stampChat.getLastPromptTokenCount('override-model@route')).toBe(
        60_000,
      );
      // The compressed history is shared by every route.
      //
      // 日本語
      // 圧縮後の履歴は全てのルートで共通です。
      expect(stampChat.getLastPromptTokenCount('active@route')).toBe(60_000);
    });

    it('drops stale retained counts when a successful compression rewrites the history (#9506)', async () => {
      // Compression rewrites the shared history every retained entry sizes; a
      // stale count would be adopted later and block a prompt that now fits.
      //
      // 日本語
      // 圧縮は、全ての保持項目が大きさを計算していた共有履歴を書き換えます。
      // 古いカウントを後から使うと、今は収まるプロンプトを拒否してしまいます。
      chat.setLastPromptTokenCount(691_000, false);
      switchRoute('override@route'); // retains the count under its own key（カウントを元のルートキーで保持します。）
      expect(chat.getLastPromptTokenCount()).toBe(0);
      mockCompressOnce(compressed(691_000, 50_000, [userText('summary')]));

      await chat.tryCompress('prompt-compression-drops-retained', true);

      expect(chat.getLastPromptTokenCount()).toBe(50_000);
      expect(chat.getLastPromptTokenCount('gemini-pro@test0001')).toBe(0);
    });

    it('drops all retained counts when fast compression rewrites the history (#9506)', () => {
      // compressFast rewrites the same shared history; clearing only the
      // active route's entry would leave stale counts adoptable later.
      //
      // 日本語
      // compressFast も同じ共有履歴を書き換えます。現在有効なルートの項目だけを消すと、
      // 古いカウントが残り、後から使われる可能性があります。
      const fastChat = fastChatAfterSwitch('other-route@fast');
      expect(fastChat.getLastPromptTokenCount()).toBe(0);

      const { info } = fastChat.compressFast();

      expect(info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(fastChat.getLastPromptTokenCount('gemini-pro@test0001')).toBe(0);
    });

    it('does not anchor an exact route output clamp on the active route count', async () => {
      // An exact `\0` route send targets another serialization than the
      // ACTIVE route's count, so entry invalidation must compare its route.
      //
      // 日本語
      // NUL（\0）を含む厳密なルートへの送信では、現在有効なルートのカウントと
      // 異なるシリアライズを使います。送信開始時の無効化ではこのルートと比較する必要があります。
      chat.setLastPromptTokenCount(691_000, false);

      const routeStream = vi.fn().mockResolvedValue(textStream());
      const resolveForModel = vi.fn().mockResolvedValue({
        contentGenerator: {
          ...mockContentGenerator,
          generateContentStream: routeStream,
        } as ContentGenerator,
        contentGeneratorConfig: {
          model: 'vision-agent',
          authType: AuthType.USE_OPENAI,
          maxRetries: 0,
          // Room for the full explicit ceiling on the zeroed-count estimate
          // (history walk + ESTIMATE_CLAMP_OVERHEAD_PAD + clamp margin).
          //
          // 日本語
          // カウントを 0 にした推定では、明示した上限を全て割り当てる余裕があります。
          // 履歴の走査に ESTIMATE_CLAMP_OVERHEAD_PAD と上限調整用の余裕を加えて計算します。
          contextWindowSize: 64_000,
          modalities: {},
        },
        retryAuthType: AuthType.USE_OPENAI,
        model: 'vision-agent',
      });
      vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
        resolveForModel,
      } as unknown as ReturnType<typeof mockConfig.getBaseLlmClient>);
      routePerModel('gemini-pro@test0001');

      await drain(
        await chat.sendMessageStream(
          'openai:vision-agent\0https://vision.example.com/v1\0',
          { message: 'clamp probe', config: { maxOutputTokens: 8_000 } },
          'prompt-exact-route-clamp',
        ),
      );

      // Had the active route's 691_000 anchored the clamp, the request
      // would have been floored at MIN_CLAMPED_OUTPUT_TOKENS.
      //
      // 日本語
      // 現在有効なルートの 691_000 を上限の調整に使うと、
      // リクエストの出力枠は下限の MIN_CLAMPED_OUTPUT_TOKENS になっていました。
      const routeRequest = routeStream.mock.calls[0]?.[0] as {
        config?: { maxOutputTokens?: number };
      };
      expect(routeRequest.config?.maxOutputTokens).toBe(8_000);
    });
  });

  // Three-strike replacement for the single-shot hasFailedCompressionAttempt
  // lock: after MAX_CONSECUTIVE_FAILURES failures auto-compaction stops until
  // a successful compress (forced or not) resets the counter.
  //
  // 日本語
  // 一回で停止する hasFailedCompressionAttempt に代わって、失敗を三回まで数えます。
  // MAX_CONSECUTIVE_FAILURES 回失敗すると自動圧縮は停止し、
  // 強制かどうかを問わず、圧縮に成功したときにカウンターをリセットします。
  describe('compression failure circuit breaker', () => {
    const failed = (status: CompressionStatus) =>
      compressResult(status, null, 100_000, 100_000);

    it('tolerates MAX_CONSECUTIVE_FAILURES - 1 failures and increments the counter each time', async () => {
      // Every call fails; LlmChat keeps calling and forwarding the incremented
      // counter (NOOP-at-threshold gating is the service's, tested there).
      //
      // 日本語
      // 全ての呼び出しが失敗しますが、LlmChat は呼び出しを続け、増加したカウンターを渡します。
      // 閾値で NOOP になる判定はサービス側の責務で、こちらはサービスのテストで検証します。
      const compressSpy = mockCompress(
        failed(CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT),
      );
      chat.setHistory([userText('a'), modelText('b'), userText('c')]);

      for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
        await chat.tryCompress(`p${i}`);
        // The i-th call sees consecutiveFailures = i (counter pre-increment).
        //
        // 日本語
        // i 番目の呼び出しで consecutiveFailures = i を見るのは、カウンターを増やす前です。
        expect(compressSpy.mock.calls[i][1].consecutiveFailures).toBe(i);
      }
      // Tripped: LlmChat doesn't short-circuit (the service's gate NOOPs).
      //
      // 日本語
      // 停止条件に達しても LlmChat は呼び出しを省きません。サービス側で判定して NOOP を返します。
      expect(compressSpy).toHaveBeenCalledTimes(MAX_CONSECUTIVE_FAILURES);
      await chat.tryCompress('p-last');
      expect(
        compressSpy.mock.calls[MAX_CONSECUTIVE_FAILURES][1].consecutiveFailures,
      ).toBe(MAX_CONSECUTIVE_FAILURES);
    });

    it('does not increment the counter on forced-call failures', async () => {
      // Forced compressions (manual /compress, reactive overflow) bypass the
      // breaker AND must not count, or a flaky /compress burns it for auto.
      //
      // 日本語
      // 手動の /compress や上限超過後の圧縮などの強制圧縮は、停止条件を無視し、
      // 失敗回数にも含めません。含めると、/compress の一時的な失敗で自動圧縮まで止まります。
      const compressSpy = mockCompress(
        failed(CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY),
      );
      for (let i = 0; i < 5; i++) {
        await chat.tryCompress(`p-force-${i}`, true);
      }
      // After 5 forced failures, an unforced call must still see counter=0.
      //
      // 日本語
      // 強制圧縮が 5 回失敗しても、強制指定なしの呼び出しでカウンターは 0 のままです。
      compressSpy.mockResolvedValueOnce(compressResult(CompressionStatus.NOOP));
      await chat.tryCompress('p-unforced');
      const lastCall = compressSpy.mock.calls.at(-1);
      expect(lastCall![1].consecutiveFailures).toBe(0);
    });

    it('resets the counter to 0 on a successful (forced) compress', async () => {
      const compressSpy = mockCompressOnce(
        failed(CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT),
        failed(CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY),
        compressed(100_000, 30_000),
        noop(),
      );

      // Two failures, then a forced success, then an unforced call that
      // must see the counter back at 0.
      //
      // 日本語
      // 二回失敗した後に強制圧縮を成功させ、次に強制せずに呼び出します。
      // このとき、カウンターは 0 に戻っている必要があります。
      await chat.tryCompress('p1');
      await chat.tryCompress('p2');
      expect(compressSpy.mock.calls[1][1].consecutiveFailures).toBe(1);
      await chat.tryCompress('p-force', true);
      expect(compressSpy.mock.calls[2][1].consecutiveFailures).toBe(2);
      await chat.tryCompress('p3');
      expect(compressSpy.mock.calls[3][1].consecutiveFailures).toBe(0);
    });
  });
  describe('XML tool call fallback integration', () => {
    const XML =
      '<invoke name="read_file"><parameter name="file_path">a.ts</parameter></invoke>';
    const TAUGHT_XML =
      '<tool_call><function=read_file><parameter=file_path>a.ts</parameter></function></tool_call>';

    /**
     * Stream one STOP chunk of `parts` (or `chunks`) for `message` on
     * `target` ('gemini-pro'), consume it, and return the yielded chunk
     * values plus the last history entry's parts.
     *
     * 日本語
     * target（gemini-pro）で message を送信し、parts を含む STOP チャンク一つ、または chunks を流します。ストリームを読み取り、チャンクの値と履歴の最後の項目の要素を返します。
     */
    async function runXml(
      promptId: string,
      parts: Part[],
      {
        message = 'read the file',
        target = chat,
        chunks = [modelChunk(parts, 'STOP')],
      } = {},
    ) {
      mockStream(streamOf(...chunks));
      const events = await collect(
        await target.sendMessageStream('gemini-pro', { message }, promptId),
      );
      return {
        chunks: events.flatMap((e) =>
          e.type === StreamEventType.CHUNK ? [e.value] : [],
        ),
        parts: target.getHistory().at(-1)!.parts ?? [],
      };
    }

    /** The first chunk carrying any functionCall part. （functionCall の要素を一つでも含む最初のチャンクです。） */
    const callChunk = (chunks: GenerateContentResponse[]) =>
      chunks.find((c) =>
        c.candidates?.[0]?.content?.parts?.some((p) => p.functionCall),
      );

    /** The first chunk carrying a functionCall recovered from XML. （XML から復元した functionCall を含む最初のチャンクです。） */
    const recoveredChunk = (chunks: GenerateContentResponse[]) =>
      chunks.find((c) =>
        c.candidates?.[0]?.content?.parts?.some((p) =>
          p.functionCall?.id?.startsWith('xml-recovered-'),
        ),
      );

    const hasRawXml = (parts: Part[]) =>
      parts.some((p) => p.text && p.text.includes('<invoke'));

    // Order is replay-load-bearing: a signature-validating provider rejects
    // a turn whose reasoning episode trails the tool call it preceded.
    //
    // 日本語
    // 再送時は順序が重要です。署名を検証するプロバイダーは、
    // 先行していた推論エピソードが対応するツール呼び出しの後ろにあるターンを拒否します。
    const expectThoughtBeforeCall = (parts: Part[]) =>
      expect(parts.findIndex((p) => p.thought)).toBeLessThan(
        parts.findIndex((p) => p.functionCall),
      );

    it.each(['xml', 'buffered-json'])(
      'preserves a %s tool call when cancelled at its synthetic chunk',
      async (kind) => {
        const controller = new AbortController();
        const recordAssistantTurn = vi.fn();
        const recordingChat = chatWithRecorder(recordAssistantTurn);
        mockStream(
          streamOf(
            modelChunk([{ text: 'Thinking', thought: true }]),
            kind === 'xml'
              ? textChunk(XML, 'STOP')
              : modelChunk([
                  { text: '{"ok":true}' },
                  fnCall('read_file', { file_path: 'a.ts' }, 'call-pending'),
                ]),
          ),
        );
        const stream = await recordingChat.sendMessageStream(
          'gemini-pro',
          {
            message: 'read the file',
            config: { abortSignal: controller.signal },
          },
          'cancel-synthetic',
        );
        let call: Part['functionCall'];
        for (let i = 0; i < 10; i++) {
          const next = await stream.next();
          expect(next.done).toBe(false);
          if (!next.done && next.value.type === StreamEventType.CHUNK)
            call = next.value.value.functionCalls?.[0];
          if (call) break;
        }
        expect(call?.name).toBe('read_file');
        controller.abort('qwen:user-cancel');
        await stream.return(undefined);
        const kept = expect.arrayContaining([
          { text: 'Thinking', thought: true },
          { functionCall: call },
        ]);
        expect(recordingChat.getHistory()[1]?.parts).toEqual(kept);
        expect(recordAssistantTurn).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ message: kept }),
        );
      },
    );

    it('recovers XML tool calls from plain text content and updates history', async () => {
      const { chunks, parts } = await runXml('prompt-xml-fallback', [
        { text: XML },
      ]);

      const syntheticChunk = callChunk(chunks);
      expect(syntheticChunk).toBeDefined();
      expect(syntheticChunk!.functionCalls).toHaveLength(1);
      const fc =
        syntheticChunk!.candidates![0]!.content!.parts![0]!.functionCall!;
      expect(fc.name).toBe('read_file');
      expect(fc.args).toEqual({ file_path: 'a.ts' });
      // History holds the recovered functionCall parts, not raw XML.
      //
      // 日本語
      // 履歴には生の XML の代わりに、復元した functionCall の要素が残ります。
      expect(parts.some((p) => p.functionCall)).toBe(true);
      expect(hasRawXml(parts)).toBe(false);
    });

    it('recovers a split taught-dialect call once and stores the call instead of XML (#10692)', async () => {
      const { chunks, parts } = await runXml('taught-xml', [], {
        chunks: [
          textChunk(TAUGHT_XML.slice(0, 30)),
          textChunk(TAUGHT_XML.slice(30), 'STOP'),
        ],
      });
      const calls = chunks.flatMap((chunk) => chunk.functionCalls ?? []);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        name: 'read_file',
        args: { file_path: 'a.ts' },
      });
      expect(parts).toEqual([{ functionCall: calls[0] }]);
    });

    it('keeps a native call authoritative when taught-dialect text is also present (#10692)', async () => {
      const native = fnCall('read_file', { file_path: 'b.ts' }, 'native-call');
      const { chunks, parts } = await runXml('native-with-taught-xml', [
        { text: TAUGHT_XML },
        native,
      ]);
      expect(chunks.flatMap((chunk) => chunk.functionCalls ?? [])).toEqual([
        native.functionCall,
      ]);
      expect(recoveredChunk(chunks)).toBeUndefined();
      expect(parts.some((part) => part.text === TAUGHT_XML)).toBe(true);
    });

    it('preserves a preceding reasoning episode (text + signature) when XML tool call recovery fires on the same turn', async () => {
      // Regression guard: flushThoughtEpisode always sets `episodePart.text`
      // ('' for a signature-only episode), so an episode passes a bare
      // `.text !== undefined` check; the XML splice must not replace it with
      // remainingText, silently deleting its text and thoughtSignature.
      //
      // 日本語
      // 回帰を防ぐ検証です。flushThoughtEpisode は常に episodePart.text を設定します。
      // 署名だけのエピソードでは空文字なので、.text !== undefined だけでも
      // 思考エピソードが条件を通ります。XML を取り除く処理で remainingText に置き換えると、
      // テキストと thoughtSignature が気付かないうちに消えるため、置き換えてはいけません。
      const { chunks, parts } = await runXml(
        'prompt-xml-fallback-with-reasoning',
        [signed('planning my read', 'sig-should-survive'), { text: XML }],
      );

      expect(callChunk(chunks)).toBeDefined();
      const thoughtPart = parts.find((p) => p.thought);
      expect(thoughtPart).toBeDefined();
      expect(thoughtPart?.thoughtSignature).toBe('sig-should-survive');
      expect(thoughtPart?.text).toBe('planning my read');
      expect(parts.some((p) => p.functionCall)).toBe(true);
      expect(parts.some((p) => p.text?.includes('<invoke'))).toBe(false);
      // Presence checks alone miss a splice of the calls ahead of the episode.
      //
      // 日本語
      // 要素の存在だけを調べても、呼び出しをエピソードの前に挿入する誤りは見つかりません。
      expectThoughtBeforeCall(parts);
    });

    it('drops a dangling unsigned trailing reasoning episode when XML tool call recovery attaches a functionCall', async () => {
      // dropDanglingUnsignedTrailingThought never fires here (XML recovery
      // needs `hasToolCall === false`, where it early-returns), and recovery
      // appends the call AFTER the unsigned episode: once the tool result
      // returns, dropUnsignedThinkingFromAssistantMessages throws on every
      // request. A trailing-only re-check misses it (the call is now last).
      //
      // 日本語
      // この経路では dropDanglingUnsignedTrailingThought は除去を行いません。
      // XML からの復元には hasToolCall === false が必要で、この値なら除去処理を早期に終了します。
      // 復元した呼び出しは署名なしのエピソードより後に加わります。ツール結果が返った後、
      // dropUnsignedThinkingFromAssistantMessages が毎回のリクエストで例外を投げます。
      // 最後は呼び出しになるため、末尾だけを調べ直しても、このエピソードは見つかりません。
      const { parts } = await runXml('prompt-xml-fallback-dangling-episode', [
        signed('planning my read', 'sig-complete'),
        { text: XML },
        { text: 'cut off mid-thought', thought: true },
      ]);

      expect(parts.some((p) => p.functionCall)).toBe(true);
      // The signed episode is untouched; the dangling unsigned one is gone.
      //
      // 日本語
      // 署名付きのエピソードはそのまま残り、末尾の署名なしエピソードだけがなくなります。
      const signedPart = parts.find((p) => p.thought && p.thoughtSignature);
      expect(signedPart?.thoughtSignature).toBe('sig-complete');
      expect(parts.some((p) => p.thought && !p.thoughtSignature)).toBe(false);
      expect(parts.some((p) => p.text === 'cut off mid-thought')).toBe(false);
      // The surviving signed episode must still precede the recovered call.
      //
      // 日本語
      // 残った署名付きのエピソードは、引き続き復元した呼び出しより前にある必要があります。
      expectThoughtBeforeCall(parts);
    });

    it('keeps a dangling unsigned episode that PRECEDES the consumed XML text (it was never trailing)', async () => {
      // Trailing-ness is judged on the ORIGINAL stream shape, before recovery
      // splices out text: this unsigned episode comes FIRST in a complete STOP
      // turn (non-signing provider), so dropping it loses reasoning from
      // history and JSONL. The XML part has a stray `thoughtSignature`, no
      // `thought` flag (a real wire shape, see isVisibleTextPart); the
      // non-empty remainingText ('Sure.') makes the ordering observable.
      //
      // 日本語
      // 末尾かどうかは、復元処理がテキストを取り除く前のストリームの構造で判定します。
      // この署名なしのエピソードは、署名しないプロバイダーが STOP で完了したターンの先頭にあります。
      // 除去すると、履歴と JSONL から推論が失われます。
      // XML の要素には thoughtSignature が付いていても
      // thought フラグがないことが実際の通信で起こります（isVisibleTextPart を参照）。
      // remainingText に空でない 'Sure.' を使うと、要素の順序を確認できます。
      const { parts } = await runXml('prompt-xml-fallback-preceding-episode', [
        { text: 'planning my read', thought: true },
        { text: 'Sure.\n' + XML, thoughtSignature: 'stray-sig' },
      ]);

      expect(parts.some((p) => p.functionCall)).toBe(true);
      expect(parts.some((p) => p.text?.includes('<invoke'))).toBe(false);
      // Never trailing, so it survives: no wedge risk on this provider.
      //
      // 日本語
      // このエピソードは元から末尾ではないため残ります。このプロバイダーでは処理が行き詰まりません。
      expect(parts.some((p) => p.thought && !p.thoughtSignature)).toBe(true);
      expect(parts.some((p) => p.text === 'planning my read')).toBe(true);
      // Streamed prose must survive re-insertion or `--resume` loses it.
      //
      // 日本語
      // ストリーミングした本文は、再挿入の後にも残す必要があります。消えると --resume でも復元できません。
      expect(parts.some((p) => p.text === 'Sure.')).toBe(true);
    });

    it('keeps a SIGNED trailing reasoning episode when XML tool call recovery fires', async () => {
      // Complement to the drop above, which is scoped to UNSIGNED trailing
      // episodes: a mutation that popped unconditionally would still pass it.
      //
      // 日本語
      // 上の除去は末尾にある署名なしのエピソードに限ります。ここではその反対のケースを検証します。
      // 無条件に末尾を削除しても、上のテストだけでは検出できません。
      const { parts } = await runXml('prompt-xml-fallback-signed-trailing', [
        { text: XML },
        signed('a complete afterthought', 'sig-trailing'),
      ]);

      expect(parts.some((p) => p.functionCall)).toBe(true);
      const trailing = parts.find((p) => p.thought);
      expect(trailing?.thoughtSignature).toBe('sig-trailing');
      expect(trailing?.text).toBe('a complete afterthought');
      // It arrived AFTER the XML, but the consumed text is spliced out and
      // recovered calls go last, so it still ends up ahead of them.
      //
      // 日本語
      // XML より後に届きましたが、解析に使ったテキストを取り除き、
      // 復元した呼び出しは最後に置くため、最終的に呼び出しより前に並びます。
      expectThoughtBeforeCall(parts);
    });

    it('retains a short text prefix in history when recovering XML tool calls', async () => {
      const { chunks, parts } = await runXml('prompt-xml-fallback-prefix', [
        { text: 'Sure.\n' + XML },
      ]);

      // The recovered tool call is still executed despite the prefix.
      //
      // 日本語
      // 先頭に別のテキストがあっても、復元したツール呼び出しを実行します。
      expect(callChunk(chunks)).toBeDefined();
      // History keeps the prefix as a text part ahead of the recovered call
      // and drops the raw XML (--resume fidelity).
      //
      // 日本語
      // 履歴では、復元した呼び出しの前に元のテキストを一つの要素として残し、
      // --resume で実行時と同じ履歴を復元できるよう、生の XML を取り除きます。
      const textIndex = parts.findIndex((p) => p.text === 'Sure.');
      const callIndex = parts.findIndex((p) => p.functionCall);
      expect(textIndex).toBeGreaterThanOrEqual(0);
      expect(callIndex).toBeGreaterThan(textIndex);
      expect(hasRawXml(parts)).toBe(false);
    });

    it('recovers XML tool calls from a plain-text part carrying a stray thoughtSignature (no thought flag)', async () => {
      // Predicate divergence: loggingContentGenerator spreads `thought` and
      // `thoughtSignature` independently, so a signed part may lack
      // `thought: true`. contentText (`part.text && !part.thought`) detects the
      // XML there, so removal must use the same predicate or raw XML leaks.
      //
      // 日本語
      // 判定条件の違いを検証します。loggingContentGenerator は thought と
      // thoughtSignature を別々に展開するため、署名付きの要素に
      // thought: true がない場合があります。contentText は part.text && !part.thought で
      // XML を見つけるため、除去も同じ条件を使わないと生の XML が残ります。
      const { chunks, parts } = await runXml(
        'prompt-xml-fallback-stray-signature',
        [{ text: 'Sure.\n' + XML, thoughtSignature: 'stray-sig' }],
      );

      expect(callChunk(chunks)).toBeDefined();
      expect(parts.some((p) => p.functionCall)).toBe(true);
      expect(hasRawXml(parts)).toBe(false);
    });

    it.each<[string, string, string, Part[]]>([
      [
        // A structured tool call short-circuits the fallback (no double
        // execution).
        //
        // 日本語
        // 構造化済みのツール呼び出しがあれば、代替の復元処理を省いて
        // 二重に実行しないようにします。
        'does not recover when a structured tool call is already present',
        'list and read',
        'prompt-xml-guard-toolcall',
        [fnCall('list_dir', { path: '.' }), { text: XML }],
      ],
      [
        // The prose guard vetoes recovery.
        //
        // 日本語
        // 本文を確認する判定により、復元を見送ります。
        'does not recover documentation prose containing invoke examples',
        'explain the tool',
        'prompt-xml-guard-prose',
        [
          {
            text:
              'Here is how you use the tool. First you open the file, then you read it. ' +
              'The invoke block below shows the format. Remember to always check the path. ' +
              'This is a documentation example for the read_file tool call format. ' +
              'You should never execute these examples directly. They are for illustration ' +
              'purposes only. The actual tool calls are made through the structured API.' +
              '\n' +
              XML,
          },
        ],
      ],
    ])('%s', async (_title, message, promptId, parts) => {
      const result = await runXml(promptId, parts, { message });
      expect(recoveredChunk(result.chunks)).toBeUndefined();
      // History keeps the raw XML text unchanged.
      //
      // 日本語
      // 履歴には生の XML テキストが変更されずに残ります。
      expect(hasRawXml(result.parts)).toBe(true);
    });

    it('records the recovered functionCall in the JSONL turn (--resume fidelity)', async () => {
      const recordAssistantTurn = vi.fn();
      const { chunks } = await runXml(
        'prompt-xml-fallback-recording',
        [{ text: XML }],
        { target: chatWithRecorder(recordAssistantTurn) },
      );
      expect(chunks.length).toBeGreaterThan(0);

      expect(recordAssistantTurn).toHaveBeenCalledTimes(1);
      const recorded = recordAssistantTurn.mock.calls[0][0] as {
        message: Array<{ text?: string; functionCall?: { name?: string } }>;
      };
      // The recovered tool call is persisted, not the raw XML text.
      //
      // 日本語
      // 生の XML テキストを置き換え、復元したツール呼び出しを永続化します。
      expect(
        recorded.message.some((p) => p.functionCall?.name === 'read_file'),
      ).toBe(true);
      expect(recorded.message.some((p) => p.text?.includes('<invoke'))).toBe(
        false,
      );
    });

    it('does not duplicate earlier text or drop non-text parts when recovering', async () => {
      const { chunks, parts } = await runXml('prompt-xml-fallback-multipart', [
        { text: 'I will read it.' },
        { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
        { text: XML },
      ]);

      expect(callChunk(chunks) !== undefined).toBe(true);
      expect(parts.some((p) => p.functionCall?.name === 'read_file')).toBe(
        true,
      );
      expect(hasRawXml(parts)).toBe(false);
      // The earlier prose appears exactly once (no duplication from the join).
      //
      // 日本語
      // 先行する本文は、結合しても重複せず一度だけ現れます。
      expect(parts.filter((p) => p.text === 'I will read it.')).toHaveLength(1);
      // The interleaved non-text part is preserved, in order.
      //
      // 日本語
      // 途中にある非テキストの要素も、順序を保って残します。
      expect(parts.some((p) => p.inlineData)).toBe(true);
      const textIdx = parts.findIndex((p) => p.text === 'I will read it.');
      const imageIdx = parts.findIndex((p) => p.inlineData);
      const callIdx = parts.findIndex((p) => p.functionCall);
      expect(textIdx).toBeLessThan(imageIdx);
      expect(imageIdx).toBeLessThan(callIdx);
    });

    it('preserves non-text parts when the XML spans multiple text parts', async () => {
      const { chunks, parts } = await runXml('prompt-xml-fallback-split', [], {
        chunks: [
          modelChunk([
            { text: '<invoke name="read_file"><parameter name="file_path">' },
            { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
          ]),
          textChunk('a.ts</parameter></invoke>', 'STOP'),
        ],
      });

      expect(recoveredChunk(chunks)).toBeDefined();
      expect(parts.some((p) => p.functionCall?.name === 'read_file')).toBe(
        true,
      );
      expect(hasRawXml(parts)).toBe(false);
      // The non-text part that split the XML must survive the rebuild.
      //
      // 日本語
      // XML の途中に挟まる非テキストの要素は、再構築後にも残す必要があります。
      expect(parts.some((p) => p.inlineData)).toBe(true);
    });

    it.each([XML, TAUGHT_XML])(
      'does not recover XML without a finish reason: %s',
      async (xml) => {
        vi.useFakeTimers();
        mockStream(streamOf(textChunk(xml))); // no finishReason（finishReason がありません。）
        const stream = await chat.sendMessageStream(
          'gemini-pro',
          { message: 'read the file' },
          'prompt-xml-fallback-no-finish',
        );

        // The recovery gate must not fire; stream validation throws
        // NO_FINISH_REASON so the retry path handles the truncated stream.
        //
        // 日本語
        // 復元処理を行わず、ストリームの検証が NO_FINISH_REASON を投げます。
        // 再試行の経路が途中で切れたストリームを扱います。
        const chunks: GenerateContentResponse[] = [];
        const collecting = (async () => {
          for await (const event of stream) {
            if (event.type === StreamEventType.CHUNK) chunks.push(event.value);
          }
        })();
        const resultPromise = (async () => {
          await expect(collecting).rejects.toThrow('finish reason');
        })();
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(35_000);
        await resultPromise;

        // No synthetic tool-call chunk may be dispatched.
        //
        // 日本語
        // 仮のツール呼び出しのチャンクを送ってはいけません。
        expect(recoveredChunk(chunks)).toBeUndefined();
      },
    );
    describe('issue #10380: HTTP 413 request-body overflow recovery', () => {
      // A reverse proxy can reject the serialized body (HTTP 413) below the
      // auto-compaction threshold; the send must recover via the same one-shot
      // reactive compression, with an actionable error when that cannot fit.
      //
      // 日本語
      // 自動圧縮の閾値を下回っていても、リバースプロキシがシリアライズ済みの本文を HTTP 413 で拒否する場合があります。
      // 送信は同じ一回限りのエラー後の圧縮で復旧し、
      // それでも収まらなければ対処方法を含むエラーを返す必要があります。
      function sdkStyle413(): Error {
        return Object.assign(
          new Error(
            '413 POST https://gateway.internal/v1/chat/completions: Request Entity Too Large\n' +
              '<html>\n<head><title>413 Request Entity Too Large</title></head>\n' +
              '<body>\n<center><h1>413 Request Entity Too Large</h1></center>\n' +
              '<hr><center>nginx</center>\n</body>\n</html>',
          ),
          { status: 413 },
        );
      }

      /** The pre-send cheap gate NOOPs, then the reactive attempt: `result`. （送信前の簡易判定では NOOP を返し、エラー後の圧縮では result を返します。） */
      const noopThen = (result: ReturnType<typeof compressResult>) =>
        mockCompressOnce(noop(), result);

      const summarized = (originalTokenCount = 90_000, newTokenCount = 4_000) =>
        compressed(originalTokenCount, newTokenCount, [userText('summary')]);

      /** Reject the next model requests with `errors`, then answer `text`. （以降のモデルリクエストを順に errors で失敗させ、その後で text を返します。） */
      function failThen(errors: unknown[], text?: string) {
        const mock = streamMock();
        for (const error of errors) mock.mockRejectedValueOnce(error);
        if (text !== undefined) {
          mock.mockImplementationOnce(async () =>
            streamOf(stopResponse([{ text }])),
          );
        }
      }

      /** Send 'next prompt', consume it, and return what the stream threw. （'next prompt' を送って最後まで読み取り、ストリームが投げたエラーを返します。） */
      async function sendCaught(promptId: string) {
        const stream = await send('next prompt', promptId);
        try {
          await collect(stream);
        } catch (error) {
          return error as Error & { status?: number };
        }
        return undefined;
      }

      it.each(['sdk', 'responses'])(
        'classifies a %s model-request 413 as recoverable and compacts once before retrying',
        async (wire) => {
          const compressSpy = noopThen(summarized());
          failThen(
            [
              wire === 'responses'
                ? new ResponsesHttpError(413, 'Request Entity Too Large')
                : sdkStyle413(),
            ],
            'recovered after compaction',
          );

          const events = await sendCollect(
            'next prompt',
            'prompt-id-413-recovery',
          );

          expect(compressSpy).toHaveBeenCalledTimes(2);
          expect(compressSpy.mock.calls[1]?.[1]).toEqual(
            expect.objectContaining({ requestPayloadTooLarge: true }),
          );
          expect(
            eventsOfType(events, StreamEventType.COMPRESSED).length > 0,
          ).toBe(true);
          expect(eventsOfType(events, StreamEventType.RETRY).length > 0).toBe(
            true,
          );
          expectStreamCalls(2);
          const retryRequest = requestAt(1) as { contents: Content[] };
          expect(JSON.stringify(retryRequest.contents)).toContain('summary');
        },
      );

      it('anchors the reactive 413 accounting on the real history, not the context window', async () => {
        // A bare 413 has no provider token counts, so the reactive anchor must
        // estimate the actual (tiny) history. Anchoring on the window stamps
        // ≈ window − visible history, force-re-compacting the just-compacted
        // history or false-tripping the session-token limit next turn (#10380).
        //
        // 日本語
        // HTTP 413 だけではプロバイダーのトークン数が分からないので、圧縮は実際の小さな履歴を見積もって基準にします。
        // コンテキスト枠全体を基準にすると、「枠全体 − 見えている履歴」の近似値を記録します。
        // その値のため、圧縮したばかりの履歴をまた強制圧縮したり、
        // 次のターンでセッションのトークン上限に誤って達したりします（#10380）。
        const compressSpy = noopThen(summarized());
        failThen([sdkStyle413()], 'recovered after compaction');

        await sendCollect('next prompt', 'prompt-id-413-accounting-anchor');

        const reactiveOpts = compressSpy.mock.calls[1]?.[1];
        expect(reactiveOpts).toEqual(
          expect.objectContaining({ requestPayloadTooLarge: true }),
        );
        // A few dozen estimated tokens; the window fallback
        // (contextWindowSize ?? DEFAULT_TOKEN_LIMIT) is >= 200K.
        //
        // 日本語
        // 推定値は数十トークンです。代替値のコンテキスト枠
        // （contextWindowSize ?? DEFAULT_TOKEN_LIMIT）は 200K 以上です。
        expect(reactiveOpts?.originalTokenCount).toBeGreaterThan(0);
        expect(reactiveOpts?.originalTokenCount).toBeLessThan(10_000);
      });

      it('surfaces an actionable error when the retried request still exceeds the body limit', async () => {
        const compressSpy = noopThen(summarized());
        failThen([sdkStyle413(), sdkStyle413()]);

        const stream = await send(
          'next prompt',
          'prompt-id-413-still-too-large',
        );
        await expect(collect(stream)).rejects.toThrow(/start a new session/i);
        // One pre-send cheap gate + one reactive attempt; no compression loop.
        //
        // 日本語
        // 送信前の簡易判定一回と、エラー後の圧縮一回だけで、圧縮を繰り返しません。
        expect(compressSpy).toHaveBeenCalledTimes(2);
      });

      // Only an API failure is transient and keeps the original 413 (the
      // propagation cases below). Any other failure status earns the
      // new-session advice. A history too large for any compression request
      // belongs here: a later send only adds to it (#9455).
      //
      // 日本語
      // 一時的な失敗として元の 413 を返すのは API のエラーだけです。
      // そのままエラーを返すケースは下で検証します。それ以外の失敗ステータスでは
      // 新規セッションを案内します。圧縮リクエストにすら収まらない履歴も該当します。
      // 後から送信しても、履歴はさらに増えるだけです（#9455）。
      it.each([
        [
          'compaction cannot recover the 413',
          CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
          'prompt-id-413-compression-failed',
        ],
        [
          'the history is too large to compress',
          CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
          'prompt-id-413-input-too-large',
        ],
      ])(
        'surfaces an actionable error when %s',
        async (_label, status, promptId) => {
          const compressSpy = noopThen(failed(status, 90_000));
          failThen([sdkStyle413()]);

          const caught = await sendCaught(promptId);

          expect(caught?.message).toMatch(/start a new session/i);
          expect(caught?.status).toBe(413);
          expect(compressSpy).toHaveBeenCalledTimes(2);
          expectStreamCalls(1);
        },
      );

      it('keeps token-wording overflow on the original reactive path', async () => {
        // Regression guard: the 413 classification must not change how
        // provider-reported context-length wording is recovered.
        //
        // 日本語
        // 回帰を防ぐ検証です。413 の分類を変えても、
        // プロバイダーがコンテキスト長の超過を文言で報告する場合の復旧方法は変わりません。
        const compressSpy = noopThen(summarized(135_000, 40_000));
        failThen([tooLong()], 'recovered');

        await sendCollect('overflow prompt', 'prompt-id-wording-overflow');

        expect(compressSpy).toHaveBeenCalledTimes(2);
        expect(compressSpy.mock.calls[1]?.[1]).toEqual(
          expect.not.objectContaining({ requestPayloadTooLarge: true }),
        );
      });

      it('keeps the deep 413 status on the actionable error for cause-wrapped failures', async () => {
        // Detection walks the .cause chain, so copying the status onto the
        // actionable error must use the same deep lookup, or status bucketing
        // records unknown for cause-wrapped 413s (#10380).
        //
        // 日本語
        // 検出は .cause の連鎖をたどるため、対処方法を含むエラーにステータスを写す際も
        // 同じように深い場所まで調べます。調べなければ原因に含まれる 413 が
        // ステータスの集計で unknown になります（#10380）。
        const causeWrapped413 = (): Error =>
          new Error('request failed', { cause: sdkStyle413() });
        noopThen(summarized());
        failThen([causeWrapped413(), causeWrapped413()]);

        const caught = await sendCaught('prompt-id-413-cause-wrapped-status');
        expect(caught).toBeInstanceOf(Error);
        expect(caught?.message).toMatch(/start a new session/i);
        expect(caught?.status).toBe(413);
      });

      it.each<[string, string, () => void]>([
        [
          'propagates the original 413 when the reactive compaction attempt fails transiently',
          'prompt-id-413-transient-compaction-failure',
          // A transient side-query failure (504/reset) must not earn the
          // destructive new-session advice: reactiveCompressionAttempted is
          // per-send, so the next prompt gets a fresh one-shot (#10380).
          //
          // 日本語
          // 補助問い合わせの一時的な 504 や接続リセットでは、新規セッションを案内しません。
          // reactiveCompressionAttempted は送信単位なので、
          // 次のプロンプトでは一回限りの復旧を改めて試せます（#10380）。
          () => {
            vi.spyOn(ChatCompressionService.prototype, 'compress')
              .mockResolvedValueOnce(compressResult(CompressionStatus.NOOP))
              .mockRejectedValueOnce(new Error('504 gateway timeout'));
          },
        ],
        [
          'propagates the original 413 when compaction returns an API failure status',
          'prompt-id-413-compaction-api-failure',
          () => {
            noopThen(
              failed(CompressionStatus.COMPRESSION_FAILED_API_ERROR, 90_000),
            );
          },
        ],
      ])('%s', async (_title, promptId, arrangeCompression) => {
        arrangeCompression();
        failThen([sdkStyle413()]);

        const caught = await sendCaught(promptId);
        expect(caught).toBeInstanceOf(Error);
        expect(caught?.message).not.toMatch(/start a new session/i);
        expect(caught?.message).toMatch(/413/);
        expect(caught?.status).toBe(413);
      });

      it('advises reducing the current request when compaction NOOPs on a 413', async () => {
        // NOOP means no earlier history to compress: the oversize is in the
        // current request, so /clear + retry would fail identically (#10380).
        //
        // 日本語
        // NOOP は圧縮できる以前の履歴がないことを表します。今回のリクエスト自体が大きすぎるため、
        // /clear で履歴を消してから再試行しても、同じ理由で失敗します（#10380）。
        noopThen(compressResult(CompressionStatus.NOOP));
        failThen([sdkStyle413()]);

        const caught = await sendCaught('prompt-id-413-noop-compaction');
        expect(caught).toBeInstanceOf(Error);
        expect(caught?.message).not.toMatch(/start a new session/i);
        expect(caught?.message).not.toMatch(/\/clear/);
        expect(caught?.message).toMatch(/reduce the current request/i);
      });

      it('reports a PreCompact veto during HTTP 413 recovery with existing history', async () => {
        chat.setHistory([
          userText('Earlier question'),
          { role: 'model', parts: [{ text: 'Earlier answer' }] },
        ]);
        const firePreCompactEvent = vi.fn().mockResolvedValue(
          new DefaultHookOutput({
            decision: 'block',
            reason: 'archive pending',
          }),
        );
        const firePostCompactEvent = vi.fn();
        vi.mocked(mockConfig.getHookSystem).mockReturnValue({
          firePreCompactEvent,
          firePostCompactEvent,
        } as unknown as HookSystem);
        const overflow = sdkStyle413();
        failThen([overflow]);

        const caught = await sendCaught('prompt-id-413-precompact-veto');

        expect(firePreCompactEvent).toHaveBeenCalledOnce();
        expect(firePostCompactEvent).not.toHaveBeenCalled();
        expectStreamCalls(1);
        expect(caught).toMatchObject({ status: 413, cause: overflow });
        expect(caught?.message).toContain(
          'Automatic compaction was blocked by a PreCompact hook: archive pending',
        );
        expect(caught?.message).not.toMatch(
          /no earlier conversation history|reduce the current request|start a new session/i,
        );
      });
    });
  });
});

it('pins the reasoning registry route independently of credentials', () => {
  const config = {
    model: 'fixture',
    authType: AuthType.USE_OPENAI,
    baseUrl: 'https://fixture.invalid',
    reasoningRouteBaseUrl: 'https://route-a.invalid',
  };
  expect(llmPreparedProviderPin(config)).not.toBe(
    llmPreparedProviderPin({
      ...config,
      reasoningRouteBaseUrl: 'https://route-b.invalid',
    }),
  );
  expect(llmPreparedProviderPin(config)).toBe(
    llmPreparedProviderPin({ ...config, apiKey: 'rotated' }),
  );
});
