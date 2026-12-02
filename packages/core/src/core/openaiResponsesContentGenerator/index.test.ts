/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./index.ts（OpenAIResponsesContentGenerator: OpenAI Responses API を使う
// ContentGenerator 実装）のテスト。生成処理（generateContent / generateContentStream）は
// ResponsesPipeline（./responses-pipeline.ts）をモック化して「正しく委譲されるか」だけを確認し、
// embedContent は OpenAI SDK をモック化して、モデル選択・テキスト抽出・エラー処理・SDK クライアントの
// 設定（baseURL / timeout / maxRetries / API キー / カスタムヘッダー）を検証する。
// 本番での生成元: core/contentGenerator.ts が動的 import で createOpenAIResponsesContentGenerator() を呼ぶ。
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

// 【補足】パイプラインのメソッドを差し替えるモック関数。vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）
// られるが、ファクトリ内の参照はモジュール読み込み時に評価されるため、ここで宣言した変数を使える。
const mockExecute = vi.fn();
const mockExecuteStream = vi.fn();
const mockConnectStream = vi.fn();
vi.mock('./responses-pipeline.js', async (importOriginal) => {
  // Keep the module's real exports (normalizeOpenAiWireBaseUrl drives the
  // embeddings baseURL below); only the pipeline class is stubbed.
  // モジュールの本物のエクスポートは残す（normalizeOpenAiWireBaseUrl が下の embeddings の
  // baseURL を決める）。差し替えるのはパイプラインクラスだけ。
  const actual =
    await importOriginal<typeof import('./responses-pipeline.js')>();
  return {
    ...actual,
    ResponsesPipeline: vi.fn().mockImplementation(() => ({
      execute: mockExecute,
      executeStream: mockExecuteStream,
      connectStream: mockConnectStream,
    })),
  };
});

// 【補足】openai SDK の既定エクスポート（OpenAI クラス）を、embeddings.create だけを持つオブジェクトを返す
// モックに置き換える。mockOpenAIConstructor の呼び出し引数で SDK クライアント設定を検証する。
const mockEmbeddingsCreate = vi.fn();
const mockOpenAIConstructor = vi.fn();
vi.mock('openai', () => ({
  default: mockOpenAIConstructor.mockImplementation(() => ({
    embeddings: { create: mockEmbeddingsCreate },
  })),
}));

// embedContent's client is built with buildRuntimeFetchOptions' pinned
// fetch. Handing back a spy keeps the base fetch the session-aware wrapper
// delegates to observable without a live network call.
//
// 日本語
// embedContent のクライアントは buildRuntimeFetchOptions が固定した fetch で組み立てられる。
// ここでスパイを返すことで、セッション対応ラッパー（session-aware wrapper）が委譲する元の fetch を、
// 実際のネットワーク呼び出し無しで観測できるようにする。
// 【補足】vi.hoisted() は vi.mock と同じく先頭へ巻き上げられるため、vi.mock のファクトリから安全に参照できる。
const { embedBaseFetchMock } = vi.hoisted(() => ({
  embedBaseFetchMock: vi.fn(),
}));
vi.mock('../../utils/runtimeFetchOptions.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/runtimeFetchOptions.js')>();
  return {
    ...actual,
    buildRuntimeFetchOptions: () => ({ fetch: embedBaseFetchMock }),
  };
});

import {
  OpenAIResponsesContentGenerator,
  createOpenAIResponsesContentGenerator,
} from './index.js';
import type { Config } from '../../config/config.js';
import type { ContentGeneratorConfig } from '../contentGenerator.js';
import type { ContentListUnion } from '@google/genai';
import { GenerateContentResponse } from '@google/genai';
import { preloadRuntimeFetchModule } from '../../utils/runtimeFetchOptions.js';
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT,
  DISABLED_REQUEST_TIMEOUT_MS,
} from '../openaiContentGenerator/constants.js';
import { streamOf, userText } from '../../test-utils/model-fixtures.js';

// 【補足】テスト用の最小 Config。sessionId と、動的ヘッダー値（${session_id} などのプレースホルダー展開）を
// 許可するかどうかの同意フラグを引数で切り替えられる。
function makeCliConfig(
  sessionId = '',
  allowDynamicHeaderValues = false,
): Config {
  return {
    getProxy: () => undefined,
    // The session-aware fetch this generator installs resolves
    // customHeaders placeholders and the first-party session_id header from
    // live Config state; the consent gate defaults to off, as in production.
    // このジェネレーターが組み込むセッション対応 fetch は、customHeaders のプレースホルダーと
    // ファーストパーティの session_id ヘッダーを、その時点の Config 状態から解決する。
    // 同意ゲートは本番と同じく既定でオフ。
    getSessionId: () => sessionId,
    getOutboundAllowDynamicHeaderValues: () => allowDynamicHeaderValues,
  } as unknown as Config;
}

