/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: anthropicContentGenerator.ts の AnthropicContentGenerator
// （Anthropic Messages API / 互換エンドポイント向けの ContentGenerator 実装）の振る舞いテスト。
// Anthropic SDK（@anthropic-ai/sdk）全体を vi.mock で差し替え、SDK に渡されたコンストラクタ引数
// （認証方式・ヘッダー・タイムアウト・fetch）と messages.create() のリクエスト本文・オプションを
// 観察することで、主に次を検証する:
//   - 接続先（ネイティブ api.anthropic.com / DeepSeek / IdeaLab 系プロキシ等）ごとの識別ヘッダーと認証方式
//   - thinking（拡張思考: manual budget / adaptive）、effort、temperature、max_tokens の組み立て
//   - anthropic-beta ヘッダー（interleaved thinking、effort、プロンプトキャッシュの scope/TTL、block_binding）
//   - プロンプトキャッシュ（cache_control）の付与位置
//   - ストリーミング応答（SSE イベント）から Gemini 形式（GenerateContentResponse）への変換、
//     途中切断・不正なツール呼び出し（MALFORMED_TOOL_CALL）・アイドルタイムアウト等のエラー処理
//   - 中断シグナル（AbortSignal）の扱いとテレメトリ報告
// 本番の生成元は anthropicContentGenerator/index.ts（createContentGenerator 経由）。
// 実際の HTTP 経路（fetch ラップ）の検証は anthropic-transport.test.ts が担当する。
import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import { FinishReason, GenerateContentResponse, Type } from '@google/genai';
import type { ContentGeneratorConfig } from '../contentGenerator.js';
import { isRateLimitError } from '../../utils/rateLimit.js';
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_MAX_LIFETIME_MS,
  DEFAULT_TIMEOUT,
  DISABLED_REQUEST_TIMEOUT_MS,
  QWEN_STREAM_IDLE_TIMEOUT_MS_ENV,
  QWEN_STREAM_MAX_LIFETIME_MS_ENV,
} from '../openaiContentGenerator/constants.js';

// 【補足】テレメトリ（gen-ai-request.js）の報告関数をモックに差し替える。vi.hoisted() で作るのは、
// vi.mock() の工場関数がファイル先頭へ巻き上げられ、通常の const 初期化より先に実行されるため。
const mockReportAnthropicRequest = vi.hoisted(() => vi.fn());
const mockReportAnthropicFollowingRequest = vi.hoisted(() => vi.fn());
const mockReportAnthropicResponse = vi.hoisted(() => vi.fn());
const mockReportAnthropicEvent = vi.hoisted(() => vi.fn());

vi.mock('../../telemetry/gen-ai-request.js', () => ({
  reportAnthropicRequest: mockReportAnthropicRequest,
  reportAnthropicFollowingRequest: mockReportAnthropicFollowingRequest,
  reportAnthropicResponse: mockReportAnthropicResponse,
  reportAnthropicEvent: mockReportAnthropicEvent,
}));

// 【補足】SDK の messages.create(body, options) の引数タプル型。第 2 引数（任意）には
// 中断シグナルとリクエスト単位のヘッダーが入る。
type AnthropicCreateArgs = [
  unknown,
  { signal?: AbortSignal; headers?: Record<string, string> }?,
];

// 【補足】SDK モックの共有状態。コンストラクタに渡されたオプション、直近の create() 引数、
// create() の実装（テストごとに mockResolvedValue 等で差し替える）を保持し、テストから観察・制御する。
const anthropicMockState: {
  constructorOptions?: Record<string, unknown>;
  lastCreateArgs?: AnthropicCreateArgs;
  createImpl: ReturnType<typeof vi.fn>;
} = {
  constructorOptions: undefined,
  lastCreateArgs: undefined,
  createImpl: vi.fn(),
};

// 【補足】Anthropic SDK のデフォルトエクスポート（Anthropic クラス）を偽クラスに置き換える。
// 本番コードの `new Anthropic({...})` はこの AnthropicMock を生成し、引数は anthropicMockState に記録される。
vi.mock('@anthropic-ai/sdk', () => {
  class AnthropicMock {
    messages: { create: (...args: AnthropicCreateArgs) => unknown };

    constructor(options: Record<string, unknown>) {
      anthropicMockState.constructorOptions = options;
      this.messages = {
        create: (...args: AnthropicCreateArgs) => {
          anthropicMockState.lastCreateArgs = args;
          return anthropicMockState.createImpl(...args);
        },
      };
    }
  }

  return {
    default: AnthropicMock,
    __anthropicState: anthropicMockState,
  };
});

// 【補足】sentBody(n) は n 回目の create() 呼び出しで送られたリクエスト本文を取り出すヘルパー。
const anthropicState = anthropicMockState;
const { createImpl } = anthropicMockState;
const sentBody = (call: number) => createImpl.mock.calls[call][0];

// Now import the modules that depend on the mocked modules.
// （ここから、モック済みモジュールに依存するモジュールを import する）
import type { Config } from '../../config/config.js';
import {
  collect,
  content,
  drain,
  fnCall,
  fnResponse,
  modelText,
  streamOf,
  userText,
} from '../../test-utils/model-fixtures.js';

// 【補足】テスト対象は動的 import で読み込む。beforeEach で vi.resetModules() しているため、
// テストごとにモジュールを読み直して、モジュールスコープの状態（キャッシュ等）を持ち越さないようにする。
// `typeof import('...')` は型位置でモジュールの型を参照する TypeScript の構文。
const importGenerator = async (): Promise<{
  AnthropicContentGenerator: typeof import('./anthropicContentGenerator.js').AnthropicContentGenerator;
}> => import('./anthropicContentGenerator.js');

const importConverter = async (): Promise<{
  AnthropicContentConverter: typeof import('./converter.js').AnthropicContentConverter;
}> => import('./converter.js');

// 【補足】接続先 URL・anthropic-beta フラグ名・よく使う期待値の定数。
// NATIVE は Anthropic 本家、DEEPSEEK は DeepSeek の Anthropic 互換 API、PROXY/ROUTIFY は第三者プロキシ。
// *_BETA は anthropic-beta ヘッダーに載る機能フラグ（interleaved thinking、effort、キャッシュ scope、
// 拡張キャッシュ TTL、thinking の block_binding）。BINDING_REJECTION は互換サーバーが
// block_binding を知らずに 400 を返すときの典型的なエラーメッセージ。
// TRUNCATED は途中で切れたツール引数 JSON、MALFORMED は不正なツール呼び出しを表すエラーの期待形。
// NO_THINKING は「リクエストに thinking フィールドが無い」ことを表す非対称マッチャー（asymmetric matcher）。
const NATIVE = 'https://api.anthropic.com';
const DEEPSEEK = 'https://api.deepseek.com/anthropic';
const PROXY = 'https://proxy.example.com';
const ROUTIFY = 'https://proxy.routify.ai/v1';
const THINKING_BETA = 'interleaved-thinking-2025-05-14';
const EFFORT_BETA = 'effort-2025-11-24';
const SCOPE_BETA = 'prompt-caching-scope-2026-01-05';
const TTL_BETA = 'extended-cache-ttl-2025-04-11';
const BINDING_BETA = 'thinking-binding-controls-2026-08-01';
const BINDING_REJECTION =
  'thinking.adaptive.block_binding: Extra inputs are not permitted';
const ADAPTIVE = { type: 'adaptive', display: 'summarized' };
const GLOBAL_CACHE = { type: 'ephemeral', scope: 'global' };
const READ_A = '{"file_path":"a.sql"}';
const PWD = '{"command":"pwd"}';
const TRUNCATED = '{"command":"rm -rf /tmp/scra';
const MALFORMED = { name: 'InvalidStreamError', type: 'MALFORMED_TOOL_CALL' };
const NO_THINKING = expect.not.objectContaining({
  thinking: expect.anything(),
});

// 【補足】SDK に送られたリクエスト本文を検証しやすくするための最小限の型。
// `[key: string]: unknown` はインデックスシグネチャで、列挙していない任意のキーも許す。
type SentRequest = {
  thinking?: unknown;
  system?: unknown;
  tools?: Array<{ cache_control?: unknown }>;
  messages: Array<{
    role: string;
    content: Array<{
      type: string;
      text?: string;
      thinking?: string;
      signature?: string;
      cache_control?: unknown;
    }>;
  }>;
  [key: string]: unknown;
};

// 【補足】hello(): 'Hello' だけを送る最小の Gemini 形式リクエストを作る（extra で上書き可能）。
// reply(): 非ストリーミング応答のモック。status400(): HTTP 400 相当のエラー。
// resetByPeer(): ストリーム途中の接続リセット（ECONNRESET）エラー。
const hello = (extra: object = {}) =>
  ({
    model: 'models/ignored',
    contents: 'Hello',
    ...extra,
  }) as unknown as GenerateContentParameters;
const reply = (model: string, text = 'ok', id = 'msg-1') => ({
  id,
  model,
  content: [{ type: 'text', text }],
});
const status400 = (message: string) =>
  Object.assign(new Error(message), { status: 400 });
const resetByPeer = () =>
  Object.assign(new Error('SSE connection reset by peer'), {
    code: 'ECONNRESET',
  });

// Anthropic SSE event builders.
// Anthropic の SSE（Server-Sent Events）イベントを組み立てるビルダー群。
// 【補足】ストリーミング応答は message_start → content_block_start/delta/stop（ブロックごと）→
// message_delta（stop_reason と使用量）→ message_stop の順で届く。テストではこれらを
// 非同期イテレーターとして createImpl から返し、変換処理を検証する。
type SseEvent = { type: string; [key: string]: unknown };
const blockStart = (index: number, content_block: object): SseEvent => ({
  type: 'content_block_start',
  index,
  content_block,
});
const toolStart = (index: number, id: string, name: string) =>
  blockStart(index, { type: 'tool_use', id, name, input: {} });
const textStart = (index: number) =>
  blockStart(index, { type: 'text', text: '' });
const blockDelta = (index: number, delta: object): SseEvent => ({
  type: 'content_block_delta',
  index,
  delta,
});
const textDelta = (index: number, text: string) =>
  blockDelta(index, { type: 'text_delta', text });
const jsonDelta = (index: number, partial_json: string) =>
  blockDelta(index, { type: 'input_json_delta', partial_json });
const thinkingDelta = (index: number, thinking: string) =>
  blockDelta(index, { type: 'thinking_delta', thinking });
const blockStop = (index: number): SseEvent => ({
  type: 'content_block_stop',
  index,
});
// A closed tool_use block: start, one argument delta, stop.
// 閉じた tool_use ブロック: 開始、引数の差分 1 つ、終了。
const toolBlock = (index: number, id: string, name: string, json: string) => [
  toolStart(index, id, name),
  jsonDelta(index, json),
  blockStop(index),
];
const messageStart = (
  usage: object = { input_tokens: 1 },
  model = 'claude-test',
): SseEvent => ({
  type: 'message_start',
  message: { id: 'msg-1', model, usage },
});
const messageDelta = (
  stop_reason: string,
  output_tokens: number,
  usage: object = {},
  stop_details?: object,
): SseEvent => ({
  type: 'message_delta',
  delta: { stop_reason, ...(stop_details ? { stop_details } : {}) },
  usage: { output_tokens, ...usage },
});
// Yields `events`, then fails with `error`.
// `events` を順に yield し、その後 `error` で失敗する。
// 【補足】ストリーム途中で接続が切れる状況を再現するための非同期ジェネレーター（async function*）。
const throwAfter = (error: unknown, ...events: unknown[]) =>
  (async function* () {
    yield* events;
    throw error;
  })();
// 【補足】変換後のチャンク列から、関数呼び出し・テキスト・最後の finishReason を取り出す集計ヘルパー。
// readCall() は read_file ツール呼び出しの期待値を作る。
const fnCalls = (chunks: GenerateContentResponse[]) =>
  chunks.flatMap((chunk) => chunk.functionCalls ?? []);
const textsOf = (chunks: GenerateContentResponse[]) =>
  chunks
    .flatMap((chunk) => chunk.candidates ?? [])
    .flatMap((candidate) => candidate.content?.parts ?? [])
    .flatMap((part) => (part.text ? [part.text] : []));
const lastFinish = (chunks: GenerateContentResponse[]) =>
  chunks.flatMap((chunk) => chunk.candidates ?? []).at(-1)?.finishReason;
const readCall = (id: string) => ({
  id,
  name: 'read_file',
  args: { file_path: 'a.sql' },
});

