/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type OpenAI from 'openai';
import type { GenerateContentParameters } from '@google/genai';
import { GenerateContentResponse } from '@google/genai';
import type { ErrorHandler, PipelineConfig } from './types.js';
import { ContentGenerationPipeline } from './pipeline.js';
import { OpenAIContentConverter } from './converter.js';
import type { Config } from '../../config/config.js';
import type { AuthType, ContentGeneratorConfig } from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';
import { drain } from '../../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: ./pipeline.ts の invalidateOmniOssCacheOnError の検証。
// Omni（マルチモーダル）機能では、ローカルのメディアを DashScope にアップロードして得た一時 URL（oss://）を
// OmniUploadCache（../../omni/upload-cache.ts）にキャッシュして再利用する。
// プロバイダーが「メディアを取得できない」系のエラーを返したら、そのリクエストに含まれる oss:// URL の
// キャッシュを無効化し、次回は再アップロードさせる。非ストリーム（execute）とストリーム（executeStream）の
// 両経路、および無効化してはいけないケース（429、"oss" を含むだけの文言、oss URL 無し、Omni 無効）を確認する。

// 【補足】vi.hoisted で作ったモック関数は vi.mock の巻き上げ（hoist）より前に初期化されるため、
// 下の vi.mock ファクトリ内から参照できる（AGENTS.md の「vi.hoisted() を使う」規約どおり）。
const mockInvalidateByUrl = vi.hoisted(() => vi.fn());
const mockUploadCacheCtor = vi.hoisted(() => vi.fn());
const mockObjectStoreCtor = vi.hoisted(() => vi.fn());

vi.mock('openai');
// 【補足】コンバーターは部分モック: 変換メソッドはテストごとに戻り値を指定するスタブにし、
// 判定関数 corroborateTruncationFromCompletionTokens だけ本物（importOriginal で取得）を残す。
vi.mock('./converter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./converter.js')>();
  return {
    // `settleParkedTruncationOverride` calls this directly, so a stub-only
    // factory turns the first parked-override case added here into a
    // mock-plumbing failure that reads as a converter bug. Keep it real, as
    // pipeline.test.ts does.
    // `settleParkedTruncationOverride` はこれを直接呼ぶので、スタブだけのファクトリにすると、
    // ここに保留上書き（parked-override）のケースを初めて追加したときに、コンバーターのバグに見える
    // モックの配線ミスによる失敗になってしまう。pipeline.test.ts と同様に本物のままにしておく。
    corroborateTruncationFromCompletionTokens:
      actual.corroborateTruncationFromCompletionTokens,
    OpenAIContentConverter: {
      convertLlmRequestToOpenAI: vi.fn(),
      convertOpenAIResponseToGemini: vi.fn(),
      convertOpenAIChunkToLlm: vi.fn(),
      convertGeminiToolsToOpenAI: vi.fn(),
    },
  };
});
vi.mock('../../telemetry/loggers.js', () => ({
  logProtocolTagSanitized: vi.fn(),
}));
vi.mock('../../telemetry/gen-ai-request.js', () => ({
  reportOpenAiRequest: vi.fn(),
  reportOpenAiResponse: vi.fn(),
  reportOpenAiChunk: vi.fn(),
}));
// 【補足】OmniUploadCache と OmniObjectStore を偽クラスに差し替え、コンストラクター引数と
// invalidateByUrl の呼び出しを記録する。実装側はこれらを動的 import（await import(...)）で読むが、
// vi.mock は動的 import にも効く。実ファイルシステムには触れない。
vi.mock('../../omni/upload-cache.js', () => ({
  OmniUploadCache: class {
    constructor(...args: unknown[]) {
      mockUploadCacheCtor(...args);
    }

    invalidateByUrl = mockInvalidateByUrl;
  },
}));
vi.mock('../../omni/storage.js', () => ({
  OmniObjectStore: class {
    constructor(...args: unknown[]) {
      mockObjectStoreCtor(...args);
    }

    getOmniRootDir() {
      return '/tmp/omni-root';
    }
  },
}));

