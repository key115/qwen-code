/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockedFunction,
} from 'vitest';
import OpenAI from 'openai';
import { DefaultOpenAICompatibleProvider } from './default.js';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import {
  DEFAULT_TIMEOUT,
  DEFAULT_MAX_RETRIES,
  DISABLED_REQUEST_TIMEOUT_MS,
} from '../constants.js';
import { buildRuntimeFetchOptions } from '../../../utils/runtimeFetchOptions.js';
import type { OpenAIRuntimeFetchOptions } from '../../../utils/runtimeFetchOptions.js';

// 【補足】このファイルの役割: ./default.ts（DefaultOpenAICompatibleProvider）のテスト。
// これは全 OpenAI 互換プロバイダーの基底クラスで、../index.ts の determineProvider() が
// 特定ベンダーに一致しなかった場合に使われる。主な検証対象:
// - getResponseParsingOptions(): 応答 content 中の思考タグの扱い
// - buildHeaders() / buildClient(): User-Agent、customHeaders、タイムアウト・リトライ既定値、
//   分離ルート（isolatedRoute）、セッション ID ヘッダーの注入（../../outbound-session-id.ts）
// - buildRequest(): max_tokens の補完と上限、推論努力度（reasoning effort）の丸めと
//   ワイヤ形式（最上位 reasoning_effort か入れ子 reasoning か）への変換、extra_body のマージ、
//   Qwen3 系での reasoning_content → reasoning のミラー
// 実際の HTTP 通信は行わず、OpenAI SDK のコンストラクター引数や buildRequest() の戻り値を検査する。

// 【補足】OpenAI SDK のクラスをモックし、`new OpenAI(config)` が受け取った config を保持するだけの
// オブジェクトを返すようにする。buildClient() が SDK に渡した設定を toHaveBeenCalledWith で検証するため。
vi.mock('openai', () => ({
  default: vi.fn().mockImplementation((config) => ({
    config,
    chat: {
      completions: {
        create: vi.fn(),
      },
    },
  })),
}));

// 【補足】デバッグロガーのモック。`vi.hoisted()` は vi.mock のファクトリーより先に評価されるよう
// 巻き上げられる（vi.mock 自体がファイル先頭へ巻き上げられるため、通常の const は参照できない）。
// 努力度を丸めたときの警告回数（warn）の検証に使う。
const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));

// 【補足】プロキシ用の fetch オプション生成をモックし、テストごとに戻り値（fetch 関数など）を差し替える。
vi.mock('../../../utils/runtimeFetchOptions.js', () => ({
  buildRuntimeFetchOptions: vi.fn(),
}));

// 【補足】SDK のアシスタントメッセージ型に、非標準の思考フィールド（reasoning_content / reasoning）を
// 交差型 `&` で追加したテスト用の型。
type ReasoningTurn = OpenAI.Chat.ChatCompletionAssistantMessageParam & {
  reasoning_content?: string;
  reasoning?: string;
};

// `{ model, messages: [a 'Hello' user turn], ...extra }`.
// （`{ model, messages: ['Hello' というユーザーターン 1 件], ...extra }` 形式のリクエストを作る）
const hello = (model: string, extra: Record<string, unknown> = {}) =>
  ({
    model,
    messages: [{ role: 'user', content: 'Hello' }],
    ...extra,
  }) as OpenAI.Chat.ChatCompletionCreateParams;

// 【補足】期待される User-Agent。CLI バージョン（モックで 1.0.0）と実行環境の OS・CPU を含む。
const UA = `QwenCode/1.0.0 (${process.platform}; ${process.arch})`;