// 【補足】AnthropicContentGenerator 全体のテストスイート。
describe('AnthropicContentGenerator', () => {
  const MAX_OUTPUT_TOKENS_ENV = 'QWEN_CODE_MAX_OUTPUT_TOKENS';
  let mockConfig: Config;
  let savedMaxOutputTokensEnv: string | undefined;

  // 【補足】各テストの前にモジュールとモックを初期化し、Config のモックを作り直す。
  // 出力トークン上限を上書きする環境変数 QWEN_CODE_MAX_OUTPUT_TOKENS は退避して削除し、afterEach で復元する。
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    // The constructor builds undici fetch options synchronously; production
    // preloads undici in createContentGenerator, and resetModules() clears it.
    // コンストラクタは undici の fetch オプションを同期的に組み立てる。本番では createContentGenerator で
    // undici を事前読み込み（preload）しているが、resetModules() がそれを消してしまうため、ここで読み込み直す。
    const { preloadRuntimeFetchModule } = await import(
      '../../utils/runtimeFetchOptions.js'
    );
    await preloadRuntimeFetchModule();
    savedMaxOutputTokensEnv = process.env[MAX_OUTPUT_TOKENS_ENV];
    delete process.env[MAX_OUTPUT_TOKENS_ENV];

    createImpl.mockReset();
    anthropicState.lastCreateArgs = undefined;
    anthropicState.constructorOptions = undefined;

    mockConfig = {
      getCliVersion: vi.fn().mockReturnValue('1.2.3'),
      getProxy: vi.fn().mockReturnValue(undefined),
      getTelemetryEnabled: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getStaticSystemPrefix: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
  });

  afterEach(() => {
    if (savedMaxOutputTokensEnv === undefined) {
      delete process.env[MAX_OUTPUT_TOKENS_ENV];
    } else {
      process.env[MAX_OUTPUT_TOKENS_ENV] = savedMaxOutputTokensEnv;
    }
    vi.restoreAllMocks();
  });

  // Config with the defaults most cases share. No baseUrl key unless given:
  // an absent baseUrl is itself a case (the SDK default host).
  // 多くのケースで共通する既定値を持つ設定。baseUrl は指定しない限りキー自体を持たない:
  // baseUrl が無いこと自体が 1 つのケース（SDK の既定ホスト）だから。
  const cfg = (
    overrides: Partial<ContentGeneratorConfig> = {},
  ): ContentGeneratorConfig => ({
    model: 'claude-test',
    apiKey: 'test-key',
    timeout: 10_000,
    maxRetries: 2,
    samplingParams: {},
    schemaCompliance: 'auto',
    ...overrides,
  });
  // 【補足】newGenerator(): 設定からジェネレーターを生成する。defaultHeaders(): SDK コンストラクタに
  // 渡された既定ヘッダーを取り出す。
  const newGenerator = async (config: ContentGeneratorConfig) => {
    const { AnthropicContentGenerator } = await importGenerator();
    return new AnthropicContentGenerator(config, mockConfig);
  };
  const defaultHeaders = () =>
    (anthropicState.constructorOptions?.['defaultHeaders'] ?? {}) as Record<
      string,
      string
    >;
  // Constructs a generator; returns the SDK constructor options and headers.
  // ジェネレーターを構築し、SDK のコンストラクタオプションとヘッダーを返す。
  const construct = async (config: ContentGeneratorConfig) => {
    await newGenerator(config);
    return {
      opts: anthropicState.constructorOptions ?? {},
      headers: defaultHeaders(),
    };
  };
  // 【補足】直近の create() 呼び出しのリクエスト本文と、リクエスト単位のヘッダーを返す。
  const lastCall = () => {
    const [body, options] =
      anthropicState.lastCreateArgs as AnthropicCreateArgs;
    return {
      req: body as SentRequest,
      headers: options?.headers ?? ({} as Record<string, string>),
    };
  };
  // Construct, stub a text reply, send one non-streaming request.
  // 構築し、テキスト応答をスタブして、非ストリーミングのリクエストを 1 回送る。
  const send = async (
    config: ContentGeneratorConfig,
    request: object = {},
    replyModel = config.model,
  ) => {
    const generator = await newGenerator(config);
    createImpl.mockResolvedValue(reply(replyModel));
    await generator.generateContent(hello(request));
    return { ...lastCall(), generator };
  };
  // 【補足】maxCfg(): max_tokens を指定した設定。nativeCfg(): Anthropic 本家向けの設定。
  // openStream(): ストリーミング要求を開始する。declareReasoning(): モデル設定（ModelConfig）の
  // capabilities.reasoning を宣言し、thinking の方式（profile）や effort の選択肢を与える。
  const maxCfg = (
    max_tokens: number,
    overrides: Partial<ContentGeneratorConfig> = {},
  ) => cfg({ samplingParams: { max_tokens }, ...overrides });
  const nativeCfg = (
    model: string,
    overrides: Partial<ContentGeneratorConfig> = {},
  ) => maxCfg(500, { model, baseUrl: NATIVE, ...overrides });
  const openStream = async (config = maxCfg(100), request: object = {}) =>
    (await newGenerator(config)).generateContentStream(hello(request));
  const declareReasoning = (reasoning: object) => {
    mockConfig.getResolvedModelConfig = vi
      .fn()
      .mockReturnValue({ capabilities: { reasoning } });
  };
  type Built = Awaited<ReturnType<typeof construct>>;
  // Proxy identity: claude-cli UA + `x-app`, Bearer authToken, apiKey null.
  // プロキシ向け識別: claude-cli の UA + `x-app`、Bearer の authToken、apiKey は null。
  const expectProxyIdentity = ({ opts, headers }: Built, key = 'test-key') => {
    expect(headers['User-Agent']).toContain('claude-cli/1.2.3');
    expect(headers['x-app']).toBe('cli');
    expect(opts['authToken']).toBe(key);
    expect(opts['apiKey']).toBeNull();
  };
  // Native identity: QwenCode UA, no `x-app`, apiKey auth, authToken null.
  // ネイティブ向け識別: QwenCode の UA、`x-app` なし、apiKey 認証、authToken は null。
  const expectNativeIdentity = ({ opts, headers }: Built, key = 'test-key') => {
    expect(headers['User-Agent']).toContain('QwenCode/1.2.3');
    expect(headers['x-app']).toBeUndefined();
    expect(opts['apiKey']).toBe(key);
    expect(opts['authToken']).toBeNull();
  };
  // The SDK registers a never-removed 'abort' listener on whatever signal it
  // gets, so the caller's signal must only ever reach it via a child.
  // SDK は受け取ったシグナルに、決して外されない 'abort' リスナーを登録する。そのため呼び出し元のシグナルは
  // 必ず子シグナル経由でのみ SDK に渡さなければならない。
  // 【補足】同じ AbortSignal を長時間使い回すとリスナーが蓄積してメモリリーク（MaxListenersExceededWarning）
  // になるため、呼び出し元のシグナルに直接リスナーが付いていないこと、SDK には別の（子の）シグナルが
  // 渡ったことを検証する。
  const expectCallerSignalIsolated = (callerAc: AbortController) => {
    expect(getEventListeners(callerAc.signal, 'abort')).toHaveLength(0);
    const passedSignal = anthropicState.lastCreateArgs?.[1]?.signal;
    expect(passedSignal).toBeDefined();
    expect(passedSignal).not.toBe(callerAc.signal);
  };

  // 【補足】モデル名がエイリアス（company-alias）で既知のモデルと判定できなくても、ModelConfig で
  // 宣言された reasoning profile に従って thinking 形式が決まることを検証する。
  //   - anthropic-manual: { type: 'enabled', budget_tokens }（予算は max_tokens - 1 など）
  //   - anthropic-adaptive: adaptive thinking
  //   - deepseek-anthropic: DeepSeek 用の形式
  // baseUrl が DeepSeek の場合は、profile に関わらず budget_tokens を付けない（下 2 行）。
  // いずれも defaultEffort の 'medium' が output_config.effort に入る。manual の場合は temperature が
  // 1 に固定され（thinking 有効時の API 制約）、max_tokens が小さい（500）要求では thinking を送らない。
  it.each([
    ['anthropic-manual', { type: 'enabled', budget_tokens: 31999 }],
    ['anthropic-adaptive', ADAPTIVE],
    ['deepseek-anthropic', { type: 'enabled', budget_tokens: 32000 }],
    ['deepseek-anthropic', { type: 'enabled' }, DEEPSEEK],
    ['anthropic-manual', { type: 'enabled' }, DEEPSEEK],
  ])(
    'uses %s for an unknown alias with its default effort',
    async (profile, thinking, baseUrl = 'https://example.test') => {
      declareReasoning({
        profile,
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'medium',
      });
      const { req, generator } = await send(
        {
          model: 'company-alias',
          authType: 'anthropic' as ContentGeneratorConfig['authType'],
          apiKey: 'dummy',
          baseUrl,
          samplingParams: { max_tokens: 32000, temperature: 0 },
        },
        { model: 'company-alias', contents: [userText('Hello')] },
      );
      expect(req).toMatchObject({
        thinking,
        output_config: { effort: 'medium' },
      });
      if (profile === 'anthropic-manual') {
        expect(req).toMatchObject({ temperature: 1 });
        await generator.generateContent({
          model: 'company-alias',
          contents: 'Hello',
          config: { maxOutputTokens: 500 },
        });
        expect(lastCall().req).not.toHaveProperty('thinking');
      }
    },
  );

  // 【補足】profile が anthropic-adaptive と宣言されたエイリアスでは、reasoning.budget_tokens が
  // 明示されていても adaptive を優先し、defaultEffort（max）を使う。また最後が model 発話の履歴でも
  // 送信時には最後のメッセージが user になる（Anthropic API の要件）ことも確認する。
  it('uses adaptive for a declared alias even with an explicit manual budget', async () => {
    declareReasoning({
      profile: 'anthropic-adaptive',
      efforts: ['medium', 'max'],
      defaultEffort: 'max',
    });
    const { req } = await send(
      {
        model: 'company-alias',
        authType: 'anthropic' as ContentGeneratorConfig['authType'],
        apiKey: 'dummy',
        reasoning: { budget_tokens: 2048 },
        samplingParams: { max_tokens: 64000 },
      },
      { model: 'company-alias', contents: [modelText('Partial answer')] },
    );
    expect(req).toMatchObject({
      thinking: ADAPTIVE,
      output_config: { effort: 'max' },
    });
    expect(req.messages.at(-1)?.role).toBe('user');
  });

  it('uses claude-cli identity (User-Agent + x-app + Bearer auth) for non-Anthropic baseURLs', async () => {
    // IdeaLab-style proxy path; Bearer `authToken` instead of `x-api-key`
    // avoids dual-header conflicts.
    // IdeaLab 系プロキシの経路。`x-api-key` の代わりに Bearer の `authToken` を使い、2 種類のヘッダーが
    // 衝突するのを避ける。
    const built = await construct(cfg({ baseUrl: 'https://example.invalid' }));
    expectProxyIdentity(built);
    expect(built.headers['User-Agent']).toContain('(external, cli)');
    expect(built.opts['fetch']).toEqual(expect.any(Function));
  });

  // 【補足】SDK に渡す fetch が session_id ヘッダーを注入するラッパーになっていることを検証する。
  // vi.doMock は（巻き上げされない）その場限りのモックで、importOriginal で本物を読み込んだうえで
  // buildRuntimeFetchOptions だけを差し替えている。finally で doUnmock して後続テストに影響させない。
  it('installs session ID injection on the runtime fetch', async () => {
    const runtimeFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(),
    );
    vi.doMock('../../utils/runtimeFetchOptions.js', async (importOriginal) => {
      const actual =
        await importOriginal<
          typeof import('../../utils/runtimeFetchOptions.js')
        >();
      return {
        ...actual,
        buildRuntimeFetchOptions: vi.fn(() => ({ fetch: runtimeFetch })),
      };
    });

    try {
      const route = 'https://routify-pub.alibaba-inc.com/protocol/anthropic';
      const { opts } = await construct(cfg({ baseUrl: route }));
      await (opts['fetch'] as typeof fetch)(`${route}/v1`);
      const headers = new Headers(runtimeFetch.mock.calls[0][1]?.headers);
      expect(headers.get('session_id')).toBe('test-session');
    } finally {
      vi.doUnmock('../../utils/runtimeFetchOptions.js');
    }
  });

  it('uses QwenCode identity + apiKey auth when baseURL is api.anthropic.com', async () => {
    // A truthful QwenCode UA, so usage isn't misattributed to Claude CLI in
    // Anthropic's logs/quotas.
    // 正直な QwenCode の UA を送り、Anthropic のログやクォータで利用が Claude CLI のものと誤って
    // 計上されないようにする。
    const built = await construct(
      cfg({ model: 'claude-opus-4-7', baseUrl: NATIVE }),
    );
    expectNativeIdentity(built);
    expect(built.headers['User-Agent']).not.toContain('claude-cli');
  });

  // 【補足】timeout: 0 は「タイムアウト無効」を意味し、setTimeout の上限値に近い
  // DISABLED_REQUEST_TIMEOUT_MS（約 24.8 日）に変換されることを確認する。
  it('disables the request timeout when configured to 0', async () => {
    const { opts } = await construct(
      cfg({ model: 'claude-opus-4-7', baseUrl: NATIVE, timeout: 0 }),
    );
    expect(opts['timeout']).toBe(DISABLED_REQUEST_TIMEOUT_MS);
  });

  // 【補足】timeout 未設定なら DEFAULT_TIMEOUT（120 秒）を使うことを確認する。
  it('falls back to the default request timeout when unset', async () => {
    const config = cfg({ model: 'claude-opus-4-7', baseUrl: NATIVE });
    delete config.timeout;
    expect((await construct(config)).opts['timeout']).toBe(DEFAULT_TIMEOUT);
  });

  // 【補足】baseUrl から「Anthropic ネイティブか」を判定する isAnthropicNativeBaseUrl() の表形式テスト。
  // ネイティブなら QwenCode 識別 + apiKey、そうでなければ claude-cli 識別 + Bearer になる。
  it.each([
    [
      'treats unset baseURL as Anthropic-native (SDK default targets api.anthropic.com)',
      'claude-opus-4-7',
      undefined,
      true,
    ],
    // Regional/internal Anthropic subdomains share the native contract.
    // 地域別/内部向けの Anthropic サブドメインもネイティブと同じ契約に従う。
    [
      'treats *.anthropic.com subdomains as Anthropic-native',
      'claude-opus-4-7',
      'https://eu.api.anthropic.com',
      true,
    ],
    // The detector's `new URL()` catch branch must not throw.
    // 判定関数の `new URL()` の catch 分岐で例外を投げてはならない。
    [
      'treats malformed baseURL as proxy (URL parse failure falls through to claude-cli identity)',
      'claude-test',
      'not a valid url',
      false,
    ],
    // The gate is a native allow-list, so DeepSeek gets the proxy bundle; if
    // DeepSeek ever rejects Bearer, this surfaces that auth decision.
    // この判定はネイティブの許可リスト（allow-list）方式なので、DeepSeek はプロキシ向けの一式になる。
    // もし DeepSeek が Bearer を拒否するようになれば、このテストがその認証方針を表面化させる。
    [
      'pins DeepSeek anthropic-compatible baseURL onto the proxy auth/identity path',
      'deepseek-v4-pro',
      DEEPSEEK,
      false,
    ],
    // Untrimmed, a pasted URL fails `new URL()` and real api.anthropic.com
    // gets Bearer auth and 401s. Mirrors the env side's trimming.
    // トリムしないと、貼り付けた URL が `new URL()` で失敗し、本物の api.anthropic.com に Bearer 認証が
    // 送られて 401 になる。環境変数側のトリム処理と揃えている。
    [
      'trims whitespace on config.baseUrl before classification',
      'claude-opus-4-7',
      '  https://api.anthropic.com  ',
      true,
    ],
    // Else a DNS-controlling attacker receives real Anthropic credentials via
    // `x-api-key` (mirror of the DeepSeek spoof test).
    // そうしないと、DNS を制御できる攻撃者が `x-api-key` 経由で本物の Anthropic 認証情報を受け取れてしまう
    // （DeepSeek のなりすまし（spoof）テストと対になるもの）。
    [
      'does not match spoofed anthropic.com.evil.com hostnames',
      'claude-test',
      'https://api.anthropic.com.evil.com',
      false,
    ],
  ] as const)('%s', async (_title, model, baseUrl, native) => {
    const built = await construct(
      cfg({ model, ...(baseUrl !== undefined && { baseUrl }) }),
    );
    if (native) expectNativeIdentity(built);
    else expectProxyIdentity(built);
  });

  // Regression for #4020 review: the SDK's env defaults
  // (`apiKey = readEnv('ANTHROPIC_API_KEY') ?? null`) fire only for
  // `undefined`, so without an explicit `apiKey: null` an exported
  // ANTHROPIC_API_KEY reached an IdeaLab proxy as `X-Api-Key` (the resolver
  // preferred it). Pins the explicit null on both branches and the env URL.
  // #4020 のレビューでの回帰テスト: SDK の環境変数による既定値
  // （`apiKey = readEnv('ANTHROPIC_API_KEY') ?? null`）は `undefined` のときにしか発動しないため、
  // 明示的な `apiKey: null` が無いと、export された ANTHROPIC_API_KEY が `X-Api-Key` として IdeaLab プロキシに
  // 届いていた（認証の解決処理がそれを優先したため）。両方の分岐での明示的な null と、環境変数の URL を固定する。
  // 【補足】各テストで process.env を書き換えるので、beforeEach で退避し afterEach で復元している。
  describe('env back-fill suppression and baseURL env resolution', () => {
    const IDEALAB = 'https://idealab.example/anthropic';
    const ENV_KEYS = [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
    ];
    const savedEnv: Record<string, string | undefined> = {};
    beforeEach(() => {
      for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    });
    afterEach(() => {
      for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    });

    it('suppresses ANTHROPIC_API_KEY back-fill on the proxy branch (prevents credential leak)', async () => {
      // A Claude Code shell exports the real key while qwen-code targets an
      // IdeaLab proxy; the explicit `null` keeps the env default from firing.
      // Claude Code を使うシェルでは本物のキーが export されている一方、qwen-code は IdeaLab プロキシを
      // 対象にしている状況。明示的な `null` によって環境変数の既定値が発動しないようにする。
      process.env['ANTHROPIC_API_KEY'] = 'sk-ant-secret-do-not-leak';
      const { opts } = await construct(
        cfg({ apiKey: 'idealab-token', baseUrl: IDEALAB }),
      );
      expect(opts['apiKey']).toBeNull();
      expect(opts['authToken']).toBe('idealab-token');
    });

    it('suppresses ANTHROPIC_AUTH_TOKEN back-fill on the Anthropic-native branch', async () => {
      // Inverse: an env-filled `authToken` could win if the SDK's precedence
      // ever flipped, so our explicit `apiKey` must be the only credential.
      // 逆のケース: SDK の優先順位がいつか逆転すると、環境変数で補完された `authToken` が勝ってしまう
      // 可能性があるため、明示した `apiKey` が唯一の認証情報でなければならない。
      process.env['ANTHROPIC_AUTH_TOKEN'] = 'env-bearer-token';
      const { opts } = await construct(
        cfg({
          model: 'claude-opus-4-7',
          apiKey: 'config-api-key',
          baseUrl: NATIVE,
        }),
      );
      expect(opts['apiKey']).toBe('config-api-key');
      expect(opts['authToken']).toBeNull();
    });

    it('applies proxy identity when ANTHROPIC_BASE_URL env points to a proxy and config.baseUrl is unset', async () => {
      // Pre-fix only `config.baseUrl` was read, so an env-only proxy URL was
      // treated as native: wrong UA and auth. baseUrl is omitted on purpose.
      // 修正前は `config.baseUrl` しか読んでいなかったため、環境変数だけで指定したプロキシ URL が
      // ネイティブとして扱われ、UA も認証も誤っていた。baseUrl は意図的に省略している。
      process.env['ANTHROPIC_BASE_URL'] = IDEALAB;
      const built = await construct(cfg({ apiKey: 'idealab-token' }));
      expectProxyIdentity(built, 'idealab-token');
    });

    it('keeps Anthropic-native identity when ANTHROPIC_BASE_URL is unset (SDK default applies)', async () => {
      // The SDK then defaults to api.anthropic.com; our predicate must agree.
      // その場合 SDK は api.anthropic.com を既定にするので、こちらの判定もそれと一致しなければならない。
      delete process.env['ANTHROPIC_BASE_URL'];
      const built = await construct(
        cfg({ model: 'claude-opus-4-7', apiKey: 'config-key' }),
      );
      expectNativeIdentity(built, 'config-key');
    });

    it('config.baseUrl wins over ANTHROPIC_BASE_URL when both are set', async () => {
      // Mirrors the SDK, so a stray ANTHROPIC_BASE_URL can't flip a deliberate
      // api.anthropic.com config onto the proxy path.
      // SDK と同じ優先順位にすることで、紛れ込んだ ANTHROPIC_BASE_URL が、意図して api.anthropic.com を
      // 指定した設定をプロキシ経路に切り替えてしまわないようにする。
      process.env['ANTHROPIC_BASE_URL'] = IDEALAB;
      const built = await construct(
        cfg({
          model: 'claude-opus-4-7',
          apiKey: 'config-key',
          baseUrl: NATIVE,
        }),
      );
      expectNativeIdentity(built, 'config-key');
    });
  });

  // 【補足】customHeaders は既定ヘッダーを置き換えるのではなくマージされることを確認する。
  it('merges customHeaders into defaultHeaders (does not replace defaults)', async () => {
    const { headers } = await construct(
      cfg({
        baseUrl: 'https://example.invalid',
        reasoning: { effort: 'medium' },
        customHeaders: { 'X-Custom': '1' },
      }),
    );
    // Beta headers moved out of defaultHeaders (PR #3788 review feedback):
    // only User-Agent and customHeaders remain at construction time.
    // beta ヘッダーは defaultHeaders から移動した（PR #3788 のレビュー指摘）。構築時に残るのは
    // User-Agent と customHeaders だけ。
    expect(headers['User-Agent']).toContain('claude-cli/1.2.3');
    expect(headers['X-Custom']).toBe('1');
    expect(headers['anthropic-beta']).toBeUndefined();
  });

  // anthropic-beta is computed per request from the body's fields, not the
  // constructor-time config, so a per-request opt-out that drops `thinking` /
  // `output_config` drops their flags too (PR #3788 review feedback).
  // anthropic-beta はコンストラクタ時点の設定ではなく、リクエストごとに本文のフィールドから計算される。
  // そのため、リクエスト単位のオプトアウトで `thinking` / `output_config` が外れれば、それらのフラグも外れる
  // （PR #3788 のレビュー指摘）。
  // 【補足】実装は anthropicContentGenerator.ts の buildPerRequestHeaders()。
  describe('per-request anthropic-beta header', () => {
    // The cache-scope beta needs `enableCacheControl` plus an explicit
    // `forceGlobalCacheScope` opt-in, on every baseURL (issue #15039).
    // キャッシュ scope の beta には、`enableCacheControl` に加えて明示的な `forceGlobalCacheScope` の
    // オプトインが、どの baseURL でも必要（issue #15039）。
    const base = (overrides: Partial<ContentGeneratorConfig> = {}) =>
      maxCfg(100, { baseUrl: NATIVE, ...overrides });
    const weatherTools = () => [
      {
        functionDeclarations: [
          { name: 'get_weather', description: 'Get weather' },
        ],
      },
    ];
    // The converter marks only the last tool, so a two-tool body is the
    // smallest shape where the scan has to walk past an unmarked tool.
    // converter は最後のツールにしか印を付けないので、2 ツールの本文は、走査が印の無いツールを
    // 通り越さなければならない最小の形になる。
    const twoTools = () => [
      {
        functionDeclarations: [{ name: 'read_file', description: 'Read' }],
      },
      {
        functionDeclarations: [{ name: 'run_shell', description: 'Run' }],
      },
    ];
    const sysAndTools = () => ({
      contents: 'Hi',
      config: { systemInstruction: 'sys', tools: weatherTools() },
    });

    // The systemInstruction puts a cache_control entry in the body that
    // `buildPerRequestHeaders` scans for the cache-scope beta; it carries
    // scope:'global' only under the opt-in (see below).
    // systemInstruction によって本文に cache_control エントリが入り、`buildPerRequestHeaders` がそれを
    // 走査してキャッシュ scope の beta を判断する。scope:'global' が付くのはオプトイン時のみ（下記参照）。
    const callOnce = async (
      config: ContentGeneratorConfig,
      requestConfig?: object,
    ) =>
      (
        await send(config, {
          contents: 'Hi',
          config: { systemInstruction: 'sys', ...(requestConfig ?? {}) },
        })
      ).headers;
    // callOnce at medium effort with these customHeaders.
    // これらの customHeaders を付けて medium effort で callOnce する。
    const callWithHeaders = (customHeaders: Record<string, string>) =>
      callOnce(base({ reasoning: { effort: 'medium' }, customHeaders }));
    // 【補足】opus55Proxy(): プロキシ経由の Claude Opus 5.5 設定（block_binding の対象）。opus55Hi(): その要求。
    const opus55Proxy = () =>
      base({ model: 'claude-opus-5-5', baseUrl: PROXY });
    const opus55Hi = () => hello({ model: 'claude-opus-5-5', contents: 'Hi' });

    // 【補足】Opus 5.5 の adaptive thinking には block_binding（履歴の先頭部分がサーバー側キャッシュと
    // 一致しない場合に thinking ブロックを捨てる指示）が付く。ツール定義が変わる 2 回目の要求でも
    // block_binding と beta ヘッダーが維持され、履歴中の thinking ブロック（署名付き）が assistant メッセージに
    // 正しく変換されて送られることを確認する。
    it('keeps Claude Opus 5.5 block-binding controls stable as tools change', async () => {
      const bound = {
        ...ADAPTIVE,
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      };
      const tools = (description: string) => [
        { functionDeclarations: [{ name: 'exec', description }] },
      ];

      const first = await send(opus55Proxy(), {
        contents: [userText('search')],
        config: { tools: tools('initial tools') },
      });
      expect(first.req.thinking).toEqual(bound);
      expect(first.headers['anthropic-beta']).toContain(BINDING_BETA);

      await first.generator.generateContent(
        hello({
          contents: [
            userText('search'),
            content(
              'model',
              { text: 'planning\n\n', thought: true, thoughtSignature: 'sig' },
              fnCall('exec', {}, 'call-1'),
            ),
            content('user', fnResponse('exec', { output: 'found' }, 'call-1')),
          ],
          config: { tools: tools('updated tools') },
        }),
      );
      const { req, headers } = lastCall();
      expect(req.tools).not.toEqual(first.req.tools);
      expect(req.thinking).toEqual(bound);
      expect(headers['anthropic-beta']).toContain(BINDING_BETA);
      expect(req.messages[1]).toEqual(
        expect.objectContaining({
          role: 'assistant',
          content: expect.arrayContaining([
            { type: 'thinking', thinking: 'planning\n\n', signature: 'sig' },
          ]),
        }),
      );
    });

    // 【補足】block_binding を付ける対象モデルの判定（Fable 5.1+ / Opus 5.5+。bedrock/・vertex_ai/ の
    // プレフィックスや 5.1 のようなドット表記も認識する）。対象外の旧モデルには付けない。
    it.each([
      ['claude-fable-5-1', true],
      ['bedrock/claude-fable-5.1', true],
      ['vertex_ai/claude-opus-5.5', true],
      ['claude-fable-5', false],
      ['claude-opus-5-1', false],
    ])('sets block binding for %s: %s', async (model, expected) => {
      const { req, headers } = await send(base({ model }), {
        model,
        contents: 'Hi',
      });
      const thinking = req.thinking as { block_binding?: unknown } | undefined;
      expect(Boolean(thinking?.block_binding)).toBe(expected);
      expect(headers['anthropic-beta']?.includes(BINDING_BETA) ?? false).toBe(
        expected,
      );
    });

    // 【補足】プロキシが block_binding フィールドを知らずに 400 を返した場合、そのフィールドを外して
    // 1 回だけ再送し、以後の要求でも送らない（disableUnsupportedBlockBinding）ことを確認する。
    // 呼び出しは計 3 回: 1 回目失敗 → 再送成功 → 2 回目の要求は最初から block_binding なし。
    it('retries a proxy without block binding when it rejects the field', async () => {
      createImpl
        .mockRejectedValueOnce(status400(BINDING_REJECTION))
        .mockResolvedValue(reply('claude-opus-5-5'));
      const generator = await newGenerator(opus55Proxy());
      const request = opus55Hi();

      await generator.generateContent(request);
      await generator.generateContent(request);

      expect(createImpl).toHaveBeenCalledTimes(3);
      expect(sentBody(0).thinking).toHaveProperty('block_binding');
      for (const [body, options] of createImpl.mock.calls.slice(1)) {
        expect(body.thinking).not.toHaveProperty('block_binding');
        expect(options.headers['anthropic-beta']).not.toContain(BINDING_BETA);
      }
    });

    // 【補足】上位のリトライ層（retryContext の singleAttempt: true）が単発試行を要求している場合は、
    // 内部で再送せずにエラーをそのまま返す（リトライ制御は上位層に任せる）。SDK の maxRetries も 0 になる。
    it('returns a block-binding rejection on a single attempt', async () => {
      const { retryContext } = await import('../../utils/retryContext.js');
      createImpl
        .mockRejectedValueOnce(status400(BINDING_REJECTION))
        .mockResolvedValue(reply('claude-opus-5-5'));
      const generator = await newGenerator(opus55Proxy());
      const context = {
        attempt: 1,
        retryTotalDelayMs: 0,
        requestSetupMs: 0,
        singleAttempt: true,
      };

      await expect(
        retryContext.run(context, () => generator.generateContent(opus55Hi())),
      ).rejects.toThrow(BINDING_REJECTION);
      expect(createImpl).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          thinking: expect.objectContaining({
            block_binding: expect.anything(),
          }),
        }),
        expect.objectContaining({ maxRetries: 0 }),
      );
    });

    // 【補足】block_binding と無関係な 400（thinking 署名の不正など）では再送しないことを確認する。
    it('does not retry an unrelated proxy 400', async () => {
      createImpl.mockRejectedValue(
        status400('Invalid signature in thinking block'),
      );
      const generator = await newGenerator(opus55Proxy());

      await expect(generator.generateContent(opus55Hi())).rejects.toThrow(
        'Invalid signature',
      );
      expect(createImpl).toHaveBeenCalledTimes(1);
    });

    // 【補足】本文の内容（thinking / output_config.effort / cache_control の scope・ttl 等）から
    // anthropic-beta ヘッダーの値が正しく算出されることを表形式で検証する。
    // 各行: [タイトル, 設定の上書き, 含まれるべき beta, 含まれてはならない beta（任意）]。
    it.each<[string, Partial<ContentGeneratorConfig>, string[], string[]?]>([
      [
        'sends interleaved-thinking + effort beta when both are present in the body',
        { reasoning: { effort: 'medium' } },
        [THINKING_BETA, EFFORT_BETA],
      ],
      // No reasoning config: thinking defaults to enabled, no effort.
      // No cache-scope beta either — `scope: 'global'` needs the explicit
      // `forceGlobalCacheScope` opt-in on every baseURL (issue #15039).
      // reasoning 設定なし: thinking は既定で有効、effort はなし。
      // キャッシュ scope の beta も付かない — `scope: 'global'` にはどの baseURL でも明示的な
      // `forceGlobalCacheScope` のオプトインが必要（issue #15039）。
      [
        'sends only interleaved-thinking when effort is not set',
        {},
        [THINKING_BETA],
        [SCOPE_BETA],
      ],
      // Reasoning flags still ride; only cache-scope is gated off, as the body
      // has no cache_control to pair it with — even under an explicit opt-in.
      // reasoning 系のフラグは引き続き載る。外れるのはキャッシュ scope だけで、本文にそれと対になる
      // cache_control が無いため — 明示的なオプトインがあっても同様。
      [
        'drops only the cache-scope beta when enableCacheControl is false but reasoning is on',
        {
          reasoning: { effort: 'medium' },
          enableCacheControl: false,
          forceGlobalCacheScope: true,
        },
        [THINKING_BETA, EFFORT_BETA],
        [SCOPE_BETA],
      ],
      [
        'passes user-supplied customHeaders[anthropic-beta] through even when no thinking/effort is enabled',
        {
          reasoning: false,
          customHeaders: { 'anthropic-beta': 'experimental-x' },
        },
        ['experimental-x'],
        [SCOPE_BETA],
      ],
      // Retention and cache scope are independent converter spreads, so a 1h
      // body without the opt-in must not pull the scope beta along — the
      // mixed shape 400s on a session's first prompt (issue #15039).
      // 保持期間（retention）とキャッシュ scope は converter 内で独立に展開されるので、オプトイン無しの
      // 1h の本文が scope の beta を道連れにしてはならない — その混在した形はセッション最初のプロンプトで
      // 400 になる（issue #15039）。
      [
        'sends extended-cache-ttl-2025-04-11 when cacheRetention is "1h"',
        { reasoning: false, cacheRetention: '1h' },
        [TTL_BETA],
        [SCOPE_BETA],
      ],
      [
        'omits extended-cache-ttl-2025-04-11 when cacheRetention is unset (ephemeral default)',
        { reasoning: false, forceGlobalCacheScope: true },
        [SCOPE_BETA],
        [TTL_BETA],
      ],
    ])('%s', async (_title, overrides, present, absent = []) => {
      const beta = (await callOnce(base(overrides)))['anthropic-beta'];
      for (const flag of present) expect(beta).toContain(flag);
      for (const flag of absent) expect(beta).not.toContain(flag);
    });

    // 【補足】anthropic-beta ヘッダーの値全体（無い場合は undefined）を完全一致で検証する表形式テスト。
    // 各行: [タイトル, 設定の上書き, リクエストの config（任意）, 期待するヘッダー値]。
    it.each<
      [string, Partial<ContentGeneratorConfig>, object | undefined, unknown]
    >([
      [
        'sends only prompt-caching-scope when reasoning is disabled (no thinking, no effort)',
        { reasoning: false, forceGlobalCacheScope: true },
        undefined,
        SCOPE_BETA,
      ],
      // Without body cache_control the cache-scope beta is dead weight (and
      // risks 4xx); with reasoning off too, no header is sent at all — even
      // under an explicit global-scope opt-in.
      // 本文に cache_control が無ければキャッシュ scope の beta は無用の荷物（しかも 4xx の危険がある）。
      // reasoning もオフなら、ヘッダーは一切送らない — 明示的な global scope のオプトインがあっても同様。
      [
        'drops the prompt-caching-scope beta when enableCacheControl is false',
        {
          reasoning: false,
          enableCacheControl: false,
          forceGlobalCacheScope: true,
        },
        undefined,
        undefined,
      ],
      // The per-request opt-out drops `thinking` and `output_config`, so
      // their beta flags go too despite the global effort.
      // リクエスト単位のオプトアウトで `thinking` と `output_config` が外れるので、全体設定で effort が
      // あっても、それらの beta フラグも外れる。
      [
        'sends only prompt-caching-scope when per-request thinkingConfig.includeThoughts=false',
        { reasoning: { effort: 'medium' }, forceGlobalCacheScope: true },
        { thinkingConfig: { includeThoughts: false } },
        SCOPE_BETA,
      ],
    ])('%s', async (_title, overrides, requestConfig, expected) => {
      const headers = await callOnce(base(overrides), requestConfig);
      expect(headers['anthropic-beta']).toBe(expected);
    });

    // 【補足】Config.setModel() 等で enableCacheControl が実行中に切り替わった場合、次のリクエストから
    // ヘッダーと本文の cache_control が揃って追従する（コンストラクタ時の値をキャッシュしない）ことを確認する。
    it('reflects hot enableCacheControl flips between requests (no stale converter cache)', async () => {
      // `Config.setModel()` mutates `enableCacheControl` in place; a cached
      // constructor value would let the body's cache_control (system, last
      // user message, last tool) and the cache-scope beta drift apart.
      // Opted in to global scope so the beta header is observable on the
      // first request and gone on the second.
      // `Config.setModel()` は `enableCacheControl` をその場で書き換える。コンストラクタ時の値をキャッシュ
      // していると、本文の cache_control（system、最後のユーザーメッセージ、最後のツール）とキャッシュ scope の
      // beta がずれてしまう。最初のリクエストで beta ヘッダーが見え、2 回目で消えることを観察できるよう、
      // global scope にオプトインしている。
      const config = base({ reasoning: false, forceGlobalCacheScope: true });
      const request = sysAndTools();

      // Cache on (default).
      // キャッシュ有効（既定）。
      const { req, headers, generator } = await send(config, request);
      expect(headers['anthropic-beta']).toBe(SCOPE_BETA);
      expect(req.system).toEqual([
        { type: 'text', text: 'sys', cache_control: GLOBAL_CACHE },
      ]);
      expect(req.tools).toHaveLength(1);
      expect(req.tools?.[0]?.cache_control).toEqual(GLOBAL_CACHE);
      expect(req.messages[0].content[0].cache_control).toEqual({
        type: 'ephemeral',
      });

      // Hot-flip off: header and every body cache_control follow in lockstep.
      // 実行中にオフへ切り替え: ヘッダーと本文のすべての cache_control が足並みを揃えて追従する。
      config.enableCacheControl = false;
      await generator.generateContent(hello(request));
      const second = lastCall();
      expect(second.headers['anthropic-beta']).toBeUndefined();
      expect(second.req.system).toBe('sys');
      expect(second.req.tools?.[0]).not.toHaveProperty('cache_control');
      expect(second.req.messages[0].content[0]).not.toHaveProperty(
        'cache_control',
      );
    });

    // 【補足】forceGlobalCacheScope があっても、本文に scope:'global' の付いた要素が無ければ
    // （system も tools も無い）beta を送らないことを確認する。
    it('suppresses the cache-scope beta when the body has no scope field (empty system + no tools)', async () => {
      // The gate body-scans system/tools for a scope:'global' entry instead
      // of re-reading `useGlobalCacheScope()`, which is true here.
      // この判定は `useGlobalCacheScope()`（ここでは true）を読み直すのではなく、system/tools を走査して
      // scope:'global' のエントリを探す。
      const { headers } = await send(
        base({ reasoning: false, forceGlobalCacheScope: true }),
        {
          contents: 'Hi',
        },
      );
      expect(headers['anthropic-beta']).toBeUndefined();
    });

    // 【補足】systemInstruction が無くツールだけの場合も、最後のツールの scope:'global' を見つけて beta を送る。
    it('ships the cache-scope beta when only tools (no systemInstruction) carry scope:"global"', async () => {
      // Two tools and no systemInstruction: only tools[1] carries
      // scope:'global', so the body-scan must walk past the unmarked
      // tools[0] to find it. Pin that shape — the converter marks exactly
      // one anchor because the four-breakpoint cap rules out marking every
      // tool of a real session (issue #15039).
      // ツール 2 つで systemInstruction 無し: scope:'global' を持つのは tools[1] だけなので、本文の走査は
      // 印の無い tools[0] を通り越して見つけなければならない。この形を固定する — converter が印を付けるのは
      // ちょうど 1 か所の起点（anchor）だけで、1 リクエストあたり 4 個というブレークポイント上限のため、
      // 実セッションのすべてのツールに印を付けることはできない（issue #15039）。
      const { req, headers } = await send(
        base({ reasoning: false, forceGlobalCacheScope: true }),
        {
          contents: 'Hi',
          config: { tools: twoTools() },
        },
      );
      expect(req.tools).toHaveLength(2);
      expect(req.tools?.[0]).not.toHaveProperty('cache_control');
      expect(req.tools?.[1]?.cache_control).toEqual(GLOBAL_CACHE);
      expect(headers['anthropic-beta']).toBe(SCOPE_BETA);
    });

    // 【補足】オプトインが無ければ、DeepSeek 等の非ネイティブ baseURL でも scope:'global' や beta を送らず、
    // セッション単位の ephemeral キャッシュだけを使うことを確認する。
    it('ships no cache-scope beta or scope:"global" on a non-Anthropic baseURL', async () => {
      // Without the opt-in every baseURL ships per-session ephemeral
      // cache_control (issue #15039), so a proxy never sees a scope extension
      // it may not ignore safely and prompt caching is preserved.
      // オプトインが無ければ、どの baseURL でもセッション単位の ephemeral な cache_control を送る
      // （issue #15039）。そのため、プロキシが安全に無視できないかもしれない scope 拡張を受け取ることはなく、
      // プロンプトキャッシュも維持される。
      const { req, headers } = await send(
        base({ baseUrl: DEEPSEEK, reasoning: false }),
        sysAndTools(),
      );
      expect(headers['anthropic-beta']).toBeUndefined();
      expect(req.system).toEqual([
        { type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } },
      ]);
      expect(req.tools?.[0]?.cache_control).toEqual({ type: 'ephemeral' });
    });

    // 【補足】Anthropic 本家でもツールが複数あると scope:'global' を付けない（#15039 の回帰テスト）。
    it('keeps a multi-tool request on api.anthropic.com free of scope:"global" (#15039)', async () => {
      // The API rejects a global breakpoint unless every preceding block is
      // globally scoped too. With two or more tools the last-tool marker is
      // preceded by tool definitions carrying no cache_control, and the
      // four-breakpoint-per-request cap rules out giving each of them one —
      // so the mixed shape 400s on the first prompt of every session. Native
      // therefore ships the per-session shape like any other baseURL, and
      // prompt caching stays on. One tool was the single shape the API
      // accepted, which is why this pins two.
      // API は、先行するすべてのブロックも global scope でない限り global のブレークポイントを拒否する。
      // ツールが 2 つ以上あると、最後のツールの印の前に cache_control の無いツール定義が並び、
      // 1 リクエストあたり 4 ブレークポイントの上限からそれぞれに印を付けることもできない —
      // そのため混在した形は毎セッション最初のプロンプトで 400 になる。よってネイティブでも他の baseURL と同様に
      // セッション単位の形を送り、プロンプトキャッシュは有効のままにする。ツール 1 つは API が受け付けた
      // 唯一の形だったので、ここでは 2 つで固定している。
      const { req, headers } = await send(base({ reasoning: false }), {
        contents: 'Hi',
        config: { systemInstruction: 'sys', tools: twoTools() },
      });
      expect(req.tools).toHaveLength(2);
      expect(req.tools?.[0]).not.toHaveProperty('cache_control');
      expect(req.tools?.[1]?.cache_control).toEqual({ type: 'ephemeral' });
      expect(req.system).toEqual([
        { type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } },
      ]);
      expect(req.messages[0].content[0].cache_control).toEqual({
        type: 'ephemeral',
      });
      // Whole-body sweep: no anchor may carry the scope field, and with no
      // scope on the wire the body-scan gate ships no beta.
      // 本文全体を検査: どの起点も scope フィールドを持ってはならず、送信内容に scope が無ければ
      // 本文走査による判定は beta を送らない。
      expect(JSON.stringify(req)).not.toContain('"global"');
      expect(headers['anthropic-beta']).toBeUndefined();
    });

    // 【補足】forceGlobalCacheScope: true のオプトインがあれば、system とツールに scope:'global' を付け、
    // キャッシュ scope の beta も送ることを確認する（#6642）。
    it('emits scope:"global" when forceGlobalCacheScope is true (#6642)', async () => {
      // Proxies such as Routify or OpenRouter opt in to both extensions.
      // Routify や OpenRouter のようなプロキシは両方の拡張にオプトインする。
      const { req, headers } = await send(
        base({
          baseUrl: ROUTIFY,
          forceGlobalCacheScope: true,
          reasoning: false,
        }),
        sysAndTools(),
      );
      expect(headers['anthropic-beta']).toContain(SCOPE_BETA);
      expect(req.system).toEqual([
        { type: 'text', text: 'sys', cache_control: GLOBAL_CACHE },
      ]);
      expect(req.tools?.[0]?.cache_control).toEqual(GLOBAL_CACHE);
    });

    // 【補足】Config に記録された静的プレフィックス（getStaticSystemPrefix）でシステムプロンプトを
    // 2 ブロックに分割し、変化しやすい部分（Git Status など）と分けてキャッシュ効率を上げることを確認する。
    it('splits the system prompt at the Config-recorded static prefix (4-breakpoint layout)', async () => {
      // `LlmClient` records the gitStatus-free base on Config and the
      // converter splits there: a stable prefix and a volatile suffix, each
      // with its own breakpoint, which with the last-tool and last-message
      // markers fill 4 breakpoints. Both are per-session by default —
      // `scope: 'global'` needs the opt-in (issue #15039).
      // `LlmClient` は gitStatus を含まないベース部分を Config に記録し、converter はそこで分割する:
      // 安定したプレフィックスと変化しやすいサフィックスがそれぞれブレークポイントを持ち、最後のツールと
      // 最後のメッセージの印と合わせて 4 つのブレークポイントを埋める。どちらも既定ではセッション単位で、
      // `scope: 'global'` にはオプトインが必要（issue #15039）。
      vi.mocked(mockConfig.getStaticSystemPrefix).mockReturnValue('sys-base');
      const { req, headers } = await send(base({ reasoning: false }), {
        contents: 'Hi',
        config: { systemInstruction: 'sys-base\n\n# Git Status\nbranch: main' },
      });
      expect(req.system).toEqual([
        {
          type: 'text',
          text: 'sys-base',
          cache_control: { type: 'ephemeral' },
        },
        {
          type: 'text',
          text: '\n\n# Git Status\nbranch: main',
          cache_control: { type: 'ephemeral' },
        },
      ]);
      // No scope field on the wire, so the body-scan gate ships no beta.
      // 送信内容に scope フィールドが無いので、本文走査による判定は beta を送らない。
      expect(headers['anthropic-beta']).toBeUndefined();
    });

    // 【補足】enableCacheControl: false が forceGlobalCacheScope より優先され、cache_control 自体が付かないことを確認する。
    it('suppresses scope:"global" when enableCacheControl is false even with forceGlobalCacheScope', async () => {
      const { req } = await send(
        base({
          baseUrl: ROUTIFY,
          enableCacheControl: false,
          forceGlobalCacheScope: true,
          reasoning: false,
        }),
        { contents: 'Hi', config: { systemInstruction: 'sys' } },
      );
      // A plain string system: no cache_control at all.
      // 素の文字列の system: cache_control は一切無い。
      expect(req.system).toBe('sys');
    });

    // 【補足】ユーザー指定の anthropic-beta と、計算で得たフラグがカンマ区切りでマージされることを確認する。
    it('merges user-supplied customHeaders[anthropic-beta] with computed flags (no overwrite)', async () => {
      // Users add Anthropic beta flags via customHeaders; the per-request
      // override must add to that list, not replace it.
      // ユーザーは customHeaders で Anthropic の beta フラグを追加する。リクエスト単位の上書きは
      // そのリストに追加しなければならず、置き換えてはならない。
      const headers = await callWithHeaders({
        'anthropic-beta': 'experimental-x,experimental-y',
      });
      expect((headers['anthropic-beta'] ?? '').split(',')).toEqual(
        expect.arrayContaining([
          'experimental-x',
          'experimental-y',
          THINKING_BETA,
          EFFORT_BETA,
        ]),
      );
    });

    it('does not leak customHeaders[anthropic-beta] (any casing) into defaultHeaders', async () => {
      // The per-request path owns anthropic-beta; a mixed-case copy here would
      // put two physical headers for one name on the wire (undefined in SDK).
      // anthropic-beta はリクエスト単位の経路が管理する。ここに大文字小文字の異なるコピーがあると、
      // 1 つの名前に対して物理的に 2 つのヘッダーが送られる（SDK での挙動は未定義）。
      const { headers } = await construct(
        base({
          customHeaders: { 'Anthropic-Beta': 'user-flag', 'X-Other': 'kept' },
        }),
      );
      expect(headers['Anthropic-Beta']).toBeUndefined();
      expect(headers['anthropic-beta']).toBeUndefined();
      expect(headers['ANTHROPIC-BETA']).toBeUndefined();
      expect(headers['X-Other']).toBe('kept');
    });

    it('honors customHeaders[anthropic-beta] under mixed-case keys (Anthropic-Beta / ANTHROPIC-BETA)', async () => {
      // The SDK lower-cases header names when merging, so a case-sensitive
      // merge would silently overwrite the user's flag.
      // SDK はマージ時にヘッダー名を小文字化するため、大文字小文字を区別するマージだと
      // ユーザーのフラグが黙って上書きされてしまう。
      for (const [key, flag] of [
        ['ANTHROPIC-BETA', 'experimental-x'],
        ['Anthropic-Beta', 'experimental-y'],
      ]) {
        const headers = await callWithHeaders({ [key]: flag });
        expect(headers['anthropic-beta']).toContain(flag);
        expect(headers['anthropic-beta']).toContain(THINKING_BETA);
      }
    });

    // 【補足】customHeaders と計算結果の両方に同じフラグがあっても、重複せず 1 回だけ送ることを確認する。
    it('dedupes beta flags so duplicates from customHeaders are not repeated', async () => {
      const headers = await callWithHeaders({
        'anthropic-beta': THINKING_BETA,
      });
      const occurrences = (headers['anthropic-beta'] ?? '')
        .split(',')
        .filter((f) => f.trim() === THINKING_BETA);
      expect(occurrences).toHaveLength(1);
    });

    it('keeps customHeaders + User-Agent in defaultHeaders while sending computed anthropic-beta per-request', async () => {
      // The per-request override only adds anthropic-beta; guards against a
      // path that wipes the constructor-time defaults.
      // リクエスト単位の上書きは anthropic-beta を追加するだけ。コンストラクタ時の既定値を消してしまう
      // 経路が無いことを保証する。
      const reqHeaders = await callWithHeaders({ 'X-Custom': 'v1' });

      // `base` targets api.anthropic.com, hence the native QwenCode UA.
      // `base` は api.anthropic.com を対象にしているので、ネイティブの QwenCode UA になる。
      const defaults = defaultHeaders();
      expect(defaults['User-Agent']).toContain('QwenCode/1.2.3');
      expect(defaults['X-Custom']).toBe('v1');
      expect(defaults['anthropic-beta']).toBeUndefined();

      expect(reqHeaders['User-Agent']).toBeUndefined();
      expect(reqHeaders['X-Custom']).toBeUndefined();
      expect(reqHeaders['anthropic-beta']).toContain(THINKING_BETA);
      expect(reqHeaders['anthropic-beta']).toContain(EFFORT_BETA);
    });

    // 【補足】リクエスト送信の観測フック（observeRequestDispatch。loggingContentGenerator/request-dispatch.ts）
    // が、SDK の create() 呼び出しより前に 1 回だけ通知されることを確認する（invocationCallOrder で順序を比較）。
    it('reports the request dispatch before the SDK call', async () => {
      createImpl.mockResolvedValue(streamOf(messageDelta('end_turn', 1)));
      const onDispatch = vi.fn();
      // Same module instance as the generator's, afresh after resetModules().
      // ジェネレーターと同じモジュールインスタンス（resetModules() の後に新しく読み込んだもの）。
      const { observeRequestDispatch } = await import(
        '../loggingContentGenerator/request-dispatch.js'
      );

      await observeRequestDispatch(onDispatch, async () => {
        await drain(await openStream());
      });

      expect(onDispatch).toHaveBeenCalledTimes(1);
      expect(onDispatch.mock.invocationCallOrder[0]).toBeLessThan(
        createImpl.mock.invocationCallOrder[0],
      );
    });

    it('also sends the computed beta header on streaming requests', async () => {
      // A separate code path from generateContent(). message_delta, not a
      // bare message_stop, which signals an empty stream and a fallback retry.
      // generateContent() とは別のコード経路。素の message_stop ではなく message_delta を使う。
      // 素の message_stop は空ストリームを意味し、フォールバックの再試行を招くため。
      createImpl.mockResolvedValue(streamOf(messageDelta('end_turn', 1)));
      const telemetryAttempt = {};
      mockReportAnthropicRequest.mockReturnValueOnce(telemetryAttempt);
      // systemInstruction + the global-scope opt-in: the body-scan gate needs
      // a scope:'global' field to pair the cache-scope beta with.
      // systemInstruction + global scope のオプトイン: 本文走査による判定には、キャッシュ scope の beta と
      // 対にする scope:'global' フィールドが必要。
      const stream = await openStream(
        base({
          reasoning: { effort: 'medium' },
          forceGlobalCacheScope: true,
        }),
        {
          contents: 'Hi',
          config: { systemInstruction: 'sys' },
        },
      );
      await drain(stream);

      // A normal stream must not trigger the empty-stream fallback (double
      // latency and cost).
      // 通常のストリームで空ストリーム時のフォールバックが発動してはならない（レイテンシもコストも 2 倍になる）。
      expect(createImpl).toHaveBeenCalledTimes(1);

      const { req, headers } = lastCall();
      // 【補足】テレメトリ: 送信本文で reportAnthropicRequest が呼ばれ、その戻り値（試行オブジェクト）を
      // 使って各 SSE イベントが reportAnthropicEvent に報告されることも確認する。
      expect(mockReportAnthropicRequest).toHaveBeenCalledWith(req);
      expect(mockReportAnthropicEvent).toHaveBeenCalledWith(
        telemetryAttempt,
        expect.objectContaining({ type: 'message_delta' }),
      );
      expect(headers['anthropic-beta']).toContain(THINKING_BETA);
      expect(headers['anthropic-beta']).toContain(EFFORT_BETA);
      expect(headers['anthropic-beta']).toContain(SCOPE_BETA);
    });
  });

  // 【補足】非ストリーミング API（generateContent）のテスト群。
  describe('generateContent', () => {
    // 【補足】SDK のエラーメッセージに含まれるプロキシ認証情報（user@host の user 部分）が
    // <redacted> に伏せ字化されてから投げ直されることを確認する（ログや画面への資格情報漏洩防止）。
    it('redacts proxy credentials from request-time SDK errors', async () => {
      createImpl.mockRejectedValue(
        new Error('connect ECONNREFUSED token@proxy.local:8080'),
      );
      const generator = await newGenerator(maxCfg(100));

      await expect(generator.generateContent(hello())).rejects.toThrow(
        'connect ECONNREFUSED <redacted>@proxy.local:8080',
      );
    });

    // 【補足】同じ呼び出し元シグナルで 5 回リクエストしても、呼び出し元シグナルにリスナーが残らないことを確認する。
    it('does not leak abort listeners onto the caller signal across non-streaming requests', async () => {
      // Model the SDK's never-removed 'abort' listener (see the stream twin).
      // SDK の「決して外されない 'abort' リスナー」を模している（ストリーミング版の対になるテストを参照）。
      createImpl.mockImplementation(
        (_req: unknown, opts: { signal?: AbortSignal }) => {
          opts.signal?.addEventListener('abort', () => {});
          return reply('claude-test', 'Hello', 'anthropic-1');
        },
      );
      const generator = await newGenerator(maxCfg(100));

      const callerAc = new AbortController();
      for (let i = 0; i < 5; i++) {
        await generator.generateContent(
          hello({ config: { abortSignal: callerAc.signal } }),
        );
      }

      expectCallerSignalIsolated(callerAc);
    });

    // 【補足】リクエスト実行中に呼び出し元が abort すると、SDK に渡した子シグナルも aborted になることを確認する。
    it('propagates a caller abort to the per-request child signal', async () => {
      const callerAc = new AbortController();
      let capturedSignal: AbortSignal | undefined;
      createImpl.mockImplementation(
        (_req: unknown, opts: { signal?: AbortSignal }) => {
          capturedSignal = opts.signal;
          callerAc.abort(); // the caller aborts while the request is in flight （リクエスト実行中に呼び出し元が中断する）
          return reply('claude-test', 'hi', 'anthropic-1');
        },
      );
      const generator = await newGenerator(maxCfg(100));

      await generator.generateContent(
        hello({ config: { abortSignal: callerAc.signal } }),
      );

      // The SDK gets a child that still sees the caller's abort.
      // SDK は、呼び出し元の abort を引き続き観測できる子シグナルを受け取る。
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal).not.toBe(callerAc.signal);
      expect(capturedSignal!.aborted).toBe(true);
    });

    // 【補足】サンプリングパラメータの優先順位を検証する。
    //   - temperature/top_p/top_k: 設定（samplingParams）がリクエスト側の値より優先される
    //   - max_tokens: 設定とリクエストの小さい方（送信経路でのコンテキスト窓による上限調整を引き上げないため）
    //   - thinking の budget_tokens: リクエストの thinkingBudget（199）が使われる
    // あわせて、応答変換（convertAnthropicResponseToLlm）が 1 回呼ばれ、テレメトリに要求・応答が報告されることも確認する。
    it('builds request with config sampling params (config overrides request; max_tokens takes the smaller) and thinking budget', async () => {
      const { AnthropicContentConverter } = await importConverter();
      const converted = new GenerateContentResponse();
      converted.responseId = 'gemini-1';
      const convertResponseSpy = vi
        .spyOn(
          AnthropicContentConverter.prototype,
          'convertAnthropicResponseToLlm',
        )
        .mockReturnValue(converted);
      createImpl.mockResolvedValue(reply('claude-test', 'hi', 'anthropic-1'));
      const generator = await newGenerator(
        cfg({
          baseUrl: 'https://example.invalid',
          samplingParams: {
            temperature: 0.7,
            max_tokens: 1000,
            top_p: 0.9,
            top_k: 20,
          },
          reasoning: { effort: 'high', budget_tokens: 1000 },
        }),
      );

      const abortController = new AbortController();
      const telemetryAttempt = {};
      mockReportAnthropicRequest.mockReturnValueOnce(telemetryAttempt);
      const result = await generator.generateContent({
        model: 'models/ignored',
        contents: 'Hello',
        config: {
          temperature: 0.1,
          maxOutputTokens: 200,
          thinkingConfig: { thinkingBudget: 199 },
          topP: 0.5,
          topK: 5,
          abortSignal: abortController.signal,
        },
      });
      expect(result.responseId).toBe('gemini-1');

      expect(anthropicState.lastCreateArgs).toBeDefined();
      const [anthropicRequest, options] =
        anthropicState.lastCreateArgs as AnthropicCreateArgs;

      // A per-request child isolates the SDK's abort-listener leak.
      // リクエストごとの子シグナルで、SDK の abort リスナーのリークを隔離する。
      expect(options?.signal).toBeDefined();
      expect(options?.signal).not.toBe(abortController.signal);

      expect(anthropicRequest).toEqual(
        expect.objectContaining({
          model: 'claude-test',
          // Config sampling params win, EXCEPT max_tokens: the smaller wins
          // so the send-path window clamp can never be raised.
          // 設定のサンプリングパラメータが勝つ。ただし max_tokens は例外で、小さい方が勝つ。
          // これにより送信経路でのコンテキスト窓による上限調整が引き上げられることは決してない。
          max_tokens: 200,
          temperature: 0.7,
          top_p: 0.9,
          top_k: 20,
          thinking: { type: 'enabled', budget_tokens: 199 },
          output_config: { effort: 'high' },
        }),
      );
      expect(mockReportAnthropicRequest).toHaveBeenCalledWith(anthropicRequest);
      expect(mockReportAnthropicResponse).toHaveBeenCalledWith(
        telemetryAttempt,
        expect.objectContaining({ id: 'anthropic-1' }),
      );

      expect(convertResponseSpy).toHaveBeenCalledTimes(1);
    });

    // 【補足】effort（high）から導かれる thinking 予算より、リクエストで指定された予算（199）が小さければそちらで上限を抑える。
    it('caps an effort-derived thinking budget with the request budget', async () => {
      const { req } = await send(
        maxCfg(200, { baseUrl: NATIVE, reasoning: { effort: 'high' } }),
        { config: { thinkingConfig: { thinkingBudget: 199 } } },
      );
      expect(req).toEqual(
        expect.objectContaining({
          max_tokens: 200,
          thinking: { type: 'enabled', budget_tokens: 199 },
          output_config: { effort: 'high' },
        }),
      );
    });

    // Per-model effort gating: Opus 4.7/4.8 and 5.x accept xhigh/max
    // natively; other models clamp to 'high'.
    // モデルごとの effort 制限: Opus 4.7/4.8 と 5.x は xhigh/max をネイティブで受け付け、
    // 他のモデルは 'high' に丸める（clamp）。
    // 【補足】各行: [タイトル, モデル名, reasoning 設定, 本文に含まれるべき部分, baseUrl（省略時 NATIVE）]。
    // 受け付けない effort 値を送ると API が 400 を返すため、モデルのバージョン解析で丸める必要がある。
    it.each<
      [string, string, ContentGeneratorConfig['reasoning'], object, string?]
    >([
      // DeepSeek's extra 'max' tier. The clamp is hostname-only, so this
      // needs a DeepSeek baseURL (see the next row).
      // DeepSeek 独自の 'max' 段階。丸めはホスト名だけで判定するので、DeepSeek の baseURL が必要（次の行を参照）。
      [
        "passes effort: 'max' through to output_config and bumps thinking budget",
        'deepseek-v4-pro',
        { effort: 'max' },
        {
          output_config: { effort: 'max' },
          thinking: { type: 'enabled', budget_tokens: 128_000 },
        },
        DEEPSEEK,
      ],
      // Provider detection also matches model names (self-hosted sglang/vllm)
      // but the clamp must not, or real api.anthropic.com gets 'max' and 400s.
      // プロバイダー判定はモデル名（セルフホストの sglang/vllm）にもマッチするが、丸めの判定はそうしてはならない。
      // そうしないと本物の api.anthropic.com に 'max' が送られて 400 になる。
      [
        "still clamps effort: 'max' when model name says 'deepseek' but hostname is api.anthropic.com",
        'deepseek-distill',
        { effort: 'max' },
        { output_config: { effort: 'high' } },
      ],
      // A DeepSeek config reused against Anthropic must not 400; the budget
      // drops to the 'high' tier too, keeping label and budget consistent.
      // DeepSeek 用の設定を Anthropic に流用しても 400 になってはならない。予算も 'high' 段階に下がり、
      // ラベルと予算の整合性を保つ。
      [
        "clamps effort: 'max' to 'high' on a non-DeepSeek anthropic provider",
        'claude-test',
        { effort: 'max' },
        {
          output_config: { effort: 'high' },
          thinking: { type: 'enabled', budget_tokens: 64_000 },
        },
      ],
      // 4.6+ uses adaptive thinking; the server controls the budget.
      // 4.6+ は adaptive thinking を使い、予算はサーバーが制御する。
      [
        "passes effort: 'max' through on Opus 4.8 (native support)",
        'claude-opus-4-8',
        { effort: 'max' },
        { output_config: { effort: 'max' }, thinking: ADAPTIVE },
      ],
      [
        "passes effort: 'xhigh' through on Opus 4.8 (native support)",
        'claude-opus-4-8',
        { effort: 'xhigh' },
        { output_config: { effort: 'xhigh' }, thinking: ADAPTIVE },
      ],
      [
        "clamps effort: 'xhigh' to 'max' on Opus 4.6 (has max, lacks xhigh)",
        'claude-opus-4-6',
        { effort: 'xhigh' },
        { output_config: { effort: 'max' } },
      ],
      [
        "clamps effort: 'max' to 'high' on Opus 4.5 (lacks xhigh/max)",
        'claude-opus-4-5',
        { effort: 'max' },
        { output_config: { effort: 'high' } },
      ],
      // Regression: reading the date as the minor made atLeast(4, 6/7) true
      // and granted max/xhigh (a 400).
      // 回帰テスト: 日付部分をマイナーバージョンと誤読すると atLeast(4, 6/7) が真になり、
      // max/xhigh を許可してしまっていた（400 になる）。
      [
        "clamps effort: 'max' to 'high' on dated Opus 4.0 (date suffix is not a minor version)",
        'claude-opus-4-20250514',
        { effort: 'max' },
        { output_config: { effort: 'high' } },
      ],
      // The version regex is unanchored on purpose; anchoring it would
      // silently clamp xhigh away for prefixed ids.
      // バージョンの正規表現は意図的にアンカーを付けていない。付けると、プレフィックス付きの ID で
      // xhigh が黙って丸められてしまう。
      [
        "passes effort: 'xhigh' through on a reseller-prefixed Opus 4.7 (bedrock/…)",
        'bedrock/claude-opus-4-7',
        { effort: 'xhigh' },
        { output_config: { effort: 'xhigh' } },
      ],
      // Locks in that the `major >= 5` branch covers every 5.x family.
      // `major >= 5` の分岐がすべての 5.x 系列をカバーすることを固定する。
      [
        "passes effort: 'max' through on a 5.x family model (claude-sonnet-5-0)",
        'claude-sonnet-5-0',
        { effort: 'max' },
        { output_config: { effort: 'max' } },
      ],
      // `max` on 4.x is opus/sonnet only (a 400 otherwise); 5.x haiku still
      // gets it via the major>=5 branch.
      // 4.x で `max` を使えるのは opus/sonnet だけ（それ以外は 400）。5.x の haiku は major>=5 の分岐で使える。
      [
        "clamps effort: 'max' to 'high' on claude-haiku-4-6 (haiku 4.x lacks max)",
        'claude-haiku-4-6',
        { effort: 'max' },
        { output_config: { effort: 'high' } },
      ],
      // Explicit budget_tokens bypasses the effort ladder: effort clamps (the
      // enum would 400) but any in-window budget is accepted verbatim.
      // 明示的な budget_tokens は effort の段階表を迂回する: effort は丸められる（列挙値として 400 になるため）が、
      // 窓の範囲内の予算はそのまま受け付ける。
      [
        "preserves explicit budget_tokens even when effort: 'max' is clamped",
        'claude-test',
        { effort: 'max', budget_tokens: 128_000 },
        {
          output_config: { effort: 'high' },
          thinking: { type: 'enabled', budget_tokens: 128_000 },
        },
      ],
    ])('%s', async (_title, model, reasoning, expected, baseUrl = NATIVE) => {
      const { req } = await send(nativeCfg(model, { baseUrl, reasoning }));
      expect(req).toEqual(expect.objectContaining(expected));
    });

    // DeepSeek's output_config.effort runs low/high/max and folds
    // medium/xhigh into high.
    // DeepSeek の output_config.effort は low/high/max の 3 段階で、medium/xhigh は high にまとめられる。
    it.each([
      ['low', 'low'],
      ['medium', 'high'],
      ['high', 'high'],
      ['xhigh', 'high'],
      ['max', 'max'],
    ] as const)(
      "maps effort: '%s' to '%s' on the DeepSeek anthropic path",
      async (effort, expected) => {
        const { req } = await send(
          nativeCfg('deepseek-flash', {
            baseUrl: DEEPSEEK,
            reasoning: { effort },
          }),
        );
        expect(req).toEqual(
          expect.objectContaining({ output_config: { effort: expected } }),
        );
      },
    );

    // Claude 4.8+ deprecated `temperature` (the server 400s when it is sent):
    // omit it for 4.8+ and keep it for older models.
    // Claude 4.8+ では `temperature` が非推奨になった（送るとサーバーが 400 を返す）:
    // 4.8+ では省略し、それより古いモデルでは維持する。
    it.each([
      [
        'omits temperature on Opus 4.8 (deprecated)',
        'claude-opus-4-8',
        0.7,
        false,
      ],
      [
        'keeps temperature on Opus 4.7 (still accepted)',
        'claude-opus-4-7',
        0.7,
        true,
      ],
      [
        'omits temperature on Sonnet 5 (5.x family, deprecated)',
        'claude-sonnet-5',
        0.5,
        false,
      ],
      [
        'keeps temperature on unknown/unversioned model id',
        'some-custom-model',
        0.3,
        true,
      ],
    ])('%s', async (_title, model, temperature, kept) => {
      const { req } = await send(
        nativeCfg(model, { samplingParams: { max_tokens: 500, temperature } }),
      );
      if (kept) expect(req).toEqual(expect.objectContaining({ temperature }));
      else expect(req).not.toHaveProperty('temperature');
    });

    // 【補足】Claude 4.6 以降のモデルでは thinking を { type: 'adaptive' } で送ることの検証群。
    describe('adaptive thinking (Claude 4.6+ models)', () => {
      // 4.6+ models require `{ type: 'adaptive' }`. Detection compares numeric
      // major/minor so future versions don't fall back to the budget path.
      // 4.6+ のモデルは `{ type: 'adaptive' }` を必須とする。判定はメジャー/マイナーを数値で比較するので、
      // 将来のバージョンが予算（budget）方式に戻ってしまうことはない。
      const thinkingFor = async (
        model: string,
        reasoning: ContentGeneratorConfig['reasoning'] = { effort: 'medium' },
      ) => (await send(nativeCfg(model, { reasoning }))).req.thinking;

      it.each([
        [
          'selects adaptive for claude-opus-4-6 / sonnet-4-6 / opus-4-7',
          ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-7'],
        ],
        // A single-digit character-class regex would have missed haiku.
        // 1 桁の文字クラスによる正規表現では haiku を見逃していた。
        [
          'selects adaptive for claude-haiku-4-6 (haiku family is in scope)',
          ['claude-haiku-4-6'],
        ],
        // A single-digit `[6-9]` would send an invalid budget body here.
        // 1 桁の `[6-9]` だと、ここで無効な予算方式の本文を送ってしまう。
        [
          'selects adaptive for two-digit minors like claude-opus-4-10',
          ['claude-opus-4-10'],
        ],
        [
          'selects adaptive for a future major like claude-opus-5-1',
          ['claude-opus-5-1'],
        ],
        // LiteLLM/Vertex/Bedrock model groups use dotted minors; a hyphen-only
        // parser reads `minor=0` and sends the budget shape to an
        // adaptive-only group (a 400).
        // LiteLLM/Vertex/Bedrock のモデルグループはマイナーをドット区切りで表す。ハイフンだけを想定した
        // パーサーだと `minor=0` と読み、adaptive 専用のグループに予算方式を送ってしまう（400 になる）。
        [
          'selects adaptive for dotted-minor aliases (claude-opus-4.7 / 4.8, claude-sonnet-4.6)',
          ['claude-opus-4.7', 'claude-opus-4.8', 'claude-sonnet-4.6'],
        ],
        [
          'selects adaptive for dotted-minor Opus 5 aliases (claude-opus-5.0 / 5.1)',
          ['claude-opus-5.0', 'claude-opus-5.1'],
        ],
      ])('%s', async (_title, models) => {
        for (const model of models) {
          expect(await thinkingFor(model)).toEqual(ADAPTIVE);
        }
      });

      // 【補足】adaptive を使わず従来の budget_tokens 方式（manual thinking）になるケース、
      // または明示した予算を無視して adaptive になるケースの表形式テスト。
      it.each<[string, string, ContentGeneratorConfig['reasoning'], object]>([
        [
          'keeps the budget_tokens config for older 4.x models (e.g. claude-opus-4-5)',
          'claude-opus-4-5',
          undefined,
          { type: 'enabled', budget_tokens: 32_000 },
        ],
        // Regression: Opus 4.0 lacks adaptive thinking; `{ type: 'adaptive' }`
        // would 400.
        // 回帰テスト: Opus 4.0 には adaptive thinking が無く、`{ type: 'adaptive' }` を送ると 400 になる。
        [
          'keeps the budget path for dated Opus 4.0 (claude-opus-4-20250514, date suffix is not a minor)',
          'claude-opus-4-20250514',
          undefined,
          { type: 'enabled', budget_tokens: 32_000 },
        ],
        // The escape hatch for models that still accept the manual shape (Opus
        // 4.5/4.6, Sonnet 4.6); adaptive would silently drop the budget.
        // manual 形式をまだ受け付けるモデル（Opus 4.5/4.6、Sonnet 4.6）向けの抜け道（escape hatch）。
        // adaptive にすると予算が黙って捨てられてしまう。
        [
          'honors explicit reasoning.budget_tokens on models that still accept manual thinking (e.g. claude-opus-4-6)',
          'claude-opus-4-6',
          { effort: 'medium', budget_tokens: 42_000 },
          { type: 'enabled', budget_tokens: 42_000 },
        ],
        // Opus 4.7+ and 5.x 400 on the manual shape
        // (https://platform.claude.com/docs/en/build-with-claude/effort).
        // Opus 4.7+ と 5.x は manual 形式に対して 400 を返す
        // （https://platform.claude.com/docs/en/build-with-claude/effort）。
        [
          'drops manual budget_tokens for adaptive-only models that reject it (e.g. claude-opus-4-7)',
          'claude-opus-4-7',
          { effort: 'medium', budget_tokens: 42_000 },
          ADAPTIVE,
        ],
      ])('%s', async (_title, model, reasoning, expected) => {
        expect(await thinkingFor(model, reasoning)).toEqual(expected);
      });

      it('never sets display on the budget_tokens shape (pre-4.6 models and the explicit-override escape hatch)', async () => {
        // The `display` default change (summarized to omitted) only concerns
        // adaptive thinking; the manual budget shape must not carry it.
        // `display` の既定値の変更（summarized から省略へ）は adaptive thinking だけに関係する。
        // manual の予算方式の本文にそれを含めてはならない。
        expect(await thinkingFor('claude-opus-4-5')).not.toHaveProperty(
          'display',
        );
        expect(
          await thinkingFor('claude-opus-4-6', {
            effort: 'medium',
            budget_tokens: 42_000,
          }),
        ).not.toHaveProperty('display');
      });

      it('still ships adaptive (no output_config, no effort beta) when reasoning is undefined on a 4.6+ model', async () => {
        // No `reasoning` key (unlike `reasoning: false`): no effort to emit,
        // and no cache-scope beta either, since `scope: 'global'` needs the
        // explicit opt-in on every baseURL (issue #15039). If Anthropic ever
        // requires `output_config.effort` with adaptive thinking, this
        // surfaces here instead of as a 400.
        // `reasoning` キーが無い（`reasoning: false` とは異なる）: 出力すべき effort が無く、キャッシュ scope の
        // beta も無い。`scope: 'global'` にはどの baseURL でも明示的なオプトインが必要なため（issue #15039）。
        // もし Anthropic が adaptive thinking で `output_config.effort` を必須にした場合は、400 としてではなく
        // ここで表面化する。
        const { req, headers } = await send(nativeCfg('claude-opus-4-7'), {
          config: { systemInstruction: 'sys' },
        });
        expect(req.thinking).toEqual(ADAPTIVE);
        expect(req).toEqual(
          expect.not.objectContaining({ output_config: expect.anything() }),
        );
        expect(headers['anthropic-beta']).toContain(THINKING_BETA);
        expect(headers['anthropic-beta']).not.toContain(EFFORT_BETA);
        expect(headers['anthropic-beta']).not.toContain(SCOPE_BETA);
      });
    });

    // 【補足】Claude 4.6+ では会話の末尾が assistant（prefill: 応答の書き出しを先に与える手法）だと
    // API が受け付けないため、末尾の assistant ターンを取り除き、合成した user ターン（"Continue."）を
    // 追加する。その converter オプションがモデルに応じて設定されることを確認する。
    describe('assistant-turn prefill stripping (generator wiring)', () => {
      // stripTrailingAssistantPrefill shares the 4.6+ adaptive gate; these pin
      // that the generator sets the converter option per model.
      // stripTrailingAssistantPrefill は 4.6+ の adaptive 判定を共有している。これらのテストは、
      // ジェネレーターがモデルごとに converter のオプションを設定していることを固定する。
      const lastMessageFor = async (model: string) =>
        (
          await send(nativeCfg(model), {
            contents: [userText('Hi'), modelText('Sure, here you go.')],
          })
        ).req.messages.at(-1);

      it('strips a trailing assistant turn and appends a synthetic user turn on claude-opus-4-6', async () => {
        // enableCacheControl defaults on here, so the synthetic turn gets the
        // trailing user message's cache_control.
        // ここでは enableCacheControl が既定で有効なので、合成ターンには末尾の user メッセージの
        // cache_control が付く。
        expect(await lastMessageFor('claude-opus-4-6')).toEqual({
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Continue.',
              cache_control: { type: 'ephemeral' },
            },
          ],
        });
      });

      it('leaves a trailing assistant turn untouched on claude-opus-4-5 (pre-4.6)', async () => {
        expect(await lastMessageFor('claude-opus-4-5')).toEqual({
          role: 'assistant',
          content: [{ type: 'text', text: 'Sure, here you go.' }],
        });
      });
    });

    // 【補足】リクエスト単位で includeThoughts: false を指定すると、全体設定に effort があっても thinking を送らない。
    it('omits thinking when request.config.thinkingConfig.includeThoughts is false', async () => {
      const { req } = await send(
        maxCfg(500, { reasoning: { effort: 'high' } }),
        { config: { thinkingConfig: { includeThoughts: false } } },
      );
      expect(req).toEqual(NO_THINKING);
    });

    // 【補足】出力トークン上限（max_tokens）の決定ロジックの検証群。
    // モデルごとの出力上限（例: claude-sonnet-4 は 65536）で頭打ちにし、未指定ならモデルの既定値（64000）を使う。
    // 未知のモデルでは設定値をそのまま尊重する。
    describe('output token limits', () => {
      it.each<
        [
          string,
          ContentGeneratorConfig['samplingParams'],
          object | undefined,
          number,
          string?,
        ]
      >([
        [
          'caps configured samplingParams.max_tokens to model output limit',
          { max_tokens: 200_000 },
          undefined,
          65536,
        ],
        [
          'caps request.config.maxOutputTokens to model output limit when config max_tokens is missing',
          {},
          { maxOutputTokens: 100_000 },
          65536,
        ],
        [
          'uses model default when max_tokens is not explicitly configured',
          {},
          undefined,
          64000,
        ],
        [
          'respects configured max_tokens for unknown models',
          { max_tokens: 100_000 },
          undefined,
          100_000,
          'unknown-model',
        ],
        [
          'treats null maxOutputTokens as not configured',
          {},
          { maxOutputTokens: null },
          64000,
        ],
      ])(
        '%s',
        async (
          _title,
          samplingParams,
          config,
          max_tokens,
          model = 'claude-sonnet-4',
        ) => {
          const { req } = await send(
            cfg({ model, samplingParams }),
            config && { config },
          );
          expect(req).toEqual(expect.objectContaining({ max_tokens }));
        },
      );

      // 【補足】環境変数 QWEN_CODE_MAX_OUTPUT_TOKENS が整数として解釈できない値（小数・単位付き・文字列）なら
      // 無視して既定値を使うことを確認する。
      it('ignores malformed QWEN_CODE_MAX_OUTPUT_TOKENS values', async () => {
        for (const envValue of ['1.5', '2k', 'abc']) {
          process.env[MAX_OUTPUT_TOKENS_ENV] = envValue;
          createImpl.mockResolvedValueOnce(
            reply('claude-sonnet-4', 'hi', `anthropic-${envValue}`),
          );
          const generator = await newGenerator(
            cfg({ model: 'claude-sonnet-4' }),
          );
          await generator.generateContent(hello());
          expect(lastCall().req).toEqual(
            expect.objectContaining({ max_tokens: 64000 }),
          );
        }
      });

      // 【補足】有効な整数値の QWEN_CODE_MAX_OUTPUT_TOKENS は max_tokens として使われる。
      it('respects a valid QWEN_CODE_MAX_OUTPUT_TOKENS value', async () => {
        process.env[MAX_OUTPUT_TOKENS_ENV] = '9000';
        const { req } = await send(cfg({ model: 'claude-sonnet-4' }));
        expect(req).toEqual(expect.objectContaining({ max_tokens: 9000 }));
      });
    });
  });

  // 【補足】会話履歴に含まれる thinking（思考）パートを Anthropic 形式に変換する際の扱いの検証群。
  // Anthropic は過去の thinking ブロックに有効な署名（signature）を要求するため、
  // 署名なし・空署名・他社（OpenAI Responses 等）由来の推論は、接続先に応じて落とすかテキストに降格する。
  describe('Anthropic thinking history', () => {
    afterEach(() => vi.unstubAllEnvs());

    const unsignedThinkingConversation = [
      userText('First'),
      content(
        'model',
        { text: 'unsigned reasoning', thought: true },
        { text: 'Visible answer' },
      ),
      userText('Second'),
    ];

    const sendWithBaseUrl = async (
      baseUrl: string,
      contents: GenerateContentParameters['contents'] = unsignedThinkingConversation,
    ) =>
      (await send(nativeCfg('claude-opus-4-6', { baseUrl }), { contents })).req;

    // 【補足】非ネイティブのプロキシ経由の Claude 4.6 では、署名なし thinking を落とし、可視の回答だけを残す。
    it('drops unsigned thinking for Claude 4.6 through a non-native proxy', async () => {
      const request = await sendWithBaseUrl(
        'https://internal-proxy.example/anthropic',
      );

      expect(request.thinking).toEqual(ADAPTIVE);
      expect(request.messages[1]).toEqual({
        role: 'assistant',
        content: [{ type: 'text', text: 'Visible answer' }],
      });
    });

    // 【補足】ネイティブ接続では、モデルや includeThoughts の値に関わらず、署名なし・空署名の thinking を落とし、
    // 有効な署名付き thinking だけを残す。includeThoughts に応じてリクエストの thinking 有無は変わる。
    // `$model` のような書式は it.each にオブジェクトを渡したときのタイトル埋め込み記法。
    it.each(
      ['claude-opus-4-5', 'claude-opus-4-6', 'claude-opus-5-5'].flatMap(
        (model) =>
          [true, false].map((includeThoughts) => ({ model, includeThoughts })),
      ),
    )(
      'cleans native history for $model with includeThoughts=$includeThoughts',
      async ({ model, includeThoughts }) => {
        const { req } = await send(
          maxCfg(64_000, {
            model,
            baseUrl: NATIVE,
            reasoning: { effort: 'medium' },
          }),
          {
            contents: [
              userText('First'),
              content(
                'model',
                { text: 'unsigned reasoning', thought: true },
                {
                  text: 'empty signature',
                  thought: true,
                  thoughtSignature: '',
                },
                {
                  text: 'signed reasoning',
                  thought: true,
                  thoughtSignature: 'native-signature',
                },
                { text: 'Visible answer' },
              ),
              userText('Second'),
            ],
            config: { thinkingConfig: { includeThoughts } },
          },
        );

        expect(req.messages[1]).toEqual({
          role: 'assistant',
          content: [
            {
              type: 'thinking',
              thinking: 'signed reasoning',
              signature: 'native-signature',
            },
            { type: 'text', text: 'Visible answer' },
          ],
        });
        if (includeThoughts) expect(req.thinking).toBeDefined();
        else expect(req.thinking).toBeUndefined();
      },
    );

    // 【補足】モデル設定で reasoning を無効にしていても、履歴の署名なし thinking はネイティブ向けに掃除される。
    it('cleans native history when reasoning is disabled in model configuration', async () => {
      const { req } = await send(
        nativeCfg('claude-opus-5-5', { reasoning: false }),
        { contents: unsignedThinkingConversation },
      );

      expect(req.thinking).toBeUndefined();
      expect(req.messages[1].content).toEqual([
        { type: 'text', text: 'Visible answer' },
      ]);
    });

    // 【補足】baseUrl 未指定（SDK 既定で api.anthropic.com）または ANTHROPIC_BASE_URL 環境変数で
    // ネイティブを指す場合も、ネイティブとして履歴を掃除することを確認する。
    it.each(['default', 'environment'])(
      'cleans history when the native endpoint comes from the SDK %s',
      async (source) => {
        vi.stubEnv(
          'ANTHROPIC_BASE_URL',
          source === 'environment' ? NATIVE : undefined,
        );
        const { req } = await send(cfg({ model: 'claude-opus-5-5' }), {
          contents: unsignedThinkingConversation,
        });

        expect(req.messages[1].content).toEqual([
          { type: 'text', text: 'Visible answer' },
        ]);
      },
    );

    // 【補足】他社由来の推論（thoughtSignature が OpenAI Responses の暗号化推論 JSON）の扱い:
    // ネイティブでは捨て、adaptive のプロキシではテキストに降格（demote）して内容を残す。
    it.each([NATIVE, PROXY])(
      'demotes foreign reasoning only for an adaptive proxy at %s',
      async (baseUrl) => {
        const { req } = await send(nativeCfg('claude-opus-4-6', { baseUrl }), {
          contents: [
            userText('First'),
            content(
              'model',
              {
                text: 'Foreign reasoning summary',
                thought: true,
                thoughtSignature: JSON.stringify({
                  id: 'rs_1',
                  encrypted_content: 'opaque',
                }),
              },
              { text: 'Visible answer' },
            ),
            userText('Second'),
          ],
        });

        expect(req.messages[1].content).toEqual([
          ...(baseUrl === NATIVE
            ? []
            : [{ type: 'text', text: 'Foreign reasoning summary' }]),
          { type: 'text', text: 'Visible answer' },
        ]);
      },
    );

    // 【補足】thinking だけのモデルターンは、ネイティブ向けには丸ごと取り除かれ、前後の user メッセージが
    // 1 つに結合される（Anthropic は user/assistant の交互配置を要求するため）。また、送信前の変換は
    // 呼び出し元が持つ履歴配列（contents）を書き換えてはならない（structuredClone で比較）。
    it('removes a native thinking-only turn without changing the stored history', async () => {
      const contents = [
        userText('First'),
        content('model', { text: 'unsigned reasoning', thought: true }),
        userText('Second'),
      ];
      const original = structuredClone(contents);
      const { req } = await send(
        nativeCfg('claude-opus-5-5', { enableCacheControl: false }),
        { contents },
      );

      expect(req.messages).toHaveLength(1);
      expect(req.messages[0].content).toEqual([
        { type: 'text', text: 'First' },
        { type: 'text', text: 'Second' },
      ]);
      expect(contents).toEqual(original);
    });

    // 【補足】掃除済みの履歴は次のリクエストでも同じ形で送られる（先頭部分が一致する）ことを確認する。
    // 先頭部分が毎回変わるとプロンプトキャッシュや block_binding のプレフィックス一致が崩れるため。
    // 新しい署名付き応答（空テキスト + next-signature）はそのまま thinking ブロックとして送られる。
    it('keeps sanitized native history stable when replaying the next signed response', async () => {
      const contents = structuredClone(unsignedThinkingConversation);
      const original = structuredClone(contents);
      const { req, generator } = await send(
        nativeCfg('claude-opus-5-5', {
          enableCacheControl: false,
        }),
        { contents },
      );
      const firstMessages = structuredClone(req.messages);

      await generator.generateContent(
        hello({
          contents: [
            ...contents,
            content(
              'model',
              { text: '', thought: true, thoughtSignature: 'next-signature' },
              { text: 'Second answer' },
            ),
            userText('Third'),
          ],
        }),
      );

      const next = lastCall().req;
      expect(next.messages.slice(0, firstMessages.length)).toEqual(
        firstMessages,
      );
      expect(next.messages[3].content).toEqual([
        { type: 'thinking', thinking: '', signature: 'next-signature' },
        { type: 'text', text: 'Second answer' },
      ]);
      expect(next.thinking).toEqual(
        expect.objectContaining({
          block_binding: { prefix_mismatch_behavior: 'drop_block' },
        }),
      );
      expect(contents).toEqual(original);
    });

    // 【補足】完了済みのツール呼び出しターンでは、署名なし thinking を落としても tool_use と
    // 対応する tool_result の組は維持されることを確認する（組が崩れると API が 400 を返す）。
    it('cleans a completed native tool turn while preserving its tool exchange', async () => {
      const { req } = await send(nativeCfg('claude-opus-5-5'), {
        contents: [
          userText('Run tool'),
          content(
            'model',
            { text: 'unsigned reasoning', thought: true },
            fnCall('tool', {}, 't1'),
          ),
          content('user', fnResponse('tool', { output: 'ok' }, 't1')),
          modelText('Finished'),
          userText('Next'),
        ],
      });

      expect(req.messages[1].content).toEqual([
        { type: 'tool_use', id: 't1', name: 'tool', input: {} },
      ]);
      expect(req.messages[2].content).toEqual([
        expect.objectContaining({ type: 'tool_result', tool_use_id: 't1' }),
      ]);
    });

    // 【補足】ネイティブのツールループ中の前段ステップに署名なし thinking がある場合は、空ブロックの掃除より前に
    // 「thinking signature」エラーで失敗し、SDK を呼ばない（送れば必ず 400 になる要求を送らない）ことを確認する。
    it('rejects an unsigned earlier step in a native tool loop before empty-block cleanup', async () => {
      await expect(
        sendWithBaseUrl(NATIVE, [
          userText('Run tools'),
          content(
            'model',
            { text: '', thought: true },
            fnCall('first', {}, 't1'),
          ),
          content('user', fnResponse('first', { output: 'ok' }, 't1')),
          content(
            'model',
            {
              text: 'signed reasoning',
              thought: true,
              thoughtSignature: 'sig',
            },
            fnCall('second', {}, 't2'),
          ),
          content('user', fnResponse('second', { output: 'ok' }, 't2')),
        ]),
      ).rejects.toThrow('thinking signature');
      expect(createImpl).not.toHaveBeenCalled();
    });

    // 【補足】4.6 より前のモデルを厳格なプロキシ経由で使う場合は、署名なし thinking に空の署名を補う。
    it('fills an empty signature for unsigned history through a strict non-4.6 proxy', async () => {
      // Pre-4.6 model through a non-native, non-DeepSeek proxy: the strict
      // backend (verified against SGLang v0.5.19, #11772; llama.cpp/vLLM
      // expected to behave the same but untested) accepts an empty
      // signature, so we fill `signature: ''` instead of shipping a
      // `thinking` block with no `signature` field (HTTP 400). Unlike 4.6+
      // the block is filled rather than dropped.
      // https://github.com/QwenLM/qwen-code/issues/11772
      // 4.6 より前のモデルを、ネイティブでも DeepSeek でもないプロキシ経由で使う場合: 厳格なバックエンド
      // （SGLang v0.5.19 で確認済み、#11772。llama.cpp/vLLM も同じ挙動と思われるが未検証）は空の署名を
      // 受け付けるので、`signature` フィールドの無い `thinking` ブロック（HTTP 400 になる）を送る代わりに
      // `signature: ''` を補う。4.6+ と違い、ブロックは捨てずに補完する。
      const request = (
        await send(
          nativeCfg('claude-opus-4-5', {
            baseUrl: 'https://internal-proxy.example/anthropic',
          }),
          { contents: unsignedThinkingConversation },
        )
      ).req;

      expect(request.messages[1]).toEqual({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'unsigned reasoning', signature: '' },
          { type: 'text', text: 'Visible answer' },
        ],
      });
    });

    it('fills an empty signature for unsigned history when the request has thinking off', async () => {
      // The #11772 repro shape: forked consumers (auto-memory extraction,
      // prompt suggestions, skill review) send
      // `thinkingConfig: { includeThoughts: false }`, so the outgoing
      // request carries no `thinking` parameter at all — yet they replay
      // history whose thinking blocks never got a signature. The fill must
      // repair those blocks independent of the outgoing `thinking` config.
      // https://github.com/QwenLM/qwen-code/issues/11772
      // #11772 の再現形: 派生した利用者（自動メモリ抽出、プロンプト候補、スキルレビュー）は
      // `thinkingConfig: { includeThoughts: false }` を送るので、送信リクエストには `thinking` パラメータが
      // 一切無い — それでも、thinking ブロックに署名が付いていない履歴を再送する。補完処理は送信側の
      // `thinking` 設定とは無関係にそれらのブロックを修復しなければならない。
      const request = (
        await send(
          nativeCfg('claude-opus-4-5', {
            baseUrl: 'https://internal-proxy.example/anthropic',
          }),
          {
            contents: unsignedThinkingConversation,
            config: { thinkingConfig: { includeThoughts: false } },
          },
        )
      ).req;

      expect(request.thinking).toBeUndefined();
      expect(request.messages[1]).toEqual({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'unsigned reasoning', signature: '' },
          { type: 'text', text: 'Visible answer' },
        ],
      });
    });

    it('leaves unsigned history byte-identical for 4.6 through a proxy when thinking is off', async () => {
      // 4.6+ quadrant with thinking off: the fill is excluded (that
      // quadrant is owned by `dropUnsignedAssistantThinking`), and the drop
      // does not run either (it requires the outgoing `thinking`) — so the
      // block ships exactly as it did before this PR: unsigned. The two
      // passes stay disjoint, so the 4.6+ wire shape never changes.
      // https://github.com/QwenLM/qwen-code/issues/11772
      // 4.6+ で thinking オフの象限: 補完処理は対象外（この象限は `dropUnsignedAssistantThinking` の担当）で、
      // 削除処理も動かない（送信側の `thinking` が必要なため）— よってブロックはこの PR 以前と全く同じく
      // 署名なしのまま送られる。2 つの処理は互いに重ならないので、4.6+ の送信形式は決して変わらない。
      const request = (
        await send(
          nativeCfg('claude-opus-4-6', {
            baseUrl: 'https://internal-proxy.example/anthropic',
          }),
          {
            contents: unsignedThinkingConversation,
            config: { thinkingConfig: { includeThoughts: false } },
          },
        )
      ).req;

      expect(request.thinking).toBeUndefined();
      expect(request.messages[1]).toEqual({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'unsigned reasoning' },
          { type: 'text', text: 'Visible answer' },
        ],
      });
    });

    // 【補足】ネイティブでもプロキシでも、署名なし thinking を含むツール呼び出しターンは
    // 送信前にエラーで失敗させる（tool_use を含むターンの thinking は落とせないため）。
    it.each([NATIVE, PROXY])(
      'fails before sending an unsigned tool-use turn at %s',
      async (baseUrl) => {
        const toolUseConversation = [
          userText('Run tool'),
          content(
            'model',
            { text: 'unsigned reasoning', thought: true },
            fnCall('tool', {}, 't1'),
          ),
          content('user', fnResponse('tool', { output: 'ok' }, 't1')),
        ];

        await expect(
          sendWithBaseUrl(baseUrl, toolUseConversation),
        ).rejects.toThrow('thinking signature');
        expect(createImpl).not.toHaveBeenCalled();
      },
    );
  });

  // Regression: Anthropic rejects a thinking-enabled tool loop whose final
  // assistant turn doesn't begin with thinking, and the straight concatenation
  // in mergeConsecutiveAssistantMessages can put text first (see converter.ts
  // ensureLeadingAssistantThinking).
  // 回帰テスト: Anthropic は、thinking 有効時のツールループで、最後の assistant ターンが thinking で
  // 始まっていないと拒否する。mergeConsecutiveAssistantMessages での単純な連結ではテキストが先頭に来る
  // ことがある（converter.ts の ensureLeadingAssistantThinking を参照）。
  describe('manual-mode leading-thinking normalization', () => {
    // Two model turns merged into the latest assistant message; the first has
    // no leading thinking (adaptive mode permits that). t1 is answered: an
    // unanswered tool_use would get a synthetic 'Continue.' turn after it,
    // leaving it without a tool_result (the HTTP 400 shape).
    // 2 つのモデルターンが最新の assistant メッセージに結合される。1 つ目は先頭に thinking が無い
    // （adaptive モードではそれが許される）。t1 は応答済み: 未応答の tool_use の後には合成の 'Continue.' ターンが
    // 付き、tool_result の無い状態（HTTP 400 になる形）になってしまうため。
    const mergedToolTurns = () => [
      userText('Run tool'),
      modelText('Sure, one moment.'),
      content(
        'model',
        {
          text: 'reasoning about the tool call',
          thought: true,
          thoughtSignature: 'sig-1',
        },
        fnCall('tool', {}, 't1'),
      ),
      content('user', fnResponse('tool', { output: 'ok' }, 't1')),
    ];
    const latestAssistant = (req: SentRequest) =>
      req.messages.filter((m) => m.role === 'assistant').at(-1)!;

    // 【補足】manual モード（type: 'enabled'）では、結合後の最新 assistant ターンの先頭へ thinking を移動する。
    it.each<[string, string, ContentGeneratorConfig['reasoning'], number]>([
      // Explicit budget_tokens keeps claude-opus-4-6 on the manual shape.
      // 明示的な budget_tokens によって claude-opus-4-6 は manual 形式のままになる。
      [
        'reorders the latest assistant turn to lead with thinking under an explicit-budget (manual) configuration',
        'claude-opus-4-6',
        { budget_tokens: 42_000 },
        42_000,
      ],
      // The effort ladder also builds `{ type: 'enabled' }` for pre-4.6 ids,
      // and the gate reads the BUILT config's type, not budget_tokens.
      // effort の段階表も 4.6 より前の ID には `{ type: 'enabled' }` を組み立てる。判定は budget_tokens ではなく、
      // 組み立て後の設定の type を見る。
      [
        'reorders the latest assistant turn to lead with thinking under an effort-ladder (manual) configuration on a pre-4.6 model',
        'claude-opus-4-5',
        { effort: 'medium' },
        32_000,
      ],
    ])('%s', async (_title, model, reasoning, budget_tokens) => {
      const { req, headers } = await send(
        // Above budget_tokens: the real API requires budget_tokens <
        // max_tokens and nothing clamps the two, so a smaller value would
        // pass only because the client is mocked.
        // budget_tokens より大きくする: 実際の API は budget_tokens < max_tokens を要求し、両者を調整する
        // 処理は無いので、小さい値で通るのはクライアントがモックされているからに過ぎない。
        maxCfg(64_000, { model, baseUrl: NATIVE, reasoning }),
        { contents: mergedToolTurns() },
      );

      expect(req.thinking).toEqual({ type: 'enabled', budget_tokens });
      expect(headers['anthropic-beta']).toContain(THINKING_BETA);
      // Manual mode requires the merged turn to begin with thinking.
      // manual モードでは、結合されたターンが thinking で始まる必要がある。
      const [first, second, third] = latestAssistant(req).content;
      expect(first?.type).toBe('thinking');
      expect(first?.thinking).toBe('reasoning about the tool call');
      expect(first?.signature).toBe('sig-1');
      expect(second).toEqual({ type: 'text', text: 'Sure, one moment.' });
      expect(third?.type).toBe('tool_use');
    });

    // 【補足】adaptive モードでは並べ替えを行わず、時系列順（text → thinking → tool_use）のままにする。
    it('leaves the latest assistant turn in chronological order under adaptive thinking (no explicit budget)', async () => {
      // Guards the `thinking?.type === 'enabled'` gate: `!!thinking` would
      // reintroduce the hoist-every-thinking corruption on adaptive models,
      // which the manual cases can't catch. No budget: opus-4-6 is adaptive.
      // `thinking?.type === 'enabled'` という判定を守るためのテスト: `!!thinking` にすると adaptive モデルで
      // 「すべての thinking を先頭へ持ち上げる」破損が再発し、それは manual のケースでは検出できない。
      // 予算なしなので opus-4-6 は adaptive になる。
      const { req } = await send(nativeCfg('claude-opus-4-6'), {
        contents: mergedToolTurns(),
      });

      expect(req.thinking).toEqual(ADAPTIVE);
      expect(latestAssistant(req).content.map((b) => b.type)).toEqual([
        'text',
        'thinking',
        'tool_use',
      ]);
    });
  });

  // https://github.com/QwenLM/qwen-code/issues/3786: in thinking mode,
  // DeepSeek's anthropic API rejects a prior tool_use assistant turn without
  // a thinking block (plain-text turns are accepted unchanged).
  // https://github.com/QwenLM/qwen-code/issues/3786: thinking モードでは、DeepSeek の anthropic 互換 API は
  // thinking ブロックの無い過去の tool_use の assistant ターンを拒否する（素のテキストのターンはそのまま受け付ける）。
  describe('DeepSeek anthropic-compatible provider', () => {
    // The only shape that triggers DeepSeek's HTTP 400.
    // DeepSeek の HTTP 400 を引き起こす唯一の形。
    const toolUseConversation = [
      userText('Run tool'),
      content('model', fnCall('tool', {}, 't1')),
      content('user', fnResponse('tool', { output: 'ok' }, 't1')),
    ];
    // 【補足】toolOnlyAssistant: thinking を補わない場合の期待形。injectedAssistant: 空の thinking ブロック
    // （署名も空）を先頭に注入した場合の期待形。sendDeepSeek(): DeepSeek 向け設定で 1 回送る。
    const toolOnlyAssistant = {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't1', name: 'tool', input: {} }],
    };
    const injectedAssistant = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '', signature: '' },
        { type: 'tool_use', id: 't1', name: 'tool', input: {} },
      ],
    };
    const sendDeepSeek = async (
      overrides: Partial<ContentGeneratorConfig>,
      request: object = { contents: toolUseConversation },
    ) =>
      (
        await send(
          nativeCfg('deepseek-v4-pro', { baseUrl: DEEPSEEK, ...overrides }),
          request,
        )
      ).req;

    // 【補足】DeepSeek では署名なしの推論を捨てずに残し、空の署名を補って送る。
    it('preserves unsigned reasoning and fills its signature instead of dropping it', async () => {
      const req = await sendDeepSeek(
        {},
        {
          contents: [
            userText('First'),
            content(
              'model',
              { text: 'DeepSeek reasoning', thought: true },
              { text: 'Answer' },
            ),
            userText('Second'),
          ],
        },
      );

      expect(req.messages[1].content).toEqual([
        { type: 'thinking', thinking: 'DeepSeek reasoning', signature: '' },
        { type: 'text', text: 'Answer' },
      ]);
    });

    // 【補足】DeepSeek の判定（ホスト名が api.deepseek.com かそのサブドメイン、またはモデル名に deepseek を含む）
    // に該当する場合だけ、tool_use の assistant ターンへ空の thinking ブロックを注入することを確認する。
    // なりすましホスト（api.deepseek.com.evil.com）や Anthropic 本家には注入しない。
    it.each([
      [
        'injects empty thinking blocks on tool-use assistant turns when baseUrl is api.deepseek.com',
        'deepseek-v4-pro',
        DEEPSEEK,
        true,
      ],
      [
        'detects deepseek by model name even when baseUrl is different',
        'deepseek-v4-pro',
        'https://my-proxy.example.com/anthropic',
        true,
      ],
      [
        'matches regional DeepSeek subdomains (e.g. us.api.deepseek.com)',
        'unrelated-model',
        'https://us.api.deepseek.com/anthropic',
        true,
      ],
      [
        'does not inject empty thinking blocks for non-deepseek providers',
        'claude-test',
        NATIVE,
        false,
      ],
      [
        'does not match spoofed hostnames like api.deepseek.com.evil.com',
        'claude-test',
        'https://api.deepseek.com.evil.com/anthropic',
        false,
      ],
    ])('%s', async (_title, model, baseUrl, injected) => {
      const req = await sendDeepSeek({ model, baseUrl });
      expect(req.messages[1]).toEqual(
        injected ? injectedAssistant : toolOnlyAssistant,
      );
    });

    it('does not inject when reasoning is explicitly disabled', async () => {
      // Without top-level `thinking`, synthetic thinking blocks would be a
      // protocol violation even on a confirmed-DeepSeek tool-use turn.
      // トップレベルの `thinking` が無い場合、合成した thinking ブロックは、DeepSeek と確定した tool_use の
      // ターンであってもプロトコル違反になる。
      const req = await sendDeepSeek({ reasoning: false });

      expect(req).toEqual(NO_THINKING);
      expect(req.messages[1]).toEqual(toolOnlyAssistant);
    });

    it('strips real thought parts from assistant history when reasoning is disabled', async () => {
      // suggestionGenerator / forkedAgent: history may still carry thought
      // parts that would replay as thinking blocks, the same mismatch.
      // suggestionGenerator / forkedAgent: 履歴には thinking ブロックとして再送されてしまう thought パートが
      // 残っていることがあり、同じ不整合になる。
      const req = await sendDeepSeek(
        { reasoning: false },
        {
          contents: [
            userText('Hi'),
            content(
              'model',
              { text: 'real reasoning', thought: true, thoughtSignature: 's1' },
              { text: 'Hello!' },
            ),
            userText('Bye'),
          ],
        },
      );

      expect(req).toEqual(NO_THINKING);
      expect(req.messages[1]).toEqual({
        role: 'assistant',
        content: [{ type: 'text', text: 'Hello!' }],
      });
    });

    it('reflects runtime model changes (no stale provider cache)', async () => {
      // Config.setModel() mutates the model in place; injection must follow a
      // switch to DeepSeek without re-creating the generator.
      // Config.setModel() はモデルをその場で書き換える。注入処理は、ジェネレーターを作り直さなくても
      // DeepSeek への切り替えに追従しなければならない。
      const config = maxCfg(500, { baseUrl: 'https://example.invalid' });
      const request = { contents: toolUseConversation };

      const { req, generator } = await send(config, request);
      expect(req.messages[1]).toEqual(toolOnlyAssistant);

      config.model = 'deepseek-chat';
      await generator.generateContent(hello(request));
      expect(lastCall().req.messages[1]).toEqual(injectedAssistant);
    });

    it('does not inject when request sets thinkingConfig.includeThoughts=false', async () => {
      // The same per-request override (suggestionGenerator / forkedAgent /
      // ArenaManager) must drop both `thinking` and `output_config`.
      // 同じリクエスト単位の上書き（suggestionGenerator / forkedAgent / ArenaManager）は、`thinking` と
      // `output_config` の両方を落とさなければならない。
      const req = await sendDeepSeek(
        { reasoning: { effort: 'medium' } },
        {
          contents: toolUseConversation,
          config: { thinkingConfig: { includeThoughts: false } },
        },
      );

      expect(req).toEqual(NO_THINKING);
      expect(req).toEqual(
        expect.not.objectContaining({ output_config: expect.anything() }),
      );
      expect(req.messages[1]).toEqual(toolOnlyAssistant);
    });
  });

  // 【補足】ストリーミング API（generateContentStream）のテスト群。SDK の create() が返す
  // 非同期イテレーター（SSE イベント列）を、Gemini 形式のチャンク列へ変換する処理を検証する。
  describe('generateContentStream', () => {
    // Opens a stream; returns its chunks and whatever error ends it.
    // ストリームを開き、そのチャンクと、ストリームを終わらせたエラー（あれば）を返す。
    const collectGeneratedStream = async (baseUrl?: string) => {
      const stream = await openStream(maxCfg(100, { baseUrl }));
      const chunks: GenerateContentResponse[] = [];
      let error: unknown;
      try {
        for await (const chunk of stream) chunks.push(chunk);
      } catch (caughtError) {
        error = caughtError;
      }
      return { chunks, error };
    };
    // The WeakMaps behind these live per module instance, so import them
    // afresh after resetModules().
    // これらの背後にある WeakMap はモジュールインスタンスごとに存在するので、resetModules() の後に
    // 改めて import する。
    // 【補足】getToolCallPreparations: チャンクに付いた「ツール呼び出し準備中」メタデータを取得する
    // （tool-call-preparation.ts）。getGenAiUsageProvenance: 使用量（usage）の出所情報を取得する
    // （telemetry/gen-ai-usage.ts）。
    const importPreparations = async () =>
      (await import('../tool-call-preparation.js')).getToolCallPreparations;
    const importProvenance = async () =>
      (await import('../../telemetry/gen-ai-usage.js')).getGenAiUsageProvenance;
    // Stubs the SDK's stream source, then collects as above.
    // SDK のストリームの供給元をスタブし、上と同様に収集する。
    const collectFrom = (source: unknown, baseUrl?: string) => {
      createImpl.mockResolvedValue(source);
      return collectGeneratedStream(baseUrl);
    };
    const collectEvents = (...events: unknown[]) =>
      collectFrom(streamOf(...events));
    const collectThenThrow = (error: unknown, ...events: unknown[]) =>
      collectFrom(throwAfter(error, ...events));
    // Stubs one successful stream of `events`, then opens and collects it.
    // `events` の成功ストリームを 1 つスタブし、開いて収集する。
    const streamChunks = async (
      config: ContentGeneratorConfig,
      ...events: unknown[]
    ) => {
      createImpl.mockResolvedValue(streamOf(...events));
      return collect(await openStream(config));
    };
    // 【補足】プロキシ経由の Claude Opus 5.5（block_binding 対象）でストリームを開くヘルパー。
    const openOpus55Proxy = () =>
      openStream(
        {
          model: 'claude-opus-5-5',
          apiKey: 'test-key',
          baseUrl: PROXY,
          samplingParams: { max_tokens: 100 },
        },
        { model: 'claude-opus-5-5', contents: 'Hi' },
      );

    // 【補足】プロキシが block_binding を拒否した場合、ストリーム作成時（create() の reject）でも
    // ストリーム読み出し時（最初の next() で throw）でも、block_binding を外して 1 回再試行することを確認する。
    it.each(['creation', 'stream'])(
      'retries an unsupported proxy binding at %s',
      async (stage) => {
        const unsupported = status400(BINDING_REJECTION);
        if (stage === 'creation') {
          createImpl.mockRejectedValueOnce(unsupported);
        } else {
          createImpl.mockResolvedValueOnce({
            [Symbol.asyncIterator]: () => ({
              next: async () => {
                throw unsupported;
              },
            }),
          });
        }
        createImpl.mockResolvedValueOnce(
          streamOf(
            messageStart({ input_tokens: 1 }, 'claude-opus-5-5'),
            textDelta(0, 'ok'),
            messageDelta('end_turn', 1),
          ),
        );

        const chunks = await collect(await openOpus55Proxy());

        expect(chunks.some((chunk) => chunk.text === 'ok')).toBe(true);
        expect(createImpl).toHaveBeenCalledTimes(2);
        expect(sentBody(0).thinking).toHaveProperty('block_binding');
        expect(sentBody(1).thinking).not.toHaveProperty('block_binding');
      },
    );

    // 【補足】すでに assistant の内容（テキスト）を呼び出し元へ yield した後は、重複出力を避けるため
    // 再試行せずにエラーをそのまま伝えることを確認する。
    it('does not retry a stream after yielding assistant content', async () => {
      createImpl.mockResolvedValue(
        throwAfter(status400(BINDING_REJECTION), textDelta(0, 'partial')),
      );
      const stream = await openOpus55Proxy();
      const chunks: GenerateContentResponse[] = [];

      await expect(async () => {
        for await (const chunk of stream) chunks.push(chunk);
      }).rejects.toThrow('block_binding');
      expect(chunks.some((chunk) => chunk.text === 'partial')).toBe(true);
      expect(createImpl).toHaveBeenCalledTimes(1);
    });

    // 【補足】本物の SDK（vi.importActual）に SSE の error イベントを返させ、normalizeStreamError() の変換を検証する。
    // ゲートウェイが 200 応答の SSE 本文内に埋め込む「Streaming error: 404: Rate limit exceeded on Anthropic API.」
    // （type が api_error で、メッセージが完全一致）の場合だけ status 429 を付けてレート制限として扱い、
    // 元のエラーは cause に保持する。それ以外のメッセージや type では status を付けない。
    it.each([
      [
        'api_error',
        'Streaming error: 404: Rate limit exceeded on Anthropic API.',
        429,
      ],
      ['api_error', 'Streaming error: 404: Model not found.', undefined],
      ['api_error', 'Streaming error: 404: Account quota exceeded.', undefined],
      [
        'authentication_error',
        'Streaming error: 404: Rate limit exceeded on Anthropic API.',
        undefined,
      ],
      [
        'api_error',
        'Invalid prompt containing Rate limit exceeded on Anthropic API.',
        undefined,
      ],
    ])(
      'normalizes actual SDK SSE %s / %s to status %s',
      async (type, message, status) => {
        const { default: ActualAnthropic } =
          await vi.importActual<typeof import('@anthropic-ai/sdk')>(
            '@anthropic-ai/sdk',
          );
        const client = new ActualAnthropic({
          apiKey: 'test-key',
          maxRetries: 0,
          fetch: vi.fn().mockResolvedValue(
            new Response(
              `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message } })}\n\n`,
              {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              },
            ),
          ),
        });
        const stream = await client.messages.create({
          model: 'test-model',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'test' }],
          stream: true,
        });
        const { chunks, error } = await collectFrom(
          stream,
          'https://anthropic-proxy.example.test',
        );
        expect(chunks).toEqual([]);
        expect(error).toBeInstanceOf(Error);
        expect((error as { status?: number }).status).toBe(status);
        expect(isRateLimitError(error)).toBe(status === 429);
        if (status === 429) {
          expect(error).toHaveProperty('cause', expect.any(Error));
          expect((error as Error).cause).not.toHaveProperty('status', 429);
        }
      },
    );

    // 【補足】すでに明示的な HTTP ステータスを持つエラーは、メッセージがレート制限風でも書き換えずに
    // そのまま（同一オブジェクトで）投げ直すことを確認する。
    it.each([401, 404])(
      'preserves explicit status %s on stream errors',
      async (status) => {
        const original = Object.assign(
          new Error(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'api_error',
                message:
                  'Streaming error: 404: Rate limit exceeded on Anthropic API.',
              },
            }),
          ),
          { status },
        );
        const { error } = await collectFrom(throwAfter(original));
        expect(error).toBe(original);
        expect(isRateLimitError(error)).toBe(false);
      },
    );

    // 【補足】ツール呼び出しの「準備中」メタデータ（callId と toolName）が、関数呼び出しチャンクより前の
    // 最初のチャンクに付くことを確認する。UI がツール引数のストリーミング中に「準備中」表示を出すために使う。
    // また関数呼び出しは content_block_stop ではなく message_delta（stop_reason: tool_use）の処理時点で
    // 1 回だけ出力されることも、getter で処理中のイベント種別を記録して検証している。
    it.each([
      {
        case: 'multi-delta arguments',
        jsonParts: ['{"file_path":', '"a.sql"}'],
        expectedArgs: { file_path: 'a.sql' },
        expectedEmission: 'message_delta',
      },
      {
        case: 'empty arguments',
        jsonParts: [''],
        expectedArgs: {},
        expectedEmission: 'message_delta',
      },
    ])(
      'emits tool preparation metadata before a function call with $case',
      async ({ jsonParts, expectedArgs, expectedEmission }) => {
        const getToolCallPreparations = await importPreparations();
        let currentEvent = '';
        // Reading `type` records which event the generator is handling.
        // `type` を読み取ることで、ジェネレーターがどのイベントを処理しているかを記録する。
        const tracked = (event: SseEvent) => ({
          ...event,
          get type() {
            currentEvent = event.type;
            return event.type;
          },
        });
        createImpl.mockResolvedValue(
          streamOf(
            messageStart(),
            toolStart(0, 'call-1', 'read_file'),
            ...jsonParts.map((partialJson) => jsonDelta(0, partialJson)),
            tracked(blockStop(0)),
            tracked(messageDelta('tool_use', 5)),
            { type: 'message_stop' },
          ),
        );

        const chunks: GenerateContentResponse[] = [];
        let eventWhenFunctionCallEmitted: string | undefined;
        for await (const chunk of await openStream()) {
          chunks.push(chunk);
          if (chunk.functionCalls) eventWhenFunctionCallEmitted = currentEvent;
        }

        expect(getToolCallPreparations(chunks[0]!)).toEqual([
          { callId: 'call-1', toolName: 'read_file' },
        ]);
        const functionCallChunks = chunks.filter(
          (chunk) => chunk.functionCalls,
        );
        expect(functionCallChunks).toHaveLength(1);
        expect(eventWhenFunctionCallEmitted).toBe(expectedEmission);
        expect(functionCallChunks[0]!.functionCalls).toEqual([
          { id: 'call-1', name: 'read_file', args: expectedArgs },
        ]);
      },
    );

    // 【補足】引数が空のツール呼び出しの後に並列のツール呼び出しが続く場合、stop_reason（tool_use）で
    // 確定するまで出力を保留し、最終的に両方を正しい順序で出力することを確認する。
    it('defers parallel tool calls after empty arguments until the stop reason confirms them', async () => {
      const { chunks, error } = await collectEvents(
        ...toolBlock(0, 'call-empty', 'list_directory', ''),
        ...toolBlock(1, 'call-full', 'read_file', READ_A),
        messageDelta('tool_use', 5),
      );

      expect(error).toBeUndefined();
      expect(fnCalls(chunks)).toEqual([
        { id: 'call-empty', name: 'list_directory', args: {} },
        readCall('call-full'),
      ]);
    });

    // 【補足】ストリーム途中の失敗（再試行可能なソケット切断、ステータスの無いゲートウェイエラー等）の扱いの表形式テスト。
    // 【補足】途中失敗が「再試行・修復可能」なものであれば、エラーを投げ直す前に、すでに閉じた（引数が完全な）
    // 有効なツール呼び出しを先に呼び出し元へ解放（emit）することを確認する。完了済みの作業を無駄にしないため。
    it.each([
      { case: 'a retryable socket cut', error: resetByPeer() },
      {
        // A gateway error frame in an already-200 stream: no status and no
        // allow-listed socket code, only the provider's request id. LlmChat's
        // mid-stream boundary admits it, so the release gate does too (the
        // scheduler's repair flow takes over, as after a socket cut). A socket
        // code at any cause level would make it transport and skip the
        // status-less disjunct.
        // すでに 200 で始まったストリーム内のゲートウェイのエラーフレーム: ステータスも許可リストにある
        // ソケットのコードも無く、あるのはプロバイダーのリクエスト ID だけ。LlmChat のストリーム途中の境界判定は
        // これを受け入れるので、解放（release）の判定も受け入れる（ソケット切断後と同様、スケジューラーの修復フローが
        // 引き継ぐ）。いずれかの cause の階層にソケットのコードがあると transport 扱いになり、
        // ステータス無しの条件は評価されない。
        case: 'a status-less upstream error the provider traced with a request id',
        error: Object.assign(new Error("'id'"), {
          code: 'KeyError',
          requestID: 'req-1',
        }),
      },
    ])(
      'releases closed valid tool calls before rethrowing $case',
      async ({ error: upstreamError }) => {
        const { chunks, error } = await collectThenThrow(
          upstreamError,
          ...toolBlock(0, 'call-complete', 'read_file', READ_A),
        );

        expect(fnCalls(chunks)).toEqual([readCall('call-complete')]);
        expect(error).toBe(upstreamError);
      },
    );

    // 【補足】HTTP エラー（402 など）、中断（AbortError）、ストリーム再試行の許可リスト外の通信エラー
    // （ECONNREFUSED）の場合は、閉じたツール呼び出しも解放せずにエラーを投げ直すことを確認する。
    // 不完全なターンでツールを実行してしまうのを防ぐため。
    it.each([
      {
        case: 'an HTTP provider error',
        error: Object.assign(new Error('credit balance is too low'), {
          status: 402,
        }),
      },
      {
        case: 'an abort',
        error: Object.assign(new Error('aborted'), { name: 'AbortError' }),
      },
      {
        case: 'a transport error outside the stream-retry allow-list',
        error: Object.assign(new Error('connection refused'), {
          code: 'ECONNREFUSED',
        }),
      },
    ])(
      'does not release a closed call before rethrowing $case',
      async ({ error }) => {
        const result = await collectThenThrow(
          error,
          ...toolBlock(0, 'call-complete', 'run_shell_command', PWD),
        );

        expect(fnCalls(result.chunks)).toEqual([]);
        expect(result.error).toBe(error);
      },
    );

    // 【補足】同じターン内に、引数が途中までのまま開いているツールブロックがある場合は、
    // 閉じた兄弟ツールも解放しない（ターン全体が不完全なため）。
    it('does not release a closed call when an upstream error leaves a sibling tool block open', async () => {
      const networkError = resetByPeer();
      const { chunks, error } = await collectThenThrow(
        networkError,
        ...toolBlock(0, 'call-complete', 'run_shell_command', PWD),
        toolStart(1, 'call-truncated', 'run_shell_command'),
        jsonDelta(1, TRUNCATED),
      );

      expect(fnCalls(chunks)).toEqual([]);
      expect(error).toBe(networkError);
    });

    // 【補足】兄弟のツールブロックが不正な引数（空、壊れた JSON、オブジェクト以外のルート）で閉じた場合も、
    // 有効なツール呼び出しを解放しない。
    it.each([
      { case: 'empty arguments', partialJson: '' },
      { case: 'malformed arguments', partialJson: '{"command":' },
      { case: 'a non-object argument root', partialJson: '[]' },
    ])(
      'does not release a closed call before an upstream error when a sibling closes with $case',
      async ({ partialJson }) => {
        const networkError = resetByPeer();
        const { chunks, error } = await collectThenThrow(
          networkError,
          ...toolBlock(0, 'call-complete', 'run_shell_command', PWD),
          ...toolBlock(1, 'call-invalid', 'run_shell_command', partialJson),
        );

        expect(fnCalls(chunks)).toEqual([]);
        expect(error).toBe(networkError);
      },
    );

    // 【補足】stop_reason が max_tokens（出力上限到達）で引数が途中のツール呼び出しがある場合は、
    // どのツール呼び出しも出力せず、テキストだけを出して finishReason を MAX_TOKENS にする。
    // 上位の「出力上限からの回復」処理（max-token recovery）に委ねるため。
    it('routes an unterminated tool call through max-token recovery without emitting the batch', async () => {
      const { chunks, error } = await collectEvents(
        textStart(2),
        textDelta(2, 'partial response'),
        blockStop(2),
        ...toolBlock(0, 'call-full', 'run_shell_command', PWD),
        toolStart(1, 'call-truncated', 'run_shell_command'),
        jsonDelta(1, TRUNCATED),
        messageDelta('max_tokens', 100),
      );

      expect(error).toBeUndefined();
      expect(textsOf(chunks).join('')).toContain('partial response');
      expect(fnCalls(chunks)).toEqual([]);
      expect(lastFinish(chunks)).toBe(FinishReason.MAX_TOKENS);
    });

    // 【補足】max_tokens で途中切れになった様々な引数の形（空・閉じていない文字列/オブジェクト・値の欠落・
    // 末尾カンマ）でも、呼び出しを出力せず MAX_TOKENS で終えることを確認する。
    it.each([
      { case: 'an empty argument buffer', partialJson: '' },
      { case: 'an unterminated string', partialJson: TRUNCATED },
      { case: 'an unclosed object', partialJson: '{"command":"pwd"' },
      { case: 'a missing argument value', partialJson: '{"command":' },
      { case: 'a trailing comma', partialJson: '{"command":"pwd",}' },
    ])(
      'routes $case through max-token recovery without emitting a call',
      async ({ partialJson }) => {
        const { chunks, error } = await collectEvents(
          ...toolBlock(0, 'call-truncated', 'run_shell_command', partialJson),
          messageDelta('max_tokens', 100),
        );

        expect(error).toBeUndefined();
        expect(fnCalls(chunks)).toEqual([]);
        expect(lastFinish(chunks)).toBe(FinishReason.MAX_TOKENS);
      },
    );

    // 【補足】引数の JSON 自体は完全でもルートがオブジェクトでない（配列・null・数値）場合は、
    // max_tokens であっても回復対象ではなく MALFORMED_TOOL_CALL エラーとして扱う。
    it.each(['[]', 'null', '42'])(
      'rejects a non-object argument root under max_tokens: %s',
      async (partialJson) => {
        const { chunks, error } = await collectEvents(
          ...toolBlock(0, 'call-invalid', 'run_shell_command', partialJson),
          messageDelta('max_tokens', 100),
        );

        expect(error).toMatchObject(MALFORMED);
        expect(fnCalls(chunks)).toEqual([]);
        expect(
          chunks.some((chunk) =>
            chunk.candidates?.some(
              (candidate) => candidate.finishReason === FinishReason.MAX_TOKENS,
            ),
          ),
        ).toBe(false);
      },
    );

    // 【補足】max_tokens で終わっても、完全で空でない引数を持つツール呼び出しは出力する。
    it('emits a complete non-empty tool call even when the stop reason is max_tokens', async () => {
      const { chunks, error } = await collectEvents(
        ...toolBlock(0, 'call-complete', 'read_file', READ_A),
        messageDelta('max_tokens', 100),
      );

      expect(error).toBeUndefined();
      expect(fnCalls(chunks)).toEqual([readCall('call-complete')]);
      expect(lastFinish(chunks)).toBe(FinishReason.MAX_TOKENS);
    });

    // 【補足】stop_reason の時点でテキストブロックが閉じていなくても、完全なツール呼び出しは解放する。
    it('releases a complete tool call when a non-tool block remains open at the stop reason', async () => {
      const { chunks, error } = await collectEvents(
        ...toolBlock(0, 'call-complete', 'read_file', READ_A),
        textStart(1),
        textDelta(1, 'done'),
        messageDelta('tool_use', 5),
      );

      expect(error).toBeUndefined();
      expect(fnCalls(chunks)).toEqual([readCall('call-complete')]);
    });

    // 【補足】保留中のツール呼び出しが無ければ、end_turn で通常終了（STOP）する。
    it('accepts a stop reason when no tool calls are pending', async () => {
      const { chunks, error } = await collectEvents(
        textStart(0),
        textDelta(0, 'done'),
        blockStop(0),
        messageDelta('end_turn', 1),
      );

      expect(error).toBeUndefined();
      expect(fnCalls(chunks)).toEqual([]);
      expect(lastFinish(chunks)).toBe(FinishReason.STOP);
    });

    // 【補足】stop_reason が refusal（拒否）で stop_details にカテゴリがある場合、finishReason を SAFETY にし、
    // カテゴリを含む定型の説明文を finishMessage に入れることを確認する（プロバイダー作成の説明文は使わない）。
    it('surfaces a refusal stop-details category', async () => {
      const { chunks, error } = await collectEvents(
        messageDelta(
          'refusal',
          1,
          {},
          {
            type: 'refusal',
            category: 'cyber',
            explanation: 'Provider-authored explanation',
          },
        ),
      );

      expect(error).toBeUndefined();
      expect(lastFinish(chunks)).toBe(FinishReason.SAFETY);
      expect(
        chunks.flatMap((chunk) => chunk.candidates ?? []).at(-1)?.finishMessage,
      ).toBe('Response refused due to cyber-related safety policy.');
    });

    // 【補足】ツールブロックが開いたままストリームが終わる/ターンが確定した場合は、MALFORMED_TOOL_CALL エラーにし、
    // 閉じた兄弟ツール呼び出しも出力しないことを確認する。
    it.each([
      [
        'rejects an open tool-use block after assistant payload at end of stream',
        [
          textStart(1),
          textDelta(1, 'partial response'),
          blockStop(1),
          toolStart(0, 'call-open', 'run_shell_command'),
          jsonDelta(0, PWD),
        ],
      ],
      [
        'rejects a confirmed turn with an open tool-use block without releasing closed siblings',
        [
          ...toolBlock(0, 'call-complete', 'run_shell_command', PWD),
          toolStart(1, 'call-open', 'run_shell_command'),
          jsonDelta(1, '{"command":"whoami"}'),
          messageDelta('tool_use', 100),
        ],
      ],
    ])('%s', async (_title, events) => {
      const { chunks, error } = await collectEvents(...events);

      expect(error).toMatchObject(MALFORMED);
      expect(fnCalls(chunks)).toEqual([]);
    });

    // 【補足】max_tokens 以外（stop_reason 無し・end_turn・tool_use）で引数が不正なツール呼び出しは、
    // 関数呼び出しを出力せず MALFORMED_TOOL_CALL エラーにする。空の引数でも tool_use 以外で確定した場合は不正扱い。
    it.each([
      {
        case: 'an empty argument buffer without a finish reason',
        partialJson: '',
        stopReason: undefined,
      },
      {
        case: 'an empty argument buffer confirmed by end_turn',
        partialJson: '',
        stopReason: 'end_turn',
      },
      {
        case: 'a malformed argument buffer without a finish reason',
        partialJson: '{"command":',
        stopReason: undefined,
      },
      {
        case: 'a non-object argument root without a finish reason',
        partialJson: '[]',
        stopReason: undefined,
      },
      {
        case: 'an unterminated string',
        partialJson: TRUNCATED,
        stopReason: 'tool_use',
      },
      {
        case: 'an unclosed object',
        partialJson: '{"command":"pwd"',
        stopReason: 'tool_use',
      },
      {
        case: 'a missing argument value',
        partialJson: '{"command":',
        stopReason: 'tool_use',
      },
      {
        case: 'a trailing comma',
        partialJson: '{"command":"pwd",}',
        stopReason: 'tool_use',
      },
      { case: 'an array root', partialJson: '[]', stopReason: 'tool_use' },
      { case: 'a null root', partialJson: 'null', stopReason: 'tool_use' },
      { case: 'a numeric root', partialJson: '42', stopReason: 'tool_use' },
    ])(
      'rejects tool arguments with $case without emitting a function call',
      async ({ partialJson, stopReason }) => {
        const { chunks, error } = await collectEvents(
          ...toolBlock(0, 'call-invalid', 'run_shell_command', partialJson),
          ...(stopReason ? [messageDelta(stopReason, 100)] : []),
          { type: 'message_stop' },
        );

        expect(error).toMatchObject(MALFORMED);
        expect(fnCalls(chunks)).toEqual([]);
      },
    );

    // 【補足】複数ツールが並行してストリームされる場合、各ツールの準備中メタデータが content_block_start に
    // 対応するチャンク（index 0, 1）で先に出て、その後に関数呼び出しが順に出る（index 2, 3）ことを確認する。
    it('emits preparations before both function calls in a multi-tool stream', async () => {
      const getToolCallPreparations = await importPreparations();
      const chunks = await streamChunks(
        maxCfg(100),
        toolStart(0, 'call-1', 'read_file'),
        toolStart(1, 'call-2', 'run_shell_command'),
        jsonDelta(0, READ_A),
        blockStop(0),
        jsonDelta(1, PWD),
        blockStop(1),
        messageDelta('tool_use', 5),
      );

      // Tags each item with the index of the chunk that carried it.
      // 各要素に、それを運んだチャンクのインデックスを付ける。
      // 【補足】`<T extends object>` はジェネリクス（Java の <T extends Object> 相当）。
      const indexed = <T extends object>(
        of: (chunk: GenerateContentResponse) => readonly T[],
      ) =>
        chunks.flatMap((chunk, index) =>
          of(chunk).map((x) => ({ ...x, index })),
        );
      expect(indexed(getToolCallPreparations)).toEqual([
        { callId: 'call-1', toolName: 'read_file', index: 0 },
        { callId: 'call-2', toolName: 'run_shell_command', index: 1 },
      ]);
      expect(indexed((chunk) => chunk.functionCalls ?? [])).toEqual([
        { ...readCall('call-1'), index: 2 },
        {
          id: 'call-2',
          name: 'run_shell_command',
          args: { command: 'pwd' },
          index: 3,
        },
      ]);
    });

    // 【補足】tool_use ブロックの id や name が欠落・空・文字列以外の場合は、準備中メタデータを出さないことを確認する。
    it.each([
      { label: 'id is missing', contentBlock: { name: 'read_file' } },
      { label: 'name is missing', contentBlock: { id: 'call-1' } },
      { label: 'id is empty', contentBlock: { id: '', name: 'read_file' } },
      { label: 'name is empty', contentBlock: { id: 'call-1', name: '' } },
      {
        label: 'id is not a string',
        contentBlock: { id: 42, name: 'read_file' },
      },
      {
        label: 'name is not a string',
        contentBlock: { id: 'call-1', name: 42 },
      },
    ])(
      'does not emit tool preparation metadata when $label',
      async ({ contentBlock }) => {
        const getToolCallPreparations = await importPreparations();
        const chunks = await streamChunks(
          maxCfg(100),
          blockStart(0, { type: 'tool_use', ...contentBlock, input: {} }),
          blockStop(0),
          messageDelta('tool_use', 1),
        );

        expect(
          chunks.every((chunk) => getToolCallPreparations(chunk).length === 0),
        ).toBe(true);
      },
    );

    // 【補足】ストリーム作成時（create() の reject）のエラーからも、プロキシの認証情報（user:pass）が伏せ字化されることを確認する。
    it('redacts proxy credentials from stream creation errors', async () => {
      createImpl.mockRejectedValue(
        new Error('407 via http://user:pass@proxy.local'),
      );

      await expect(openStream()).rejects.toThrow(
        '407 via http://<redacted>@proxy.local',
      );
    });

    // 【補足】長寿命の呼び出し元シグナルで 5 回ストリームを読み切っても、呼び出し元シグナルにリスナーが溜まらないことを確認する。
    it('does not leak abort listeners onto the caller signal across streamed requests', async () => {
      // Model the SDK leak: core.mjs fetchWithTimeout never removes the
      // 'abort' listener it adds to whatever signal it is handed.
      // SDK のリークを模す: core.mjs の fetchWithTimeout は、渡されたシグナルに追加した 'abort' リスナーを決して外さない。
      createImpl.mockImplementation(
        (_req: unknown, opts: { signal?: AbortSignal }) => {
          opts.signal?.addEventListener('abort', () => {});
          return streamOf(
            blockStart(0, { type: 'text' }),
            textDelta(0, 'Hello'),
            blockStop(0),
          );
        },
      );
      const generator = await newGenerator(maxCfg(100));

      // One long-lived caller signal, like a session-scoped controller.
      // セッション単位のコントローラーのような、長寿命の呼び出し元シグナル 1 つ。
      const callerAc = new AbortController();
      for (let i = 0; i < 5; i++) {
        const stream = await generator.generateContentStream(
          hello({ config: { abortSignal: callerAc.signal } }),
        );
        await drain(stream);
      }

      // Listeners land on short-lived children, aborted once a stream drains.
      // リスナーは短命の子シグナルに付き、子はストリームを読み切った時点で abort される。
      expectCallerSignalIsolated(callerAc);
    });

    // 【補足】ストリーム読み出し中（next() の reject）のエラーからも認証情報が伏せ字化されることを確認する。
    it('redacts proxy credentials from stream iteration errors', async () => {
      createImpl.mockResolvedValue({
        [Symbol.asyncIterator]: () => ({
          next: vi
            .fn()
            .mockRejectedValue(
              new Error('connect ECONNREFUSED token@proxy.local:8080'),
            ),
        }),
      });

      await expect(drain(await openStream())).rejects.toThrow(
        'connect ECONNREFUSED <redacted>@proxy.local:8080',
      );
    });

    // 【補足】内容を出力した後にストリームが失敗しても、message_start で受け取った使用量（入力・キャッシュ読み取り・
    // キャッシュ作成トークン）が最初のチャンクに保持されることを確認する。promptTokenCount は
    // input(2) + cache_read(3) + cache_creation(4) = 9。
    it('preserves message_start usage when the stream fails after content', async () => {
      const getGenAiUsageProvenance = await importProvenance();
      createImpl.mockResolvedValue(
        throwAfter(
          new Error('stream interrupted'),
          messageStart({
            input_tokens: 2,
            cache_read_input_tokens: 3,
            cache_creation_input_tokens: 4,
          }),
          textDelta(0, 'partial'),
        ),
      );
      const stream = await openStream();

      const chunks: GenerateContentResponse[] = [];
      await expect(async () => {
        for await (const chunk of stream) chunks.push(chunk);
      }).rejects.toThrow('stream interrupted');

      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.usageMetadata).toEqual({
        promptTokenCount: 9,
        cachedContentTokenCount: 3,
      });
      expect(getGenAiUsageProvenance(chunks[0]?.usageMetadata)).toEqual({
        cachedInputTokensReported: true,
        cacheCreationInputTokens: 4,
      });
    });

    // 【補足】ストリーミング要求に stream: true が付き、SSE イベントが次のように Gemini 形式のチャンクへ変換されることを確認する:
    //   text_delta → { text }、thinking_delta → { text, thought: true }、signature_delta → { thought, thoughtSignature }、
    //   tool_use → 準備中メタデータだけのチャンクの後に functionCall のチャンク、
    //   message_delta → finishReason と usageMetadata（使用量）を持つ最後のチャンク。
    // 使用量は message_delta 側の値（input 2、cache_read 7）で更新される。
    it('requests stream=true and converts streamed events into Gemini chunks', async () => {
      const getGenAiUsageProvenance = await importProvenance();
      const chunks = await streamChunks(
        maxCfg(123),
        messageStart({ cache_read_input_tokens: 2, input_tokens: 3 }),
        blockStart(0, { type: 'text' }),
        textDelta(0, 'Hello'),
        blockStop(0),
        blockStart(1, { type: 'thinking', signature: '' }),
        thinkingDelta(1, 'Think'),
        blockDelta(1, { type: 'signature_delta', signature: 'abc' }),
        blockStop(1),
        toolStart(2, 't1', 'tool'),
        jsonDelta(2, '{"x":'),
        jsonDelta(2, '1}'),
        blockStop(2),
        messageDelta('end_turn', 5, {
          input_tokens: 2,
          cache_read_input_tokens: 7,
        }),
        { type: 'message_stop' },
      );

      expect(lastCall().req).toEqual(expect.objectContaining({ stream: true }));

      const firstPart = (i: number) =>
        chunks[i]?.candidates?.[0]?.content?.parts?.[0];
      expect(firstPart(0)).toEqual({ text: 'Hello' }); // text （テキスト）
      expect(firstPart(1)).toEqual({ text: 'Think', thought: true }); // thinking （思考パート）
      expect(firstPart(2)).toEqual({ thought: true, thoughtSignature: 'abc' }); // signature （署名だけのパート）

      // The preparation-only chunk precedes the complete tool call chunk.
      // 準備中情報だけのチャンクが、完全なツール呼び出しのチャンクより前に来る。
      expect(chunks[3]?.functionCalls).toBeUndefined();
      expect(firstPart(4)).toEqual(fnCall('tool', { x: 1 }, 't1'));

      // Usage/finish chunks exist; check the last one.
      // 使用量/終了理由のチャンクが存在する。最後のものを確認する。
      const last = chunks[chunks.length - 1]!;
      expect(
        chunks.every((chunk) => chunk.modelVersion === 'claude-test'),
      ).toBe(true);
      expect(last.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
      expect(last.usageMetadata).toEqual({
        cachedContentTokenCount: 7,
        promptTokenCount: 9, // input(2) + cached(7) — Anthropic-true (input < cache_read) （入力(2) + キャッシュ(7) — Anthropic 本来の意味（input < cache_read）に従う）
        candidatesTokenCount: 5,
        totalTokenCount: 14,
      });
      expect(getGenAiUsageProvenance(last.usageMetadata)).toEqual({
        cachedInputTokensReported: true,
        cacheCreationInputTokens: undefined,
      });
    });

    // 【補足】cache_creation_input_tokens（キャッシュ作成トークン）もプロンプトトークン合計に加算されることを確認する。
    it('accumulates cache_creation_input_tokens through the streaming pipeline', async () => {
      // Mid-conversation `message_start` reports cache_read, cache_creation
      // and input; dropping cache_creation from the prompt total makes the
      // Footer under-report by exactly that many tokens.
      // 会話途中の `message_start` は cache_read、cache_creation、input を報告する。プロンプト合計から
      // cache_creation を落とすと、フッター（Footer）の表示がちょうどその分だけ過少になる。
      const getGenAiUsageProvenance = await importProvenance();
      const chunks = await streamChunks(
        maxCfg(123),
        messageStart({
          input_tokens: 2_500,
          cache_read_input_tokens: 32_088,
          cache_creation_input_tokens: 8_700,
        }),
        blockStart(0, { type: 'text' }),
        textDelta(0, 'ok'),
        blockStop(0),
        messageDelta('end_turn', 400),
        { type: 'message_stop' },
      );

      const last = chunks[chunks.length - 1]!;
      expect(last.usageMetadata).toEqual({
        // 2,500 + 32,088 + 8,700; cachedContentTokenCount is cache_read only.
        // 2,500 + 32,088 + 8,700。cachedContentTokenCount は cache_read のみ。
        promptTokenCount: 43_288,
        candidatesTokenCount: 400,
        totalTokenCount: 43_688,
        cachedContentTokenCount: 32_088,
      });
      expect(getGenAiUsageProvenance(last.usageMetadata)).toEqual({
        cachedInputTokensReported: true,
        cacheCreationInputTokens: 8_700,
      });
    });

    // 【補足】ストリームが model を含まない場合、要求したモデル名で補完せず modelVersion を undefined のままにする。
    // 実際に応答したモデルと異なる名前を記録してしまうのを防ぐため。
    it('does not substitute the requested model when a stream omits it', async () => {
      const chunks = await streamChunks(
        maxCfg(123, { model: 'requested-model' }),
        {
          type: 'message_start',
          message: { id: 'msg-1', usage: { input_tokens: 1 } },
        },
        textDelta(0, 'ok'),
        messageDelta('end_turn', 1),
      );
      expect(chunks).not.toHaveLength(0);
      expect(chunks.every((chunk) => chunk.modelVersion === undefined)).toBe(
        true,
      );
    });

    // 【補足】ストリームが空（SSE イベントが 1 つも無い）の場合、同じ要求を非ストリーミングで送り直す
    // フォールバック（probe）を行い、そこでプロバイダーの本当のエラー（400 quota exceeded）を表面化させることを確認する。
    // フォールバック要求には stream が無く、テレメトリでは「後続の要求」として報告される。
    it('falls back to non-streaming when the stream is empty and surfaces provider errors', async () => {
      createImpl
        // Empty stream: compatible gateways can return HTTP 200 with no SSE
        // events when the real failure body is only available non-streaming.
        // 空ストリーム: 互換ゲートウェイは、本当の失敗の本文が非ストリーミングでしか得られない場合に、
        // SSE イベントの無い HTTP 200 を返すことがある。
        .mockResolvedValueOnce(streamOf())
        .mockRejectedValueOnce(new Error('400 quota exceeded'));

      const stream = await openStream(maxCfg(123));

      await expect(drain(stream)).rejects.toThrow('400 quota exceeded');

      expect(createImpl).toHaveBeenCalledTimes(2);
      const [[streamingRequest], [fallbackRequest]] = createImpl.mock
        .calls as AnthropicCreateArgs[];
      expect(streamingRequest).toEqual(
        expect.objectContaining({ stream: true }),
      );
      expect(fallbackRequest).not.toHaveProperty('stream');
      expect(mockReportAnthropicFollowingRequest).toHaveBeenCalledWith(
        fallbackRequest,
        undefined,
      );
    });

    // The probe regressions below need the stream guards ON: an ambient
    // `QWEN_STREAM_*=0` in the shell must not switch them off.
    // 以下の probe（フォールバックの非ストリーミング要求）の回帰テストでは、ストリームのガード
    // （アイドルタイムアウト・最大存続時間）を有効にしておく必要がある: シェル環境に `QWEN_STREAM_*=0` が
    // あっても、それらが無効化されてはならない。
    // 【補足】vi.stubEnv(name, undefined) で環境変数を未設定扱いにし、終了後に unstubAllEnvs で元に戻す。
    // abortError() はブラウザ/Node の中断エラーと同じ name（AbortError）を持つエラーを作る。
    const withGuardsOn = async (body: () => Promise<void>) => {
      vi.stubEnv(QWEN_STREAM_IDLE_TIMEOUT_MS_ENV, undefined);
      vi.stubEnv(QWEN_STREAM_MAX_LIFETIME_MS_ENV, undefined);
      try {
        await body();
      } finally {
        vi.unstubAllEnvs();
      }
    };
    const abortError = () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      return abortErr;
    };

    it('keeps the fallback probe signal live after the drain abort (no spurious AbortError)', async () => {
      // The stream guard aborts the per-request controller once the source
      // drains, before the probe runs; inheriting it would surface a spurious
      // AbortError instead of the provider's real 402. Like the SDK, `create`
      // rejects an aborted signal at call time.
      // ストリームのガードは、供給元を読み切った時点で（probe が走る前に）リクエスト単位のコントローラーを
      // abort する。それを継承してしまうと、プロバイダーの本当の 402 の代わりに見せかけの AbortError が
      // 表面化してしまう。SDK と同様、`create` は呼び出し時点で abort 済みのシグナルを拒否する。
      await withGuardsOn(async () => {
        createImpl
          .mockResolvedValueOnce(streamOf()) // empty: drains at once （空: 即座に読み切られる）
          .mockImplementationOnce(
            (_req: unknown, opts: { signal?: AbortSignal }) =>
              Promise.reject(
                opts?.signal?.aborted
                  ? abortError()
                  : new Error('402 credit balance is too low'),
              ),
          );

        const stream = await openStream(maxCfg(123));

        await expect(drain(stream)).rejects.toThrow(
          '402 credit balance is too low',
        );
        expect(createImpl).toHaveBeenCalledTimes(2);
      });
    });

    // 【補足】probe 実行中に呼び出し元がキャンセルした場合は、probe も中断されることを確認する。
    it('aborts the fallback probe when the caller signal cancels mid-probe', async () => {
      // The probe's signal is a child of the caller's, so a Ctrl-C during the
      // probe (a 200-but-empty quota response) aborts it instead of spending
      // quota on a cancelled turn. Mutant: a child of `undefined` leaves the
      // hung probe unsettled and this fails on the timeout.
      // probe のシグナルは呼び出し元のシグナルの子なので、probe 中（200 だが空の、クォータ切れ応答）の Ctrl-C は
      // probe を中断し、キャンセルされたターンでクォータを消費しない。ミュータント（意図的に壊した実装）:
      // `undefined` の子にすると、ハングした probe が決着せず、このテストはタイムアウトで失敗する。
      await withGuardsOn(async () => {
        const callerAc = new AbortController();
        createImpl
          .mockResolvedValueOnce(streamOf()) // empty: drains at once （空: 即座に読み切られる）
          .mockImplementationOnce(
            // Hangs until its signal aborts, like an in-flight request.
            // 実行中のリクエストのように、シグナルが abort されるまでハングする。
            (_req: unknown, opts: { signal?: AbortSignal }) =>
              new Promise((_resolve, reject) => {
                const abortErr = abortError();
                if (opts?.signal?.aborted) {
                  reject(abortErr);
                  return;
                }
                opts?.signal?.addEventListener('abort', () => reject(abortErr));
              }),
          );

        const stream = await openStream(maxCfg(123), {
          config: { abortSignal: callerAc.signal },
        });
        const settled = drain(stream).catch((e: unknown) => e);

        // Cancel like a user once the probe is in flight.
        // probe が実行中になったら、ユーザーのようにキャンセルする。
        // 【補足】vi.waitFor() は条件が満たされるまでコールバックを繰り返し実行して待つ。
        await vi.waitFor(() => expect(createImpl).toHaveBeenCalledTimes(2));
        callerAc.abort();
        const err = await settled;
        expect((err as Error).name).toBe('AbortError');
        expect((err as Error).message).toBe('The operation was aborted');
      });
    });

    // 【補足】確定していない（閉じていない）ツールブロックだけがストリームの内容だった場合も、
    // 空ストリームと同様に非ストリーミングへフォールバックし、そのエラーを表面化させることを確認する。
    it.each([
      { case: 'an empty buffer', partialJson: '' },
      { case: 'a partial buffer', partialJson: '{"file_path":' },
    ])(
      'falls back to non-streaming when an unconfirmed tool block with $case is the only stream payload',
      async ({ partialJson }) => {
        createImpl
          .mockResolvedValueOnce(
            streamOf(
              toolStart(0, 'call-open', 'read_file'),
              jsonDelta(0, partialJson),
            ),
          )
          .mockRejectedValueOnce(new Error('402 credit balance is too low'));
        const { chunks, error } = await collectGeneratedStream();

        expect(error).toMatchObject({
          message: '402 credit balance is too low',
        });
        expect(fnCalls(chunks)).toEqual([]);
        expect(createImpl).toHaveBeenCalledTimes(2);
      },
    );

    // 【補足】空ストリーム（message_stop のみ）からのフォールバックが成功した場合、その非ストリーミング応答を
    // 1 つのチャンクに変換して返し、テレメトリでストリーミング試行に続く要求として紐付けることを確認する。
    it('converts the non-streaming fallback response when an empty stream is recoverable', async () => {
      const streamingAttempt = { generation: 1 };
      const fallbackAttempt = { generation: 2 };
      mockReportAnthropicRequest.mockReturnValueOnce(streamingAttempt);
      mockReportAnthropicFollowingRequest.mockReturnValueOnce(fallbackAttempt);
      createImpl
        .mockResolvedValueOnce(streamOf({ type: 'message_stop' }))
        .mockResolvedValueOnce({
          id: 'msg-fallback',
          model: 'claude-test',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'fallback ok' }],
          usage: { input_tokens: 3, output_tokens: 2 },
        });

      const chunks = await collect(await openStream(maxCfg(123)));

      expect(createImpl).toHaveBeenCalledTimes(2);
      const [fallbackRequest, fallbackOptions] = createImpl.mock
        .calls[1] as AnthropicCreateArgs;
      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.responseId).toBe('msg-fallback');
      expect(chunks[0]?.candidates?.[0]?.content?.parts).toEqual([
        { text: 'fallback ok' },
      ]);
      expect(chunks[0]?.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
      expect(mockReportAnthropicFollowingRequest).toHaveBeenCalledWith(
        fallbackRequest,
        streamingAttempt,
      );
      expect(mockReportAnthropicResponse).toHaveBeenCalledWith(
        fallbackAttempt,
        expect.objectContaining({ id: 'msg-fallback' }),
      );
      expect(mockReportAnthropicResponse).not.toHaveBeenCalledWith(
        streamingAttempt,
        expect.anything(),
      );
      // Aborting the probe's child once it settles releases the SDK's listener
      // instead of leaving it until the caller's round signal ends.
      // probe の子シグナルを決着後に abort することで、呼び出し元のラウンドのシグナルが終わるまで
      // 待たずに SDK のリスナーを解放する。
      expect(fallbackOptions?.signal?.aborted).toBe(true);
    });
  });

  // Issue #9005 finding 4: unlike the OpenAI wire (`withStreamGuards`), the
  // Anthropic wire had no idle watchdog or non-resetting lifetime cap, so a
  // 200 stream that went silent, or drip-fed `thinking_delta` frames forever
  // (resetting any idle-only timer), hung the CLI until killed. Mirrors the
  // OpenAI pipeline's watchdog suite.
  // Issue #9005 の指摘 4: OpenAI 側の通信（`withStreamGuards`）と違い、Anthropic 側にはアイドル監視
  // （idle watchdog）も、リセットされない存続時間の上限も無かった。そのため、沈黙した 200 のストリームや、
  // `thinking_delta` フレームを延々と少しずつ送ってくる（アイドルだけのタイマーを毎回リセットする）
  // ストリームが、強制終了するまで CLI をハングさせていた。OpenAI パイプラインの監視テスト群と対になる。
  // 【補足】vi.useFakeTimers() で時間を仮想化し、advanceTimersByTimeAsync で時間を進めて検証する。
  describe('stream watchdog guards (issue #9005 finding 4)', () => {
    // Events arrive only when pushed, modelling a silent or drip-fed stream
    // (mirrors `gatedStream` in openaiContentGenerator/pipeline.test.ts).
    // イベントは push されたときだけ届き、沈黙したストリームや少しずつ送られるストリームを模す
    // （openaiContentGenerator/pipeline.test.ts の `gatedStream` と対になる）。
    // 【補足】非同期イテレーターを手書きした制御可能なストリーム。push(): イベントを供給
    // （待機中の next() があれば即座に解決、無ければバッファに積む）、end(): 終了させる、
    // wasReturned(): 消費側が return()（打ち切り）を呼んだか。ガードがタイムアウト時に
    // 供給元のストリームを正しく閉じたかを確認するために使う。
    function gatedEventStream() {
      let resolveNext: ((r: IteratorResult<unknown>) => void) | null = null;
      const buffered: unknown[] = [];
      let ended = false;
      let returned = false;
      const DONE = { done: true, value: undefined } as const;
      const item = (value: unknown) => ({ done: false, value }) as const;
      const deliver = (r: IteratorResult<unknown>) => {
        const r2 = resolveNext;
        resolveNext = null;
        r2?.(r);
      };
      return {
        push(event: unknown) {
          if (resolveNext) deliver(item(event));
          else buffered.push(event);
        },
        end() {
          ended = true;
          if (resolveNext) deliver(DONE);
        },
        wasReturned: () => returned,
        stream: {
          [Symbol.asyncIterator]: () => ({
            next(): Promise<IteratorResult<unknown>> {
              if (buffered.length)
                return Promise.resolve(item(buffered.shift()));
              if (ended) return Promise.resolve(DONE);
              return new Promise((res) => {
                resolveNext = res;
              });
            },
            return(): Promise<IteratorResult<unknown>> {
              returned = true;
              ended = true;
              if (resolveNext) deliver(DONE);
              return Promise.resolve(DONE);
            },
          }),
        },
      };
    }

    // 【補足】ストリーム監視の設定: アイドルタイムアウトと最大存続時間（ミリ秒、0 以下で無効）。
    type GuardConfig = {
      streamIdleTimeoutMs?: number;
      streamMaxLifetimeMs?: number;
    };
    // Feed a gated source to a fresh guarded generator and open one stream.
    // ゲート付きの供給元を新しいガード付きジェネレーターに渡し、ストリームを 1 つ開く。
    const openGated = async (
      guardConfig: GuardConfig,
      request: object = {},
    ) => {
      const gated = gatedEventStream();
      createImpl.mockResolvedValue(gated.stream);
      const stream = await openStream(maxCfg(100, guardConfig), request);
      return { gated, stream };
    };

    // Without the guards a silent source never settles, so callers race the
    // result against a sentinel: a missing watchdog fails, not hangs.
    // ガードが無ければ沈黙した供給元は決して決着しないので、呼び出し側は結果を番兵（sentinel）値と競争させる:
    // 監視が欠けていればハングではなく失敗になる。
    const consumeUntilSettled = (
      stream: AsyncGenerator<GenerateContentResponse>,
    ) => drain(stream).catch((e: unknown) => e);
    // Flush pending timer work, then take the settled result or the sentinel
    // (given, or made from a label).
    // 保留中のタイマー処理を流し、決着した結果か番兵（引数で与えたもの、またはラベルから作ったもの）を受け取る。
    // 【補足】Promise.race で「すでに決着していればその結果、まだなら即座に解決する番兵」を返す。
    const settledOr = async (
      captured: Promise<unknown>,
      sentinel: symbol | string,
    ) => {
      await vi.advanceTimersByTimeAsync(0);
      const s = typeof sentinel === 'string' ? Symbol(sentinel) : sentinel;
      return Promise.race([captured, Promise.resolve(s)]);
    };
    // 【補足】アイドルタイムアウト時と存続時間超過時に期待するエラーの形（どちらも再試行可能な ETIMEDOUT）。
    const idleTimeout = (idleMs: number) => ({
      name: 'StreamInactivityTimeoutError',
      code: 'ETIMEDOUT',
      idleMs,
      chunksReceived: 0,
    });
    const lifetimeExceeded = (maxLifetimeMs: number) => ({
      name: 'StreamLifetimeExceededError',
      code: 'ETIMEDOUT',
      maxLifetimeMs,
    });

    beforeEach(() => {
      // Ignore ambient QWEN_STREAM_* knobs from the dev/CI shell so the
      // explicit-config tests aren't silently overridden.
      // 開発/CI のシェルにある QWEN_STREAM_* の設定を無視し、明示的な設定を使うテストが黙って上書きされないようにする。
      vi.stubEnv(QWEN_STREAM_IDLE_TIMEOUT_MS_ENV, undefined);
      vi.stubEnv(QWEN_STREAM_MAX_LIFETIME_MS_ENV, undefined);
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    // 【補足】アイドルタイムアウト（1 秒）を超えて沈黙したら、供給元を閉じて再試行可能な ETIMEDOUT
    // （StreamInactivityTimeoutError）を投げることを確認する。メッセージには設定用の環境変数名が含まれる。
    it('aborts and throws a retryable ETIMEDOUT when the stream is silent past the idle timeout', async () => {
      const { gated, stream } = await openGated({
        streamIdleTimeoutMs: 1000,
        streamMaxLifetimeMs: 0,
      }); // never pushes → silent （一度も push しない → 沈黙）
      const captured = consumeUntilSettled(stream);
      await vi.advanceTimersByTimeAsync(1000);
      const err = await settledOr(captured, 'idle-watchdog-did-not-fire');
      expect(err).toMatchObject(idleTimeout(1000));
      expect((err as Error).message).toContain('QWEN_STREAM_IDLE_TIMEOUT_MS');
      expect(gated.wasReturned()).toBe(true);
    });

    // 【補足】上書き設定が無ければ共通の既定アイドルタイムアウト（DEFAULT_STREAM_IDLE_TIMEOUT_MS）を使う。
    it('uses the shared default idle timeout when no override is configured', async () => {
      const { stream } = await openGated({}); // never pushes → silent （一度も push しない → 沈黙）
      const captured = consumeUntilSettled(stream);
      await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
      const err = await settledOr(
        captured,
        'default-idle-watchdog-did-not-fire',
      );
      expect(err).toMatchObject(idleTimeout(DEFAULT_STREAM_IDLE_TIMEOUT_MS));
    });

    it('honours QWEN_STREAM_IDLE_TIMEOUT_MS when no explicit config is set', async () => {
      // Twin of the OpenAI pipeline case. Mutant: using
      // `streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS` in place of
      // `resolveStreamIdleTimeoutMs` ignores the env knob.
      // OpenAI パイプラインのケースと対になる。ミュータント: `resolveStreamIdleTimeoutMs` の代わりに
      // `streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS` を使うと、環境変数の設定が無視される。
      vi.stubEnv(QWEN_STREAM_IDLE_TIMEOUT_MS_ENV, '3000');
      const { gated, stream } = await openGated({}); // never pushes → silent （一度も push しない → 沈黙）
      const captured = consumeUntilSettled(stream);
      await vi.advanceTimersByTimeAsync(2999); // inside the env window （環境変数の時間枠の内側）
      const earlySentinel = Symbol('idle-watchdog-fired-before-env-value');
      const early = await settledOr(captured, earlySentinel);
      expect(early).toBe(earlySentinel); // not yet at the env value （まだ環境変数の値に達していない）
      await vi.advanceTimersByTimeAsync(1); // t=3000 — the env value （t=3000 — 環境変数の値）
      const err = await settledOr(captured, 'env-idle-watchdog-did-not-fire');
      expect(err).toMatchObject(idleTimeout(3000));
      expect((err as Error).message).toContain('QWEN_STREAM_IDLE_TIMEOUT_MS');
      expect(gated.wasReturned()).toBe(true);
    });

    // 【補足】アイドル時間枠内にイベントが届き続けるストリームは中断されず、正常に完了することを確認する。
    it('does not interrupt a stream whose events keep arriving inside the idle window', async () => {
      const { gated, stream } = await openGated({
        streamIdleTimeoutMs: 1000,
        streamMaxLifetimeMs: 0,
      });
      let done = false;
      let error: unknown;
      let chunks: GenerateContentResponse[] = [];
      const consume = collect(stream).then(
        (all) => {
          chunks = all;
          done = true;
        },
        (e: unknown) => (error = e),
      );
      gated.push(messageStart());
      gated.push(textStart(0));
      gated.push(textDelta(0, 'hel'));
      await vi.advanceTimersByTimeAsync(500); // < 1000ms idle window （1000ms のアイドル時間枠未満）
      gated.push(textDelta(0, 'lo'));
      await vi.advanceTimersByTimeAsync(500);
      gated.push(blockStop(0));
      gated.push(messageDelta('end_turn', 1));
      gated.push({ type: 'message_stop' });
      gated.end();
      await vi.advanceTimersByTimeAsync(0);
      await consume;
      expect(error).toBeUndefined();
      expect(done).toBe(true);
      expect(textsOf(chunks)).toEqual(['hel', 'lo']);
    });

    // 【補足】thinking_delta が少しずつ届いてアイドル監視が毎回リセットされても、最大存続時間で打ち切ることを確認する。
    it('caps total stream lifetime when thinking deltas keep resetting the idle watchdog', async () => {
      // The finding-4 shape (#8597): thinking_delta drips reset the idle timer
      // while the message never completes; the lifetime cap does not reset.
      // 指摘 4 の形（#8597）: thinking_delta の小出しがアイドルタイマーをリセットし続ける一方で、
      // メッセージは決して完了しない。存続時間の上限はリセットされない。
      const { gated, stream } = await openGated({
        streamIdleTimeoutMs: 1000,
        streamMaxLifetimeMs: 3000,
      }); // drip-fed, never ends （少しずつ送られ、終わらない）
      const captured = consumeUntilSettled(stream);
      gated.push(messageStart());
      await vi.advanceTimersByTimeAsync(500);
      gated.push(blockStart(0, { type: 'thinking', thinking: '' }));
      await vi.advanceTimersByTimeAsync(500);
      for (let i = 0; i < 4; i++) {
        gated.push(thinkingDelta(0, 't'));
        await vi.advanceTimersByTimeAsync(500); // each drip resets the 1s idle watchdog （小出しのたびに 1 秒のアイドル監視がリセットされる）
      }
      await vi.advanceTimersByTimeAsync(1000); // now past the 3000ms cap （ここで 3000ms の上限を超える）
      const err = await settledOr(captured, 'lifetime-cap-did-not-fire');
      expect(err).toMatchObject({
        ...lifetimeExceeded(3000),
        chunksReceived: 6,
      });
      expect((err as Error).message).toContain('QWEN_STREAM_MAX_LIFETIME_MS');
      expect(gated.wasReturned()).toBe(true);
    });

    it('honours QWEN_STREAM_MAX_LIFETIME_MS when no explicit config is set', async () => {
      // Twin of the OpenAI pipeline case. Mutant: `streamMaxLifetimeMs ?? 0`
      // in place of `resolveStreamMaxLifetimeMs` disables the cap.
      // OpenAI パイプラインのケースと対になる。ミュータント: `resolveStreamMaxLifetimeMs` の代わりに
      // `streamMaxLifetimeMs ?? 0` を使うと上限が無効になる。
      vi.stubEnv(QWEN_STREAM_MAX_LIFETIME_MS_ENV, '4000');
      const { stream, gated } = await openGated({}); // drip-fed, never ends （少しずつ送られ、終わらない）
      const captured = consumeUntilSettled(stream);
      gated.push(messageStart());
      for (let i = 0; i < 7; i++) {
        gated.push(thinkingDelta(0, 't'));
        await vi.advanceTimersByTimeAsync(500); // each drip resets the idle watchdog （小出しのたびにアイドル監視がリセットされる）
      }
      await vi.advanceTimersByTimeAsync(1000); // t=4500 — past the 4s env cap （t=4500 — 環境変数の 4 秒の上限を超えた）
      const err = await settledOr(captured, 'env-lifetime-cap-did-not-fire');
      expect(err).toMatchObject(lifetimeExceeded(4000));
      expect((err as Error).message).toContain('QWEN_STREAM_MAX_LIFETIME_MS');
    });

    it('uses the default lifetime cap when nothing overrides it', async () => {
      // Drips every 200s stay inside the 240s default idle window, so only
      // the 900s default lifetime cap can fire.
      // 200 秒ごとの小出しは既定の 240 秒のアイドル時間枠に収まるので、発動しうるのは既定の 900 秒の
      // 存続時間上限だけ。
      const { stream, gated } = await openGated({}); // drip-fed, never ends （少しずつ送られ、終わらない）
      const captured = consumeUntilSettled(stream);
      gated.push(messageStart());
      for (let i = 0; i < 5; i++) {
        gated.push(thinkingDelta(0, 't'));
        await vi.advanceTimersByTimeAsync(200_000);
      }
      // The cap fires at t=900s; the t=800s drip holds the idle timer to 1040s.
      // 上限は t=900s で発動する。t=800s の小出しによりアイドルタイマーは 1040s まで延びている。
      const err = await settledOr(
        captured,
        'default-lifetime-cap-did-not-fire',
      );
      expect(err).toMatchObject(
        lifetimeExceeded(DEFAULT_STREAM_MAX_LIFETIME_MS),
      );
      expect((err as Error).message).toContain('QWEN_STREAM_MAX_LIFETIME_MS');
    });

    // 【補足】両方のタイムアウトを 0 以下にすると監視が無効になり、長い沈黙の後でも正常に完了することを確認する。
    it('leaves streams unguarded when both timeouts are disabled (<= 0)', async () => {
      const { gated, stream } = await openGated({
        streamIdleTimeoutMs: 0,
        streamMaxLifetimeMs: 0,
      });
      let done = false;
      let error: unknown;
      const consume = drain(stream).then(
        () => (done = true),
        (e: unknown) => (error = e),
      );
      gated.push(textStart(0));
      // A silence far beyond the default idle timeout, survivable only when
      // the guards are explicitly disabled.
      // 既定のアイドルタイムアウトをはるかに超える沈黙。ガードを明示的に無効化した場合にのみ耐えられる。
      await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_IDLE_TIMEOUT_MS + 1000);
      gated.push(textDelta(0, 'still here'));
      gated.push(blockStop(0));
      gated.push(messageDelta('end_turn', 1));
      gated.end();
      await vi.advanceTimersByTimeAsync(0);
      await consume;
      expect(error).toBeUndefined();
      expect(done).toBe(true);
    });

    it('propagates a user AbortError (not ETIMEDOUT) when the parent signal is aborted', async () => {
      // Twin of the OpenAI pipeline case: a retryable ETIMEDOUT would make the
      // retry loop resume the turn the user just cancelled. Pins the
      // `parentSignal` passed to `withStreamGuards` (`undefined` fails this).
      // OpenAI パイプラインのケースと対になる: 再試行可能な ETIMEDOUT にすると、ユーザーがキャンセルした
      // ばかりのターンをリトライループが再開してしまう。`withStreamGuards` に渡す `parentSignal` を固定する
      // （`undefined` だとこのテストは失敗する）。
      const callerAc = new AbortController();
      const { gated, stream } = await openGated(
        { streamIdleTimeoutMs: 1000, streamMaxLifetimeMs: 0 },
        { config: { abortSignal: callerAc.signal } },
      ); // never pushes → silent （一度も push しない → 沈黙）
      const captured = consumeUntilSettled(stream);
      callerAc.abort();
      await vi.advanceTimersByTimeAsync(1000);
      const sentinel = Symbol('user-abort-did-not-propagate');
      const err = await settledOr(captured, sentinel);
      expect(err).not.toBe(sentinel);
      expect((err as Error).name).toBe('AbortError');
      expect((err as { code?: string }).code).not.toBe('ETIMEDOUT');
      expect(gated.wasReturned()).toBe(true);
    });
  });

  // 【補足】Gemini の toolConfig（functionCallingConfig.mode: AUTO / ANY / NONE 等）を Anthropic の
  // tool_choice（auto / any / none）に変換する処理の検証群。
  describe('tool_choice mapping from Gemini toolConfig', () => {
    // 【補足】mode（ANY/NONE/AUTO/未指定）とツールの有無を指定して 1 回送り、送信本文を返すヘルパー。
    // `...(cond && {...})` は条件が真のときだけプロパティを展開するスプレッド構文の慣用句（false の展開は無視される）。
    const sendWithToolConfig = async (
      mode: string | undefined,
      hasTools: boolean,
    ) => {
      const tools = hasTools
        ? [
            {
              functionDeclarations: [
                {
                  name: 'respond_in_schema',
                  description: 'test',
                  parameters: {
                    type: 'object' as const,
                    properties: {
                      shouldBlock: { type: 'boolean' as const },
                    },
                  },
                },
              ],
            },
          ]
        : undefined;
      const { req } = await send(nativeCfg('claude-opus-4-6'), {
        contents: [userText('test')],
        config: {
          tools,
          ...(mode !== undefined && {
            toolConfig: { functionCallingConfig: { mode } },
          }),
        },
      });
      return req;
    };

    // 【補足】Opus 4.6 での基本の対応関係: ANY → { type: 'any' }、NONE/AUTO/未指定 → tool_choice なし
    // （Anthropic には none 型が無い）。ツールが無ければ ANY でも tool_choice を付けない（API が拒否するため）。
    it.each<[string, string | undefined, boolean, unknown]>([
      ['sets tool_choice=any when mode is ANY', 'ANY', true, { type: 'any' }],
      [
        'omits tool_choice when mode is NONE (Anthropic has no none type)',
        'NONE',
        true,
        undefined,
      ],
      ['omits tool_choice when mode is AUTO', 'AUTO', true, undefined],
      [
        'omits tool_choice when no toolConfig is set',
        undefined,
        true,
        undefined,
      ],
      [
        'omits tool_choice when there are no tools even with mode ANY',
        'ANY',
        false,
        undefined,
      ],
    ])('%s', async (_title, mode, hasTools, expected) => {
      const req = await sendWithToolConfig(mode, hasTools);
      expect(req['tool_choice']).toEqual(expected);
    });

    // 【補足】schemaTools(): 構造化出力用のツール（既定は respond_in_schema）の宣言を作る。
    // sendToolMode(): モデル・mode・ツール・allowedFunctionNames を指定して 1 回送るヘルパー。
    // messageText(): 送信メッセージ中の全テキストを連結する。SCHEMA_INSTRUCTION: 追記される指示文の一部。
    const schemaTools = (
      names: string[] = ['respond_in_schema'],
    ): NonNullable<GenerateContentParameters['config']>['tools'] => [
      {
        functionDeclarations: names.map((name) => ({
          name,
          description: 'test',
          parameters: {
            type: Type.OBJECT,
            properties: { title: { type: Type.STRING } },
            required: ['title'],
          },
        })),
      },
    ];

    const sendToolMode = async (
      model: string,
      mode: string | undefined,
      options: {
        tools?: NonNullable<GenerateContentParameters['config']>['tools'];
        allowedFunctionNames?: string[];
      } = {},
    ) => {
      const { req } = await send(nativeCfg(model), {
        contents: [userText('Provide the title Local result.')],
        config: {
          ...(options.tools !== undefined
            ? { tools: options.tools }
            : { tools: schemaTools() }),
          ...(mode !== undefined && {
            toolConfig: {
              functionCallingConfig: {
                mode,
                ...(options.allowedFunctionNames
                  ? { allowedFunctionNames: options.allowedFunctionNames }
                  : {}),
              },
            },
          }),
        },
      });
      return req;
    };

    const messageText = (req: SentRequest) =>
      req.messages
        .flatMap((message) => message.content)
        .map((block) => block.text ?? '')
        .join('\n');

    const SCHEMA_INSTRUCTION = "matching that tool's input schema";

    // 【補足】Opus/Sonnet 5.5、Fable/Mythos 5.1 は tool_choice の any/tool を 400 で拒否するため、
    // ANY 指定でも auto に落とし、代わりに「スキーマ用ツールを呼べ（呼ばないなら生の JSON だけを返せ）」という
    // 指示文を最後のユーザーメッセージに追記する（modelRejectsForcedToolChoice / appendSchemaToolInstruction）。
    // プレフィックス付き（bedrock/、vertex_ai/、idealab:、anthropic.）・ドット表記・日付付きの ID も認識する。
    it.each([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-fable-5-1',
      'claude-mythos-5-1',
      'claude-opus-5.5',
      'claude-sonnet-5.5',
      'claude-fable-5.1',
      'claude-mythos-5.1',
      'bedrock/claude-opus-5-5',
      'vertex_ai/claude-sonnet-5.5',
      'idealab:claude-fable-5-1',
      'anthropic.claude-mythos-5-1',
      'claude-opus-5-5-20260101',
    ])(
      'uses tool_choice=auto and names the schema tool for %s',
      async (model) => {
        const req = await sendToolMode(model, 'ANY');
        expect(req['tool_choice']).toEqual({ type: 'auto' });
        expect(messageText(req)).toContain('respond_in_schema');
        expect(messageText(req)).toContain(SCHEMA_INSTRUCTION);
        expect(messageText(req)).toContain('JSON object');
        expect(messageText(req)).toContain('no Markdown fences or prose');
        expect(req['tools']).toHaveLength(1);
      },
    );

    // 【補足】上記以外のモデル（Haiku 5.5、Opus/Sonnet 5、旧 4.x、未知のモデル等）は従来どおり any を使い、指示文も追記しない。
    it.each([
      'claude-haiku-5-5',
      'claude-haiku-5.5',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-opus-4-6',
      'claude-sonnet-4-5',
      'claude-opus-4-5',
      'vertex_ai/claude-sonnet-4.5',
      'claude-fable-5',
      'claude-mythos-5',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-fable-5-2',
      'claude-mythos-5-0',
      'custom-schema-model',
      'bedrock/claude-haiku-5-5',
    ])('keeps tool_choice=any for %s', async (model) => {
      const req = await sendToolMode(model, 'ANY');
      expect(req['tool_choice']).toEqual({ type: 'any' });
      expect(messageText(req)).not.toContain(SCHEMA_INSTRUCTION);
    });

    // 【補足】ANY 以外の mode では、対象モデルでも指示文を追記しない。
    it.each(['AUTO', 'NONE', undefined])(
      'does not add a schema instruction when mode is %s on Sonnet 5.5',
      async (mode) => {
        const req = await sendToolMode('claude-sonnet-5-5', mode);
        expect(req['tool_choice']).toBeUndefined();
        expect(messageText(req)).not.toContain(SCHEMA_INSTRUCTION);
      },
    );

    // 【補足】ツールが無ければ tool_choice も指示文も付けない。
    it('omits tool_choice and the instruction when there are no tools', async () => {
      const req = await sendToolMode('claude-sonnet-5-5', 'ANY', {
        tools: [],
      });
      expect(req['tool_choice']).toBeUndefined();
      expect(messageText(req)).not.toContain(SCHEMA_INSTRUCTION);
    });

    // 【補足】指示文は最後のターンにだけ追記され、それ以前のターンやユーザーの本文は変わらず、
    // 呼び出し元の contents 配列も書き換えられない（structuredClone で比較）ことを確認する。
    it('appends the instruction only to the last turn and preserves user text', async () => {
      const contents = [
        userText('older turn'),
        modelText('earlier answer'),
        userText('Provide the title Local result.'),
      ];
      const originalContents = structuredClone(contents);
      const { req } = await send(nativeCfg('claude-opus-5-5'), {
        contents,
        config: {
          tools: schemaTools(),
          toolConfig: { functionCallingConfig: { mode: 'ANY' } },
        },
      });
      expect(req.messages).toHaveLength(3);
      const texts = req.messages.map((message) =>
        message.content.map((block) => block.text ?? '').join('\n'),
      );
      expect(texts[0]).toBe('older turn');
      expect(texts[1]).toBe('earlier answer');
      expect(texts[2]).toContain('Provide the title Local result.');
      expect(texts[2]).toContain(SCHEMA_INSTRUCTION);
      expect(contents).toEqual(originalContents);
    });

    // 【補足】ストリーミング要求でも同じく auto と指示文の追記が行われることを確認する。
    it('includes the schema instruction in streaming requests', async () => {
      createImpl.mockResolvedValue(streamOf(messageDelta('end_turn', 1)));
      const stream = await openStream(nativeCfg('claude-opus-5-5'), {
        contents: [userText('Provide the title Local result.')],
        config: {
          tools: schemaTools(),
          toolConfig: { functionCallingConfig: { mode: 'ANY' } },
        },
      });
      const { req } = lastCall();
      expect(req['tool_choice']).toEqual({ type: 'auto' });
      expect(messageText(req)).toContain('Provide the title Local result.');
      expect(messageText(req)).toContain(SCHEMA_INSTRUCTION);
      await drain(stream);
    });

    // 【補足】スキーマ用ツール（respond_in_schema）以外の通常ツールでは、「ツールを呼ばないなら JSON を返せ」
    // という代替手段を提示しない（通常ツールの実行をテキストで代用させないため）。
    it('does not offer JSON text instead of calling an ordinary tool', async () => {
      const req = await sendToolMode('claude-opus-5-5', 'ANY', {
        tools: schemaTools(['run_action']),
      });
      expect(req['tool_choice']).toEqual({ type: 'auto' });
      expect(messageText(req)).toContain('run_action');
      expect(messageText(req)).not.toContain('If you do not call a tool');
    });

    // 【補足】allowedFunctionNames に宣言されていないツールしか無い場合は、指示文を追記しない
    // （存在しないツールを呼ぶよう指示してしまうのを防ぐ）。
    it('does not instruct the model to call an undeclared allowed tool', async () => {
      const req = await sendToolMode('claude-opus-5-5', 'ANY', {
        tools: schemaTools(['respond_in_schema']),
        allowedFunctionNames: ['missing_tool'],
      });
      expect(req['tool_choice']).toEqual({ type: 'auto' });
      expect(messageText(req)).toBe('Provide the title Local result.');
    });

    // 【補足】指示文には allowedFunctionNames に含まれるツールだけを挙げる。ただしツール宣言自体は全て送る。
    it('names only allowedFunctionNames in the fallback instruction', async () => {
      const req = await sendToolMode('claude-opus-5-5', 'ANY', {
        tools: schemaTools(['respond_in_schema', 'other_tool']),
        allowedFunctionNames: ['respond_in_schema'],
      });
      expect(req['tool_choice']).toEqual({ type: 'auto' });
      const text = messageText(req);
      expect(text).toContain('respond_in_schema');
      expect(text).not.toContain('other_tool');
      const tools = req['tools'] as Array<{ name?: string }>;
      expect(tools.map((tool) => tool.name)).toEqual([
        'respond_in_schema',
        'other_tool',
      ]);
    });
  });
});