function makeGeneratorConfig(
  overrides: Partial<ContentGeneratorConfig> = {},
): ContentGeneratorConfig {
  return {
    model: 'gpt-5',
    apiKey: 'test-key',
    ...overrides,
  } as ContentGeneratorConfig;
}

describe('OpenAIResponsesContentGenerator', () => {
  let generator: OpenAIResponsesContentGenerator;

  beforeAll(async () => {
    // embedContent's client builds runtime fetch options, which lazy-loads
    // undici; production always calls this via createContentGenerator before
    // constructing any generator.
    // embedContent のクライアントは実行時 fetch オプションを組み立て、その際に undici を遅延読み込みする。
    // 本番では、どのジェネレーターを作るよりも前に createContentGenerator 経由で必ずこれが呼ばれる。
    await preloadRuntimeFetchModule();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    generator = new OpenAIResponsesContentGenerator(
      makeGeneratorConfig(),
      makeCliConfig(),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  type Req = Parameters<typeof generator.generateContent>[0];
  // generateContent delegates to the pipeline's execute, generateContentStream
  // to its connectStream; both forward the prompt id and abort signal.
  // generateContent はパイプラインの execute に、generateContentStream は connectStream に委譲する。
  // どちらもプロンプト ID と中断シグナル（AbortSignal）を転送する。
  // 【補足】viaExecute / viaStream は「どのモックに委譲されるか・どう呼ぶか・戻り値をどう作るか」を
  // まとめた表で、下の it.each で両経路を同じテスト本体で検証するために使う。
  // Parameters<typeof fn>[0] は関数の第 1 引数の型を取り出す型演算。
  const viaExecute = {
    pipe: mockExecute,
    call: (req: Req) => generator.generateContent(req, 'prompt-1'),
    make: () => new GenerateContentResponse(),
  };
  const viaStream = {
    pipe: mockConnectStream,
    call: (req: Req) => generator.generateContentStream(req, 'prompt-1'),
    make: () => streamOf(new GenerateContentResponse()),
  };

  it.each([
    ['generateContent', viaExecute],
    ['generateContentStream', viaStream],
  ])('delegates %s to the pipeline', async (_, path) => {
    const expected = path.make();
    path.pipe.mockResolvedValue(expected);
    const result = await path.call({ model: 'gpt-5', contents: [] });
    expect(result).toBe(expected);
    expect(path.pipe).toHaveBeenCalledWith(
      { model: 'gpt-5', contents: [] },
      'prompt-1',
      undefined,
    );
  });

  // 【補足】ストリームの初回接続（connectStream）が失敗した場合、エラーがそのまま呼び出し元に伝わること。
  // リトライ層（retry.ts 等）はこの例外の status を見て再試行を判断するため、握りつぶしてはならない。
  it('rejects generateContentStream when the initial connection fails', async () => {
    mockConnectStream.mockRejectedValue(
      Object.assign(new Error('Responses API error 500'), { status: 500 }),
    );

    await expect(
      viaStream.call({ model: 'gpt-5', contents: [] }),
    ).rejects.toThrow('Responses API error 500');
  });

  it.each([
    ['', viaExecute],
    [' stream', viaStream],
  ])(
    'forwards a real abortSignal from request.config to the pipeline%s',
    async (_, path) => {
      path.pipe.mockResolvedValue(path.make());
      const { signal } = new AbortController();
      await path.call({
        model: 'gpt-5',
        contents: [],
        config: { abortSignal: signal },
      });
      expect(path.pipe).toHaveBeenCalledWith(
        expect.anything(),
        'prompt-1',
        signal,
      );
    },
  );

  // 【補足】request.config.abortSignal が null の場合は undefined に正規化して渡す（【推測】下流の fetch/SDK が null ではなく undefined を「シグナル無し」として期待するため）。
  it.each([
    ['', viaExecute],
    [' stream', viaStream],
  ])(
    'normalizes a null abortSignal to undefined for the pipeline%s',
    async (_, path) => {
      path.pipe.mockResolvedValue(path.make());
      await path.call({
        model: 'gpt-5',
        contents: [],
        config: { abortSignal: null },
      } as unknown as Req);
      expect(path.pipe).toHaveBeenCalledWith(
        expect.anything(),
        'prompt-1',
        undefined,
      );
    },
  );

  // 【補足】埋め込み（embedding）API のテスト群。embedContent は Responses API ではなく OpenAI SDK の
  // embeddings.create を直接使うため、その SDK クライアントの構築設定もここで確認する。
  describe('embedContent', () => {
    const embedHi = (gen = generator) =>
      gen.embedContent({
        model: 'text-embedding-ada-002',
        contents: [userText('hi')],
      });

    /** Embeds 'hi' through a fresh generator built from `config`. （`config` から新しく作ったジェネレーターで 'hi' を埋め込む） */
    function embedWith(config: ContentGeneratorConfig, cli = makeCliConfig()) {
      mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.1] }] });
      return embedHi(new OpenAIResponsesContentGenerator(config, cli));
    }

    it('extracts text from an array of Content and embeds it', async () => {
      mockEmbeddingsCreate.mockResolvedValue({
        data: [{ embedding: [0.1, 0.2] }],
      });
      const result = await generator.embedContent({
        model: 'text-embedding-ada-002',
        contents: [userText('hello world')],
      });
      // `generator` uses model 'gpt-5', which lacks 'embed': covers the
      // fallback branch of `model.includes('embed') ? model :
      // 'text-embedding-ada-002'`, previously untested by any embedContent
      // assertion.
      // `generator` のモデルは 'gpt-5' で 'embed' を含まない。そのため
      // `model.includes('embed') ? model : 'text-embedding-ada-002'` のフォールバック側の分岐を
      // カバーする（以前はどの embedContent のアサーションでも未検証だった）。
      expect(mockEmbeddingsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          input: 'hello world',
          model: 'text-embedding-ada-002',
        }),
      );
      expect(result).toEqual({ embeddings: [{ values: [0.1, 0.2] }] });
    });

    // 【補足】設定上のモデル名に embed が含まれれば、リクエストのモデル名ではなく設定のモデルを使う。
    it('uses the configured model when it contains "embed"', async () => {
      mockEmbeddingsCreate.mockResolvedValue({
        data: [{ embedding: [0.1] }],
      });
      await new OpenAIResponsesContentGenerator(
        makeGeneratorConfig({ model: 'text-embedding-3-small' }),
        makeCliConfig(),
      ).embedContent({
        model: 'request-model-that-does-not-embed',
        contents: [userText('hello world')],
      });
      expect(mockEmbeddingsCreate).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'text-embedding-3-small' }),
      );
    });

    // 【補足】contents の様々な形（単一 Content、文字列配列、素の文字列）から埋め込み対象テキストを取り出せるか。
    it.each<[string, ContentListUnion, string]>([
      [
        'extracts text from a single non-array Content',
        userText('solo'),
        'solo',
      ],
      [
        'joins an array of string contents for embedding',
        ['first text', 'second text'],
        'first text second text',
      ],
      [
        'extracts a plain string content directly',
        'plain string',
        'plain string',
      ],
    ])('%s', async (_, contents, input) => {
      mockEmbeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.3] }] });
      await generator.embedContent({
        model: 'text-embedding-ada-002',
        contents,
      });
      expect(mockEmbeddingsCreate).toHaveBeenCalledWith(
        expect.objectContaining({ input }),
      );
    });

    it('throws when the embeddings API returns an empty data array', async () => {
      mockEmbeddingsCreate.mockResolvedValue({ data: [] });
      await expect(embedHi()).rejects.toThrow(/Embedding error/);
    });

    it('wraps and rethrows on API failure', async () => {
      mockEmbeddingsCreate.mockRejectedValue(new Error('network down'));
      await expect(embedHi()).rejects.toThrow(/Embedding error: network down/);
    });

    it('redacts proxy credentials from a thrown error message', async () => {
      // The sibling openaiContentGenerator already redacted here; this one
      // leaked a configured proxy's credentials into the surfaced error.
      // 兄弟実装の openaiContentGenerator は既にここで秘匿化していたが、こちらは設定された
      // プロキシの認証情報を、表に出るエラーメッセージへ漏らしていた。
      // 【補足】セキュリティ上の回帰テスト。URL 中の user:secret が <redacted> に置き換わることを確認する。
      mockEmbeddingsCreate.mockRejectedValue(
        new Error('connect ECONNREFUSED http://user:secret@proxy.local:8080'),
      );
      await expect(embedHi()).rejects.toThrow(/<redacted>@proxy\.local:8080/);
    });

    // 【補足】timeout: 0 は「タイムアウト無効」を意味し、SDK には DISABLED_REQUEST_TIMEOUT_MS として渡る。
    // baseUrl 末尾に /v1 が付与されることも確認する。
    it('applies SDK client defaults and configured credentials', async () => {
      await embedWith(
        makeGeneratorConfig({ baseUrl: 'https://api.openai.com/', timeout: 0 }),
      );
      expect(mockOpenAIConstructor).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'test-key',
          baseURL: 'https://api.openai.com/v1',
          timeout: DISABLED_REQUEST_TIMEOUT_MS,
          maxRetries: DEFAULT_MAX_RETRIES,
        }),
      );
    });

    it('applies the repository default timeout when none is configured', async () => {
      await embedWith(makeGeneratorConfig());
      expect(mockOpenAIConstructor).toHaveBeenCalledWith(
        expect.objectContaining({
          baseURL: undefined,
          timeout: DEFAULT_TIMEOUT,
        }),
      );
    });

    // 【補足】API キーを直接設定せず、環境変数名（apiKeyEnvKey）で指定した場合にその環境変数から読むこと。
    // vi.stubEnv で設定した環境変数は afterEach の vi.unstubAllEnvs() で元に戻る。
    it('uses apiKeyEnvKey when no direct API key is configured', async () => {
      vi.stubEnv('TEST_EMBED_KEY', 'env-key');
      await embedWith({
        model: 'gpt-5',
        apiKeyEnvKey: 'TEST_EMBED_KEY',
      } as ContentGeneratorConfig);
      expect(mockOpenAIConstructor).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: 'env-key' }),
      );
    });

    it('passes configured maxRetries to the embeddings SDK client', async () => {
      await embedWith(makeGeneratorConfig({ maxRetries: 0 }));
      expect(mockOpenAIConstructor).toHaveBeenCalledWith(
        expect.objectContaining({ maxRetries: 0 }),
      );
    });

    it('applies customHeaders to the embeddings SDK client', async () => {
      // The streaming pipeline applies config.customHeaders to every request;
      // embedContent's own SDK client skipped them, so a header set for
      // streaming (e.g. proxy auth) never reached embedding calls.
      // ストリーミングパイプラインは config.customHeaders をすべてのリクエストに適用するが、
      // embedContent 独自の SDK クライアントはそれを飛ばしていた。そのため、ストリーミング用に設定した
      // ヘッダー（例: プロキシ認証）が埋め込み呼び出しには届いていなかった。
      await embedWith(
        makeGeneratorConfig({ customHeaders: { 'X-Proxy-Auth': 'token' } }),
      );
      expect(mockOpenAIConstructor).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultHeaders: { 'X-Proxy-Auth': 'token' },
        }),
      );
    });

    it('expands a ${session_id} customHeader per request instead of sending the baked-in literal', async () => {
      // Issue #11936: defaultHeaders is fixed at client construction, so a
      // placeholder in it can only be corrected by a per-request fetch
      // wrapper -- the same one the Chat wire installs on its client.
      // Issue #11936: defaultHeaders はクライアント構築時に固定されるため、その中のプレースホルダーは
      // リクエストごとの fetch ラッパーでしか正しく置き換えられない。これは Chat 側の送信経路が
      // 自分のクライアントに組み込んでいるのと同じラッパーである。
      await embedWith(
        makeGeneratorConfig({
          customHeaders: { 'x-opencode-session': '${session_id}' },
        }),
        makeCliConfig('session-embed', true),
      );

      const clientOptions = mockOpenAIConstructor.mock.calls.at(-1)![0] as {
        fetch?: (input: string, init?: RequestInit) => Promise<Response>;
      };
      expect(typeof clientOptions.fetch).toBe('function');

      // What the SDK does with defaultHeaders on every request: hand them to
      // fetch as request headers.
      // SDK がリクエストのたびに defaultHeaders に対して行うこと（リクエストヘッダーとして fetch に渡す）を再現する。
      // 【補足】その結果、元の fetch（embedBaseFetchMock）には展開済みの 'session-embed' が届くはず。
      embedBaseFetchMock.mockResolvedValue(new Response('{}'));
      await clientOptions.fetch!('https://api.openai.com/v1/embeddings', {
        headers: { 'x-opencode-session': '${session_id}' },
      });

      const sent = new Headers(embedBaseFetchMock.mock.calls[0]![1].headers);
      expect(sent.get('x-opencode-session')).toBe('session-embed');
    });

    // 【補足】既に /v1 で終わる baseUrl（末尾スラッシュ有無とも）に /v1 を二重に付けないこと。
    it.each(['https://api.openai.com/v1', 'https://api.openai.com/v1/'])(
      'does not append a second /v1 to %s',
      async (baseUrl) => {
        await embedWith(makeGeneratorConfig({ baseUrl }));
        expect(mockOpenAIConstructor).toHaveBeenCalledWith(
          expect.objectContaining({ baseURL: 'https://api.openai.com/v1' }),
        );
      },
    );
  });

  it('createOpenAIResponsesContentGenerator returns an OpenAIResponsesContentGenerator', () => {
    const created = createOpenAIResponsesContentGenerator(
      makeGeneratorConfig(),
      makeCliConfig(),
    );
    expect(created).toBeInstanceOf(OpenAIResponsesContentGenerator);
  });
});