describe('DefaultOpenAICompatibleProvider', () => {
  const MAX_OUTPUT_TOKENS_ENV = 'QWEN_CODE_MAX_OUTPUT_TOKENS';
  let provider: DefaultOpenAICompatibleProvider;
  let mockContentGeneratorConfig: ContentGeneratorConfig;
  let mockCliConfig: Config;
  let savedMaxOutputTokensEnv: string | undefined;

  // A provider over the shared config plus `extra` fields.
  // 共有設定に `extra` のフィールドを足した設定でプロバイダーを作る。
  const providerWith = (extra: Record<string, unknown>) =>
    new DefaultOpenAICompatibleProvider(
      { ...mockContentGeneratorConfig, ...extra } as ContentGeneratorConfig,
      mockCliConfig,
    );
  // buildRequest(request, 'prompt-id'), with the result readable by key.
  // buildRequest(request, 'prompt-id') を呼び、結果をキー指定（result['x']）で読めるようにする。
  // 【補足】`p = provider` は既定引数。省略時は beforeEach で作った共通プロバイダーを使う。
  const build = (request: unknown, p = provider) =>
    p.buildRequest(
      request as OpenAI.Chat.ChatCompletionCreateParams,
      'prompt-id',
    ) as OpenAI.Chat.ChatCompletionCreateParams & Record<string, unknown>;

  // 【補足】各テスト前の準備:
  // 1. モック呼び出し履歴のクリア
  // 2. 環境変数 QWEN_CODE_MAX_OUTPUT_TOKENS を退避して削除（max_tokens 計算に影響するため）
  // 3. buildRuntimeFetchOptions は既定で undefined（プロキシ無し）を返す
  // 4. 公式 OpenAI + gpt-4 の設定と Config モックでプロバイダーを生成
  beforeEach(() => {
    vi.clearAllMocks();
    savedMaxOutputTokensEnv = process.env[MAX_OUTPUT_TOKENS_ENV];
    delete process.env[MAX_OUTPUT_TOKENS_ENV];
    const mockedBuildRuntimeFetchOptions =
      buildRuntimeFetchOptions as unknown as MockedFunction<
        (sdkType: 'openai', proxyUrl?: string) => OpenAIRuntimeFetchOptions
      >;
    mockedBuildRuntimeFetchOptions.mockReturnValue(undefined);

    mockContentGeneratorConfig = {
      apiKey: 'test-api-key',
      baseUrl: 'https://api.openai.com/v1',
      timeout: 60000,
      maxRetries: 2,
      model: 'gpt-4',
    } as ContentGeneratorConfig;

    mockCliConfig = {
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      getProxy: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('session-1'),
    } as unknown as Config;

    provider = new DefaultOpenAICompatibleProvider(
      mockContentGeneratorConfig,
      mockCliConfig,
    );
  });

  // 【補足】GPT 以外のモデル（末尾 ":batch" 付きのバッチ用ルート名）で明示した max_tokens が
  // そのまま保たれることを検証する。
  it('preserves the explicit output cap on a non-GPT batch route', () => {
    const request = provider.buildRequest(
      {
        model: 'google/gemini-2.5-flash:batch',
        messages: [],
        max_tokens: 65536,
      },
      'test',
    );
    expect(request.max_tokens).toBe(65536);
  });

  // 【補足】各テスト後に環境変数を元の状態に戻し、他のテストへ影響を残さない。
  afterEach(() => {
    if (savedMaxOutputTokensEnv === undefined) {
      delete process.env[MAX_OUTPUT_TOKENS_ENV];
    } else {
      process.env[MAX_OUTPUT_TOKENS_ENV] = savedMaxOutputTokensEnv;
    }
  });

  describe('constructor', () => {
    it('should initialize with provided configs', () => {
      expect(provider).toBeInstanceOf(DefaultOpenAICompatibleProvider);
    });
  });

  // 【補足】応答解析オプション（../responseParsingOptions.ts）をモデル名で切り替えることの検証。
  describe('getResponseParsingOptions', () => {
    // 【補足】一般的なモデルでは content だけに漏れた思考タグの検出（contentOnlyThinkingTagLeaks）のみ有効。
    it('keeps balanced tags visible for generic models', () => {
      expect(provider.getResponseParsingOptions('gpt-4o')).toEqual({
        contentOnlyThinkingTagLeaks: true,
      });
    });

    // 【補足】Qwen3 系では、reasoning_content の後に content 側へ続く <think> タグも思考として解析する。
    it('parses tagged thinking for Qwen3 models', () => {
      expect(provider.getResponseParsingOptions('qwen3.8-max')).toEqual({
        contentOnlyThinkingTagLeaks: true,
        taggedThinkingTagsAfterReasoning: true,
      });
    });
  });

  // 【補足】HTTP ヘッダー生成の検証。
  describe('buildHeaders', () => {
    it('should build headers with User-Agent', () => {
      const headers = provider.buildHeaders();

      expect(headers).toEqual({ 'User-Agent': UA });
    });

    // 【補足】設定の customHeaders は既定ヘッダーに後勝ちでマージされ、User-Agent も上書きできる。
    it('should merge customHeaders with defaults (and allow overrides)', () => {
      const headers = providerWith({
        customHeaders: {
          'X-Custom': '1',
          'User-Agent': 'custom-agent',
        },
      }).buildHeaders();

      expect(headers).toEqual({
        'User-Agent': 'custom-agent',
        'X-Custom': '1',
      });
    });

    // 【補足】CLI バージョンが取得できない場合は "unknown" を埋め込む。
    // `vi.mocked(...)` はモック関数としての型を付けるだけのヘルパー（実行時の変換はしない）。
    it('should handle unknown CLI version', () => {
      vi.mocked(mockCliConfig.getCliVersion).mockReturnValue(undefined);

      const headers = provider.buildHeaders();

      expect(headers).toEqual({
        'User-Agent': `QwenCode/unknown (${process.platform}; ${process.arch})`,
      });
    });
  });

  // 【補足】OpenAI SDK クライアント生成の検証。モック化した OpenAI コンストラクターに
  // 渡された引数を expect.objectContaining（部分一致）で確認する。
  describe('buildClient', () => {
    // 【補足】apiKey / baseURL / timeout / maxRetries / ヘッダー / fetch が設定どおり渡ること。
    // fetch は常にセッション対応のラッパー関数になる（expect.any(Function)）。
    it('should create OpenAI client with correct configuration', () => {
      const client = provider.buildClient();

      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'test-api-key',
          baseURL: 'https://api.openai.com/v1',
          timeout: 60000,
          maxRetries: 2,
          defaultHeaders: { 'User-Agent': UA },
          fetch: expect.any(Function),
        }),
      );

      expect(client).toBeDefined();
    });

    // 【補足】isolatedRoute（分離ルート）では organization / project を null にし、
    // SDK が環境変数などから組織・プロジェクトを暗黙に補わないようにする【推測】。
    // アカウント指定は customHeaders で明示したものだけがヘッダーとして送られる。
    it('uses only explicit OpenAI account headers on an isolated route', () => {
      const customHeaders = {
        'OpenAI-Organization': 'target-organization',
        'OpenAI-Project': 'target-project',
      };
      providerWith({ isolatedRoute: true, customHeaders }).buildClient();

      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          organization: null,
          project: null,
          defaultHeaders: { 'User-Agent': UA, ...customHeaders },
        }),
      );
    });

    // 【補足】buildClient() が SDK に渡す fetch は、プロキシ用の fetch（runtimeFetch）を包んだラッパー。
    // 許可リストにあるゲートウェイ（routify-pub.alibaba-inc.com）宛てには session_id ヘッダーを付け、
    // それ以外（api.openai.com）宛てには何も付けずに元の fetch を呼ぶことを、
    // runtimeFetch.mock.calls（呼び出し引数の記録）で確認する。
    it('installs session ID injection on the runtime fetch', async () => {
      const runtimeFetch = vi.fn(
        async (_input: string | URL | Request, _init?: RequestInit) =>
          new Response(),
      );
      vi.mocked(buildRuntimeFetchOptions).mockReturnValue({
        fetch: runtimeFetch,
      });

      const client = provider.buildClient() as unknown as {
        config: { fetch: typeof fetch };
      };
      await client.config.fetch(
        'https://routify-pub.alibaba-inc.com/protocol/openai/v1',
      );
      await client.config.fetch('https://api.openai.com/v1');

      const routifyHeaders = new Headers(
        runtimeFetch.mock.calls[0][1]?.headers,
      );
      expect(routifyHeaders.get('session_id')).toBe('session-1');
      expect(runtimeFetch.mock.calls[1][1]).toBeUndefined();
    });

    // 【補足】timeout / maxRetries 未設定時は ../constants.ts の既定値を使う。
    it('should use default timeout and maxRetries when not provided', () => {
      mockContentGeneratorConfig.timeout = undefined;
      mockContentGeneratorConfig.maxRetries = undefined;

      provider.buildClient();

      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: 'test-api-key',
          baseURL: 'https://api.openai.com/v1',
          timeout: DEFAULT_TIMEOUT,
          maxRetries: DEFAULT_MAX_RETRIES,
          defaultHeaders: { 'User-Agent': UA },
        }),
      );
    });

    // 【補足】timeout: 0 は「タイムアウト無効」を意味し、SDK には事実上無制限を表す
    // DISABLED_REQUEST_TIMEOUT_MS が渡される（0 をそのまま渡すと即時タイムアウトになりうるため【推測】）。
    it('should disable the timeout when configured to 0', () => {
      mockContentGeneratorConfig.timeout = 0;

      provider.buildClient();

      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          timeout: DISABLED_REQUEST_TIMEOUT_MS,
        }),
      );
    });

    // 【補足】SDK の defaultHeaders に buildHeaders() の結果がそのまま使われること。
    it('should include custom headers from buildHeaders', () => {
      provider.buildClient();

      const expectedHeaders = provider.buildHeaders();
      expect(OpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultHeaders: expectedHeaders,
        }),
      );
    });
  });

  // 【補足】送信リクエスト整形の検証（このファイルの中心）。
  describe('buildRequest', () => {
    // 【補足】一般的なパラメータは変更されず、結果は新しいオブジェクト（toBe で同一参照でない）であること。
    it('should pass through all request parameters unchanged', () => {
      const originalRequest: OpenAI.Chat.ChatCompletionCreateParams = {
        model: 'gpt-4',
        messages: [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: 'Hello!' },
        ],
        temperature: 0.7,
        max_tokens: 1000,
        top_p: 0.9,
        frequency_penalty: 0.1,
        presence_penalty: 0.2,
        stream: false,
      };

      const userPromptId = 'test-prompt-id';
      const result = provider.buildRequest(originalRequest, userPromptId);

      expect(result).toEqual(originalRequest);
      expect(result).not.toBe(originalRequest); // Should be a new object （新しいオブジェクトであるべき）
    });

    it('forwards a parameterless tool without a parameters key', () => {
      // Negative pin for the MiniMax-only scoping in minimax.ts: the default
      // provider must not synthesize a schema for zero-argument tools.
      // converter.ts deliberately omits `parameters` for them (#11431), and
      // the endpoints #10080 was written for (llama.cpp, LM Studio, vLLM)
      // reject the empty-object shape. Assert on the serialized body because
      // a converter-shaped tool carries `parameters: undefined` present,
      // which JSON.stringify drops — matching what actually ships.
      //
      // 日本語
      // minimax.ts の MiniMax 専用スコープに対する否定側の固定テスト: 既定プロバイダーは
      // 引数なしツールにスキーマを合成してはならない。converter.ts は意図的にそれらの
      // `parameters` を省く（#11431）。#10080 が対象としたエンドポイント（llama.cpp, LM Studio, vLLM）は
      // 空オブジェクト形式を拒否するためである。シリアライズ後のボディで検証するのは、
      // コンバーターが作るツールは `parameters: undefined` を（キーとして）持ち、それを
      // JSON.stringify が落とすため — 実際に送信される内容と一致させるためである。
      const result = build({
        model: 'some-model',
        messages: [{ role: 'user', content: 'Hello' }],
        tools: [
          {
            type: 'function',
            function: { name: 'no_args', description: 'd' },
          },
        ],
      });

      expect(JSON.stringify(result.tools)).not.toContain('"parameters"');
    });

    // 【補足】max_tokens の決定ロジック（applyOutputTokenLimit）をケース表で検証する。
    // [テスト名, リクエスト, 期待する max_tokens] の 3 要素タプル。
    // - 既知モデル（gpt-4: 16K、Claude Opus 4.8: 128K）で未設定 → モデル上限
    // - 未知モデルでユーザー指定あり → ユーザー値を尊重 / 未指定 → 既定の 32000
    // - 既知モデルで上限超え → モデル上限に頭打ち / null は未設定扱い
    it.each([
      [
        'should set model max_tokens default when not configured',
        hello('gpt-4'),
        16384,
      ],
      [
        'should set the 128K output default for Claude Opus 4.8',
        hello('vertex/claude-opus-4-8'),
        128_000,
      ],
      // Unknown models (deployment aliases, self-hosted): the user's 100K is
      // kept, since the backend may support larger limits.
      // 未知のモデル（デプロイ別名、セルフホスト）: バックエンドがより大きな上限に対応している
      // 可能性があるため、ユーザーの 100K はそのまま維持される。
      [
        'should respect user max_tokens for unknown models (deployment aliases, self-hosted)',
        hello('unknown-model', { max_tokens: 100000 }),
        100000,
      ],
      [
        'should use default output limit for unknown models when max_tokens not configured',
        hello('custom-deployment-alias'),
        32000,
      ],
      // Known models: 100K exceeds GPT-4's limit and is capped to its 16K.
      // 既知のモデル: 100K は GPT-4 の上限を超えるため、その 16K に頭打ちされる。
      [
        'should cap max_tokens for known models to avoid API errors',
        hello('gpt-4', { max_tokens: 100000 }),
        16384,
      ],
      [
        'should treat null max_tokens as not configured',
        hello('gpt-4', { max_tokens: null }),
        16384,
      ],
    ])('%s', (_title, request, expected) => {
      expect(build(request).max_tokens).toBe(expected);
    });

    // 【補足】環境変数 QWEN_CODE_MAX_OUTPUT_TOKENS が正の整数として解釈できない値
    // （小数・単位付き・文字列）なら無視し、モデル上限（16384）を使う。
    it('should ignore malformed QWEN_CODE_MAX_OUTPUT_TOKENS values', () => {
      const request = hello('gpt-4');

      for (const envValue of ['1.5', '2k', 'abc']) {
        process.env[MAX_OUTPUT_TOKENS_ENV] = envValue;

        const result = provider.buildRequest(request, 'prompt-id');

        expect(result.max_tokens).toBe(16384);
      }
    });

    // 【補足】正しい値（9000）ならモデル上限以下である限りそれを max_tokens に使う。
    it('should respect a valid QWEN_CODE_MAX_OUTPUT_TOKENS value', () => {
      process.env[MAX_OUTPUT_TOKENS_ENV] = '9000';

      expect(build(hello('gpt-4')).max_tokens).toBe(9000);
    });

    // 【補足】temperature / top_p / stop / logit_bias / seed などのサンプリング系パラメータを
    // 一切変更しないこと（上限内の max_tokens 500 も維持）。
    it('should preserve all sampling parameters', () => {
      const originalRequest: OpenAI.Chat.ChatCompletionCreateParams = {
        model: 'gpt-3.5-turbo',
        messages: [{ role: 'user', content: 'Test message' }],
        temperature: 0.5,
        max_tokens: 500,
        top_p: 0.8,
        frequency_penalty: 0.3,
        presence_penalty: 0.4,
        stop: ['END'],
        logit_bias: { '123': 10 },
        user: 'test-user',
        seed: 42,
      };

      const result = provider.buildRequest(originalRequest, 'prompt-id');

      expect(result).toEqual(originalRequest);
      expect(result.temperature).toBe(0.5);
      expect(result.max_tokens).toBe(500);
      expect(result.top_p).toBe(0.8);
      expect(result.frequency_penalty).toBe(0.3);
      expect(result.presence_penalty).toBe(0.4);
      expect(result.stop).toEqual(['END']);
      expect(result.logit_bias).toEqual({ '123': 10 });
      expect(result.user).toBe('test-user');
      expect(result.seed).toBe(42);
    });

    // 【補足】model と messages だけの最小リクエストに max_tokens が補完されること。
    it('should handle minimal request parameters', () => {
      const minimalRequest = hello('gpt-4');

      const result = build(minimalRequest);

      expect(result.model).toBe('gpt-4');
      expect(result.messages).toEqual(minimalRequest.messages);
      expect(result.max_tokens).toBe(16384);
    });

    it('should not inject max_tokens when samplingParams is set without it (e.g. GPT-5 / o-series)', () => {
      // GPT-5 / o-series on Azure reject max_tokens entirely, so samplingParams
      // without max_tokens is an opt-out to honor.
      // Azure 上の GPT-5 / o シリーズは max_tokens 自体を拒否する。そのため max_tokens を含まない
      // samplingParams は「注入しないでほしい」という意思表示（オプトアウト）として尊重する。
      const p = providerWith({
        samplingParams: { max_completion_tokens: 4096 },
      });

      expect(build(hello('gpt-4'), p).max_tokens).toBeUndefined();
    });

    it('should pass samplingParams.max_tokens through verbatim, bypassing the model cap', () => {
      // samplingParams is the source of truth: a max_tokens above the known
      // model's output limit (gpt-4: 16K, normally capped) passes unchanged.
      // samplingParams が唯一の基準: 既知モデルの出力上限（gpt-4: 16K。通常は頭打ちされる）を
      // 超える max_tokens でも、そのまま変更されずに送られる。
      const p = providerWith({ samplingParams: { max_tokens: 100000 } });

      const result = build(hello('gpt-4', { max_tokens: 100000 }), p);

      expect(result.max_tokens).toBe(100000);
    });

    // 【補足】stream: true のリクエストでも stream フラグが保たれ、max_tokens も補完される。
    it('should handle streaming requests', () => {
      const streamingRequest = hello('gpt-4', { stream: true });

      const result = build(streamingRequest);

      expect(result.model).toBe('gpt-4');
      expect(result.messages).toEqual(streamingRequest.messages);
      expect(result.stream).toBe(true);
      expect(result.max_tokens).toBe(16384);
    });

    // 【補足】元のリクエストオブジェクトを書き換えない（max_tokens の補完などは新オブジェクトに対して行う）。
    // 呼び出し元（../pipeline.ts）がリトライ時などに同じリクエストを再利用しても安全にするため【推測】。
    it('should not modify the original request object', () => {
      const originalRequest = hello('gpt-4', { temperature: 0.7 });

      const originalRequestCopy = { ...originalRequest };
      const result = build(originalRequest);

      expect(originalRequest).toEqual(originalRequestCopy);
      expect(result).not.toBe(originalRequest);
    });

    // 【補足】GPT 系（gpt-5.4）での推論努力度の丸めと変換:
    // - 'max' は汎用エンドポイントでは受け付けられないため 'xhigh' に丸める
    // - 受け付け可能な段階はそのまま / 未知の文字列は書き換えずそのまま送る
    // いずれも入れ子の reasoning は削除され、最上位の reasoning_effort（Chat Completions API の形式）になる。
    it.each([
      [
        'clamps a configured max effort to xhigh for a generic endpoint',
        'max',
        'xhigh',
      ],
      ['leaves an accepted effort tier untouched', 'xhigh', 'xhigh'],
      [
        'keeps an unrecognized effort string as-is rather than rewriting it',
        'ludicrous',
        'ludicrous',
      ],
    ])('%s', (_title, effort, expected) => {
      const result = build(hello('gpt-5.4', { reasoning: { effort } }));

      expect(result['reasoning_effort']).toBe(expected);
      expect(result['reasoning']).toBeUndefined();
    });

    // 【補足】プロファイル指定の無い旧形式の推論宣言（efforts: high/max）を持つ GPT 以外のモデルでは、
    // 宣言に無い 'low' でも汎用の丸め規則に従いそのまま入れ子 reasoning として送られる。
    // 【推測】宣言された efforts だけで判定して書き換えてしまわないことの回帰テスト。
    it('preserves generic clamping for a legacy non-GPT declaration', () => {
      mockContentGeneratorConfig.authType =
        'openai' as ContentGeneratorConfig['authType'];
      mockCliConfig.getResolvedModelConfig = vi.fn().mockReturnValue({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['high', 'max'],
            defaultEffort: 'high',
            disableField: 'thinking',
          },
        },
      });
      const request = {
        model: 'legacy-non-gpt',
        messages: [],
        reasoning: { effort: 'low' },
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;
      expect(provider.buildRequest(request, 'prompt-id')).toMatchObject({
        reasoning: { effort: 'low' },
      });
    });

    // 【補足】第三者ゲートウェイ上の deepseek-v4-pro で、ユーザー設定が推論能力と
    // samplingParams.reasoning を宣言している場合、組み込みの DeepSeek 用正規化（medium→high、
    // 最上位 reasoning_effort への変換）を適用せず、宣言どおり入れ子 `reasoning: { effort: 'medium' }` で送る。
    it('preserves a declared static effort against the built-in normalizer on third-party hosts', () => {
      mockContentGeneratorConfig = {
        ...mockContentGeneratorConfig,
        authType: 'openai' as ContentGeneratorConfig['authType'],
        model: 'deepseek-v4-pro',
        baseUrl: 'https://gateway.example.com/v1',
        samplingParams: { reasoning: { effort: 'medium' } },
      } as ContentGeneratorConfig;
      mockCliConfig.getResolvedModelConfig = vi.fn().mockReturnValue({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            disableField: 'reasoning_effort',
          },
        },
      });
      const request = {
        model: 'deepseek-v4-pro',
        messages: [],
        reasoning: { effort: 'medium' },
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;
      const wire = build(request, providerWith({})) as Record<string, unknown>;
      expect(wire['reasoning']).toEqual({ effort: 'medium' });
      expect(wire['reasoning_effort']).toBeUndefined();
    });

    // 【補足】同じ宣言でも DeepSeek 公式ホストなら公式の変換（medium→high、最上位 reasoning_effort）を
    // 維持する。前のテストとの対比で、ホスト名によって変換の有無が切り替わることを確認している。
    it('keeps the official reshape for a declared route on the official host', () => {
      mockContentGeneratorConfig = {
        ...mockContentGeneratorConfig,
        authType: 'openai' as ContentGeneratorConfig['authType'],
        model: 'deepseek-v4-pro',
        baseUrl: 'https://api.deepseek.com/v1',
      } as ContentGeneratorConfig;
      mockCliConfig.getResolvedModelConfig = vi.fn().mockReturnValue({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            disableField: 'reasoning_effort',
          },
        },
      });
      const request = {
        model: 'deepseek-v4-pro',
        messages: [],
        reasoning: { effort: 'medium' },
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;
      const wire = build(request, providerWith({})) as Record<string, unknown>;
      expect(wire['reasoning_effort']).toBe('high');
      expect(wire['reasoning']).toBeUndefined();
    });

    // 【補足】空文字や数値など不正な effort は変換せず、入れ子の reasoning のまま残す。
    // テスト名の `%j` は値を JSON 形式で埋め込む書式指定。
    it.each(['', 42])(
      'does not translate an invalid configured effort %j',
      (effort) => {
        const result = build({
          model: 'gpt-5.4',
          messages: [],
          reasoning: { effort },
        });
        expect(result['reasoning_effort']).toBeUndefined();
        expect(result['reasoning']).toEqual({ effort });
      },
    );

    // 【補足】努力度を丸めたときの警告ログは、同じプロバイダーインスタンスで何度丸めても 1 回だけ出す
    // （effortClampWarned フラグ）。リクエストごとにログが溢れるのを防ぐ。
    it('warns once however many requests the same provider clamps', () => {
      mockDebugLogger.warn.mockClear();
      const req = hello('gpt-5.4', { reasoning: { effort: 'max' } });

      provider.buildRequest(req, 'first');
      provider.buildRequest(req, 'second');

      expect(mockDebugLogger.warn).toHaveBeenCalledTimes(1);
    });

    // 【補足】GPT モデルごとに受け付ける努力度の段階が異なることを検証する [モデル, 入力, 期待値]。
    // 例: gpt-5.1 は xhigh も無いので max→high、gpt-5.6 以降は max をそのまま受け付ける、
    // pro 系は下限があるため low を medium / high に引き上げる。
    // 入力の request.reasoning が変更されていない（イミュータブル）ことも確認する。
    it.each([
      ['gpt-5.1', 'max', 'high'],
      ['gpt-5.1-codex-max', 'max', 'xhigh'],
      ['gpt-5.4', 'max', 'xhigh'],
      ['gpt-5.6-sol', 'max', 'max'],
      ['gpt-6-astra', 'high', 'high'],
      ['gpt-6-astra', 'max', 'max'],
      ['gpt-5-pro', 'low', 'high'],
      ['gpt-5.4-pro', 'low', 'medium'],
    ])(
      'maps %s effort %s to %s without mutating the input',
      (model, effort, expected) => {
        const request = {
          model,
          messages: [{ role: 'user' as const, content: 'Hello' }],
          reasoning: { effort },
        };
        const result = build(request);
        expect(result['reasoning_effort']).toBe(expected);
        expect(result['reasoning']).toBeUndefined();
        expect(request.reasoning).toEqual({ effort });
      },
    );

    // 【補足】extra_body の reasoning_effort が undefined / null / 空文字（実質的に未指定）の場合、
    // 入れ子 reasoning の effort を最上位へ移しつつ、兄弟項目の budget_tokens は reasoning に残す。
    it.each([undefined, null, ''])(
      'preserves a sibling budget with a %s flat override',
      (override) => {
        mockContentGeneratorConfig.extra_body = { reasoning_effort: override };
        const request = {
          model: 'gpt-5.4',
          messages: [],
          reasoning: { effort: 'high', budget_tokens: 42000 },
        };
        const result = build(request);
        expect(result['reasoning_effort']).toBe('high');
        expect(result['reasoning']).toEqual({ budget_tokens: 42000 });
        expect(request.reasoning).toEqual({
          effort: 'high',
          budget_tokens: 42000,
        });
      },
    );

    // 【補足】OpenRouter は入れ子の `reasoning: { effort }` 形式を使うため、最上位への変換はしない
    // （ただし 'max' → 'xhigh' の丸めは行う）。判定は ./openrouter.ts の isOpenRouterHostname()。
    it('keeps the OpenRouter nested reasoning protocol', () => {
      mockContentGeneratorConfig.baseUrl = 'https://openrouter.ai/api/v1';
      const result = build({
        model: 'openai/gpt-5.4',
        messages: [],
        reasoning: { effort: 'max' },
      });
      expect(result['reasoning']).toEqual({ effort: 'xhigh' });
      expect(result['reasoning_effort']).toBeUndefined();
    });

    // 【補足】extra_body で最上位 reasoning_effort が明示されていれば、それが入れ子の effort より優先される。
    it('preserves an explicit flat effort over the configured effort', () => {
      mockContentGeneratorConfig.extra_body = { reasoning_effort: 'low' };
      const result = build({
        model: 'gpt-5.4',
        messages: [],
        reasoning: { effort: 'high' },
      });
      expect(result['reasoning_effort']).toBe('low');
      expect(result['reasoning']).toBeUndefined();
    });

    // 【補足】努力度の上限は設定上のモデル（gpt-4）ではなく、リクエストで実際に送るモデルで判定する。
    // GPT 以外のモデルなので変換はせず、入れ子 reasoning のまま 'xhigh' に丸める。
    it('answers the ceiling for the request model, not the configured one', () => {
      const result = build(
        hello('some-other-model', { reasoning: { effort: 'max' } }),
      );

      expect(result['reasoning']).toEqual({ effort: 'xhigh' });
    });

    it('leaves a samplingParams reasoning object verbatim', () => {
      // Explicit nested reasoning bypasses injection and clamping, unlike
      // unrelated GPT sampling options that retain the configured effort.
      // 明示的な入れ子の reasoning は注入と丸めを経由しない。これは、設定済みの努力度を
      // 保持する無関係な GPT のサンプリングオプションとは異なる扱いである。
      // 【補足】ユーザーが samplingParams で reasoning を指定したら、'max' でもそのまま送る。
      const p = providerWith({
        samplingParams: { reasoning: { effort: 'max' } },
      });

      const result = build(
        hello('gpt-5.4', { reasoning: { effort: 'max' } }),
        p,
      );

      expect(result['reasoning']).toEqual({ effort: 'max' });
    });

    // 【補足】extra_body で reasoning を上書きした場合も、丸めずにそのまま送る（ユーザー指定を最優先）。
    it('lets an extra_body reasoning override ship verbatim', () => {
      const p = providerWith({ extra_body: { reasoning: { effort: 'max' } } });

      const result = build(
        hello('gpt-5.4', { reasoning: { effort: 'max' } }),
        p,
      );

      expect(result['reasoning']).toEqual({ effort: 'max' });
    });

    // 【補足】extra_body の任意のキー（入れ子を含む）がリクエストのトップレベルにマージされる。
    it('should merge extra_body into the request', () => {
      const p = providerWith({
        extra_body: {
          custom_param: 'custom_value',
          nested: { key: 'value' },
        },
      });
      const originalRequest = hello('gpt-4', { temperature: 0.7 });

      const result = build(originalRequest, p);

      expect(result).toEqual({
        ...originalRequest,
        max_tokens: 16384,
        custom_param: 'custom_value',
        nested: { key: 'value' },
      });
    });

    // 【補足】extra_body 未設定時は余計なキーを追加しない。
    it('should not include extra_body when not configured', () => {
      const originalRequest = hello('gpt-4', { temperature: 0.7 });

      const result = build(originalRequest);

      expect(result.model).toBe('gpt-4');
      expect(result.messages).toEqual(originalRequest.messages);
      expect(result.temperature).toBe(0.7);
      expect(result.max_tokens).toBe(16384);
      expect(result).not.toHaveProperty('custom_param');
    });

    // 【補足】Qwen3 系モデルでは、履歴のアシスタントメッセージの reasoning_content を
    // reasoning フィールドにも複製（ミラー）する。Qwen3 のチャットテンプレートが reasoning を
    // 参照する実装（vLLM 等）でも思考履歴が引き継がれるようにするため【推測】。元のリクエストは変更しない。
    it('mirrors reasoning_content into reasoning for Qwen3 assistant history turns without mutating the source request', () => {
      const originalRequest: OpenAI.Chat.ChatCompletionCreateParams = {
        model: 'Qwen/Qwen3.6-35B-A3B',
        messages: [
          { role: 'user', content: 'First turn' },
          {
            role: 'assistant',
            content: 'Visible answer',
            reasoning_content: 'Preserved chain of thought',
          } as ReasoningTurn,
          { role: 'user', content: 'Second turn' },
        ],
      };

      const result = build(originalRequest);
      const assistant = result.messages?.[1] as ReasoningTurn;

      expect(assistant.reasoning_content).toBe('Preserved chain of thought');
      expect(assistant.reasoning).toBe('Preserved chain of thought');
      expect(
        (originalRequest.messages[1] as ReasoningTurn).reasoning,
      ).toBeUndefined();
    });

    // 【補足】既に reasoning がある場合はミラーで上書きしない。
    it('does not overwrite an explicit reasoning field on Qwen3 assistant history turns', () => {
      const result = build({
        model: 'Qwen3-32B',
        messages: [
          {
            role: 'assistant',
            content: 'Visible answer',
            reasoning_content: 'Legacy reasoning field',
            reasoning: 'Canonical reasoning field',
          },
        ],
      });
      const assistant = result.messages?.[0] as ReasoningTurn;

      expect(assistant.reasoning).toBe('Canonical reasoning field');
      expect(assistant.reasoning_content).toBe('Legacy reasoning field');
    });

    // 【補足】Qwen3 以外のモデル（gpt-4o）ではミラーしない。
    it('does not mirror reasoning_content for non-Qwen3 OpenAI-compatible models', () => {
      const result = build({
        model: 'gpt-4o',
        messages: [
          {
            role: 'assistant',
            content: 'Visible answer',
            reasoning_content: 'Preserved chain of thought',
          },
        ],
      });
      const assistant = result.messages?.[0] as ReasoningTurn;

      expect(assistant.reasoning_content).toBe('Preserved chain of thought');
      expect(assistant.reasoning).toBeUndefined();
    });
  });
});