describe('ContentGenerationPipeline omni oss cache invalidation', () => {
  let pipeline: ContentGenerationPipeline;
  let mockConfig: PipelineConfig;
  let mockProvider: OpenAICompatibleProvider;
  let mockClient: OpenAI;
  let mockConverter: typeof OpenAIContentConverter;
  let mockErrorHandler: ErrorHandler;
  let mockContentGeneratorConfig: ContentGeneratorConfig;
  let mockCliConfig: Config;

  const request: GenerateContentParameters = {
    model: 'test-model',
    contents: [{ parts: [{ text: 'Describe the media' }], role: 'user' }],
  };
  const userPromptId = 'omni-prompt-id';

  /** Messages carrying oss:// media in all three OpenAI part shapes. （OpenAI の 3 種類のパート形式すべてで oss:// メディアを含むメッセージ。） */
  // 【補足】image_url.url、video_url.url、input_audio.data の 3 箇所が無効化対象 URL の収集元になる。
  const ossMediaMessages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Describe the media' },
        { type: 'image_url', image_url: { url: 'oss://bucket/image.png' } },
        { type: 'video_url', video_url: { url: 'oss://bucket/video.mp4' } },
        {
          type: 'input_audio',
          input_audio: { data: 'oss://bucket/audio.wav', format: 'wav' },
        },
      ],
    },
  ] as unknown as OpenAI.Chat.ChatCompletionMessageParam[];

  // 【補足】https URL と data: URL（base64 埋め込み）だけを含み、oss:// URL を含まないメッセージ。
  const nonOssMediaMessages = [
    {
      role: 'user',
      content: [
        {
          type: 'image_url',
          image_url: { url: 'https://example.com/image.png' },
        },
        {
          type: 'input_audio',
          input_audio: { data: 'data:audio/wav;base64,AAAA', format: 'wav' },
        },
      ],
    },
  ] as unknown as OpenAI.Chat.ChatCompletionMessageParam[];

  // 【補足】実装が参照する Config のメソッド（isOmniEnabled と storage.getQwenDir）だけを持つ偽の Config。
  const createCliConfig = (omniEnabled: boolean) =>
    ({
      isOmniEnabled: () => omniEnabled,
      storage: { getQwenDir: () => '/tmp/qwen' },
    }) as unknown as Config;

  /** Converts to `messages`, fails `create` with `error`, and expects `execute` to reject with `message`. （変換結果を `messages` にし、`create` を `error` で失敗させ、`execute` が `message` で reject されることを期待する。） */
  async function expectExecuteRejects(
    error: Error,
    message: string,
    messages = ossMediaMessages,
  ) {
    (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue(messages);
    (mockClient.chat.completions.create as Mock).mockRejectedValue(error);
    await expect(pipeline.execute(request, userPromptId)).rejects.toThrow(
      message,
    );
  }

  /** Converts to oss media messages, serves `stream`, and expects draining it to reject with `message`. （変換結果を oss メディアのメッセージにし、`stream` を返させ、それを読み切ると `message` で reject されることを期待する。） */
  // 【補足】ストリームの場合 executeStream 自体は成功し、エラーはジェネレーターを読み進めた（drain）時点で
  // 発生する。そのため reject の検証は drain(generator) に対して行う。
  async function expectStreamRejects(stream: object, message: string) {
    (mockConverter.convertLlmRequestToOpenAI as Mock).mockReturnValue(
      ossMediaMessages,
    );
    (mockClient.chat.completions.create as Mock).mockResolvedValue(stream);
    const generator = await pipeline.executeStream(request, userPromptId);
    await expect(drain(generator)).rejects.toThrow(message);
  }

  beforeEach(() => {
    vi.clearAllMocks();

    mockClient = {
      chat: { completions: { create: vi.fn() } },
    } as unknown as OpenAI;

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

    mockCliConfig = createCliConfig(true);

    mockContentGeneratorConfig = {
      model: 'test-model',
      authType: 'openai' as AuthType,
    } as ContentGeneratorConfig;

    mockConfig = {
      cliConfig: mockCliConfig,
      provider: mockProvider,
      contentGeneratorConfig: mockContentGeneratorConfig,
      errorHandler: mockErrorHandler,
    };

    pipeline = new ContentGenerationPipeline(mockConfig);
  });

  // 【補足】非ストリームのリクエストが「メディアのダウンロード失敗」系のエラー（oss:// を含まなくても
  // "download" と "media/resource" を含めば該当）で失敗したとき、3 種類のパートにある 3 つの oss:// URL が
  // それぞれ無効化されることを検証する。
  it('invalidates each distinct oss:// URL when a non-streaming request fails with a media download error', async () => {
    await expectExecuteRejects(
      new Error('Download the media resource timed out'),
      'Download the media resource timed out',
    );

    expect(mockInvalidateByUrl).toHaveBeenCalledTimes(3);
    expect(mockInvalidateByUrl).toHaveBeenCalledWith('oss://bucket/image.png');
    expect(mockInvalidateByUrl).toHaveBeenCalledWith('oss://bucket/video.mp4');
    expect(mockInvalidateByUrl).toHaveBeenCalledWith('oss://bucket/audio.wav');
    // The cache is constructed without a scope: invalidation scans all
    // entries by URL.
    // キャッシュはスコープ指定なしで生成される: 無効化は URL をキーに全エントリを走査する。
    expect(mockUploadCacheCtor).toHaveBeenCalledWith('/tmp/omni-root');
  });

  // 【補足】ストリームが 1 チャンク返した後、oss:// URL を名指しするエラーで途中失敗した場合も無効化されることを
  // 検証する（HTTP 200 で接続確立後に発生するエラーの経路）。無効化されるのはエラー文中の URL だけでなく、
  // リクエスト中の oss:// URL すべて（3 件）である点に注意。
  it('invalidates when the stream fails mid-iteration with an oss-naming error', async () => {
    const emptyResponse = new GenerateContentResponse();
    (mockConverter.convertOpenAIChunkToLlm as Mock).mockReturnValue(
      emptyResponse,
    );
    const stream = {
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'chunk-1',
          choices: [{ delta: { content: 'partial' }, finish_reason: null }],
        } as OpenAI.Chat.ChatCompletionChunk;
        throw new Error(
          'Failed to resolve oss://bucket/image.png: resource not found',
        );
      },
    };

    await expectStreamRejects(
      stream,
      'Failed to resolve oss://bucket/image.png',
    );
    expect(mockInvalidateByUrl).toHaveBeenCalledTimes(3);
    expect(mockInvalidateByUrl).toHaveBeenCalledWith('oss://bucket/image.png');
  });

  // 【補足】DashScope 方式の finish_reason 'error_finish' チャンク（delta.content にエラーメッセージ）で
  // メディア取得失敗が報告された場合も、StreamContentError として扱われ無効化されることを検証する。
  it('invalidates when the stream reports an error_finish chunk naming the oss media', async () => {
    const stream = {
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'chunk-1',
          choices: [
            {
              delta: { content: 'Download the media resource timed out' },
              finish_reason: 'error_finish',
            },
          ],
        } as unknown as OpenAI.Chat.ChatCompletionChunk;
      },
    };

    await expectStreamRejects(stream, 'Download the media resource timed out');
    expect(mockInvalidateByUrl).toHaveBeenCalledTimes(3);
  });

  // 【補足】レート制限（status 429）はメディアの健全性と無関係なので、メッセージに oss:// を含んでいても
  // 無効化しないことを検証する。キャッシュを無駄に破棄すると再アップロードが発生し、負荷がさらに増えるため。
  it('does not invalidate on 429/RESOURCE_EXHAUSTED even with oss media present', async () => {
    await expectExecuteRejects(
      Object.assign(
        new Error('RESOURCE_EXHAUSTED: quota exceeded for oss:// media'),
        { status: 429 },
      ),
      'RESOURCE_EXHAUSTED',
    );
    expect(mockInvalidateByUrl).not.toHaveBeenCalled();
  });

  // 【補足】"connection loss" のように単語の一部として "oss" を含むだけのエラーでは無効化しないことを検証する
  // （実装は単語ではなく "oss://" スキーム全体で照合する）。
  it('does not invalidate when the error merely contains the letters "oss" without the scheme', async () => {
    await expectExecuteRejects(
      new Error('connection loss detected'),
      'connection loss detected',
    );
    expect(mockInvalidateByUrl).not.toHaveBeenCalled();
  });

  // 【補足】エラー文に oss:// URL があっても、送ったリクエスト自体に oss:// URL が無ければ無効化対象が
  // 集まらず、何もしないことを検証する。
  it('does not invalidate when the request carries no oss:// URLs', async () => {
    await expectExecuteRejects(
      new Error('Failed to resolve oss://bucket/other.png'),
      'Failed to resolve',
      nonOssMediaMessages,
    );
    expect(mockInvalidateByUrl).not.toHaveBeenCalled();
  });

  // 【補足】Omni 機能が無効（isOmniEnabled() が false）のときは、条件を満たすエラーでも無効化処理全体を
  // スキップすることを検証する。このためだけに Omni 無効の Config でパイプラインを作り直している。
  it('does not invalidate when omni is disabled', async () => {
    mockCliConfig = createCliConfig(false);
    pipeline = new ContentGenerationPipeline({
      ...mockConfig,
      cliConfig: mockCliConfig,
    });

    await expectExecuteRejects(
      new Error('Download the media resource timed out'),
      'Download the media resource timed out',
    );
    expect(mockInvalidateByUrl).not.toHaveBeenCalled();
  });
});
