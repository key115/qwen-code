/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createContentGenerator,
  createContentGeneratorConfig,
  AuthType,
  preloadContentGenerator,
  resetPreloadedContentGenerator,
  validateModelConfig,
} from './contentGenerator.js';
import { GoogleGenAI } from '@google/genai';
import type { Config } from '../config/config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from './contentGenerator.js';

// 【補足】このファイルの役割: ./contentGenerator.ts の単体テスト。
// - createContentGenerator(): authType ごとのプロバイダー実装の選択と、LazyContentGenerator による
//   遅延初期化（初回使用時に動的 import して生成）・先読み（preload）・先読み破棄（resetPreload）の挙動。
// - プロバイダーモジュールが見つからない（ERR_MODULE_NOT_FOUND。バックグラウンド更新で dist が
//   入れ替わった等）ときに「再起動してください」という分かりやすいエラーへ包み直すこと。
// - createContentGeneratorConfig() と validateModelConfig()（Vertex AI の ADC＝Application Default
//   Credentials によるキーなし認証の扱い）。
// 本番では packages/core/src/config/config.ts（refreshAuth 等）や
// packages/cli/src/acp-integration/acpAgent.ts（preload）がこれらを使う。
// 各プロバイダー実装は vi.mock で差し替え、生成回数などを vi.hoisted の共有状態で数えている。

// 【補足】@google/genai を自動モック化（全エクスポートが vi.fn になる）。GoogleGenAI の呼び出し引数を検証するため。
vi.mock('@google/genai');

// 【補足】vi.hoisted() はモック工場（vi.mock の第 2 引数）より先に評価される値を作る。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、通常の const はまだ初期化されておらず参照できない。
// openaiMockState は OpenAI 用モックの挙動制御:
// - generatorError: 生成時に同期的に投げるエラー
// - createCount: 生成関数が呼ばれた回数（＝プロバイダー読み込み回数）
// - constructionGates: n 回目の生成を外部から解放するまで待たせる Promise（並行タイミングの再現用）
// - deferredErrors: ゲート解放後に n 回目の生成で投げるエラー

const openaiMockState = vi.hoisted(() => ({
  generatorError: null as Error | null,
  createCount: 0,
  constructionGates: [] as Array<Promise<void> | undefined>,
  deferredErrors: [] as Array<Error | undefined>,
}));

// 【補足】Qwen OAuth 用モックの状態: OAuth クライアント取得の回数・エラー、
// QwenContentGenerator のコンストラクタ呼び出し回数と渡されたモデル名を記録する。
const qwenMockState = vi.hoisted(() => ({
  oauthError: null as Error | null,
  oauthCount: 0,
  constructorCount: 0,
  constructorModels: [] as Array<string | undefined>,
}));

// 【補足】OpenAILogger のコンストラクタ引数（ログディレクトリと作業ディレクトリ）を記録する。
const openaiLoggerMockState = vi.hoisted(() => ({
  constructorCalls: [] as Array<{
    customLogDir: string | undefined;
    cwd: string | undefined;
  }>,
}));

// 【補足】OpenAI（Chat Completions）プロバイダーのモック。ゲートが設定されていれば
// その解放を待ってから（必要ならエラーを投げて）生成する、非同期の生成を模擬する。
vi.mock('./openaiContentGenerator/index.js', () => ({
  createOpenAIContentGenerator: () => {
    if (openaiMockState.generatorError) {
      throw openaiMockState.generatorError;
    }
    const attempt = openaiMockState.createCount;
    openaiMockState.createCount += 1;
    const createGenerator = () => ({
      generateContent: async () => ({}),
      generateContentStream: async () =>
        (async function* () {
          yield {};
        })(),
      embedContent: async () => ({ embeddings: [] }),
    });
    const gate = openaiMockState.constructionGates[attempt];
    if (!gate) {
      return createGenerator();
    }
    return gate.then(() => {
      const error = openaiMockState.deferredErrors[attempt];
      if (error) throw error;
      return createGenerator();
    });
  },
}));

const openaiResponsesMockState = vi.hoisted(() => ({
  createCount: 0,
}));

// 【補足】Responses API 用モックだけが返す目印（sentinel）の値。ルーティングの取り違えを検出するために使う。
const RESPONSES_EMBED_SENTINEL = vi.hoisted(() => 424242);

vi.mock('./openaiResponsesContentGenerator/index.js', () => ({
  createOpenAIResponsesContentGenerator: () => {
    openaiResponsesMockState.createCount += 1;
    return {
      generateContent: async () => ({}),
      generateContentStream: async () =>
        (async function* () {
          yield {};
        })(),
      // A sentinel the Chat mock above never returns (it resolves to an empty
      // `embeddings` array), so a routing regression that sends
      // USE_OPENAI_RESPONSES to the Chat generator instead is caught rather
      // than passing on a shape both mocks share.
      // 上の Chat モックが決して返さない目印の値（Chat モックは空の `embeddings` 配列を返す）。
      // これにより、USE_OPENAI_RESPONSES を誤って Chat 用ジェネレーターに振り分けるルーティングの
      // 退行（regression）を、両モック共通の形のせいで見逃さずに検出できる。
      embedContent: async () => ({
        embeddings: [{ values: [RESPONSES_EMBED_SENTINEL] }],
      }),
    };
  },
}));

// 【補足】Qwen OAuth クライアント取得のモック。本物は認証情報の読み込みやブラウザログインを行うため差し替える。
vi.mock('../qwen/qwenOAuth2.js', () => ({
  getQwenOAuthClient: async () => {
    qwenMockState.oauthCount += 1;
    if (qwenMockState.oauthError) {
      throw qwenMockState.oauthError;
    }
    return {};
  },
}));

vi.mock('../qwen/qwenContentGenerator.js', () => ({
  QwenContentGenerator: class {
    constructor(_client: unknown, generatorConfig: { model?: string }) {
      qwenMockState.constructorCount += 1;
      qwenMockState.constructorModels.push(generatorConfig.model);
    }

    async embedContent() {
      return { embeddings: [] };
    }
  },
}));

// 【補足】OpenAILogger のモック。LoggingContentGenerator（./loggingContentGenerator/）が
// enableOpenAILogging 時に生成するので、その際の作業ディレクトリを検証できるようにする。
vi.mock('../utils/openaiLogger.js', () => ({
  OpenAILogger: class {
    constructor(customLogDir?: string, cwd?: string) {
      openaiLoggerMockState.constructorCalls.push({ customLogDir, cwd });
    }
  },
}));

// The Config surface createContentGenerator reads, plus any `extra` methods.
// createContentGenerator が読む Config の最小限のメソッド群に、任意の `extra` メソッドを加えたもの。
const fakeConfig = (
  usageStatisticsEnabled = false,
  extra: Record<string, unknown> = {},
) =>
  ({
    getUsageStatisticsEnabled: () => usageStatisticsEnabled,
    getContentGeneratorConfig: () => ({}),
    getCliVersion: () => '1.0.0',
    getTelemetryEnabled: () => false,
    getSessionId: () => 'test-session',
    ...extra,
  }) as unknown as Config;

// A lazy USE_OPENAI generator for `test-model`.
// `test-model` 用の遅延初期化される USE_OPENAI ジェネレーター。
const openaiGenerator = (config = fakeConfig()) =>
  createContentGenerator(
    { model: 'test-model', apiKey: 'test-key', authType: AuthType.USE_OPENAI },
    config,
  );

const embed = (generator: ContentGenerator, contents = 'hello') =>
  generator.embedContent({ model: 'test-model', contents });

// 【補足】Node.js の ESM 動的 import 失敗と同じ code: 'ERR_MODULE_NOT_FOUND' を持つエラーを作る。
const moduleNotFound = (message: string) =>
  Object.assign(new Error(message), { code: 'ERR_MODULE_NOT_FOUND' });

function resetMockState() {
  openaiMockState.generatorError = null;
  openaiMockState.createCount = 0;
  openaiMockState.constructionGates = [];
  openaiMockState.deferredErrors = [];
  qwenMockState.oauthError = null;
  qwenMockState.oauthCount = 0;
  qwenMockState.constructorCount = 0;
  qwenMockState.constructorModels = [];
  openaiLoggerMockState.constructorCalls = [];
}

describe('createContentGenerator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMockState();
    openaiResponsesMockState.createCount = 0;
  });

  // Creates a Gemini generator, checks GoogleGenAI is deferred, then embeds.
  // Gemini ジェネレーターを作り、GoogleGenAI の生成が遅延されていることを確認してから埋め込みを呼ぶ。
  async function geminiFirstUse(usageStatisticsEnabled: boolean) {
    const mockGenerator = {
      models: {
        embedContent: vi.fn().mockResolvedValue({ embeddings: [] }),
      },
    } as unknown as GoogleGenAI;
    vi.mocked(GoogleGenAI).mockImplementation(() => mockGenerator as never);
    const generator = await createContentGenerator(
      {
        model: 'test-model',
        apiKey: 'test-api-key',
        authType: AuthType.USE_GEMINI,
      },
      fakeConfig(usageStatisticsEnabled),
    );
    expect(GoogleGenAI).not.toHaveBeenCalled();
    await embed(generator);
  }

  // 【補足】使用統計が有効なときは、初回使用時に GoogleGenAI が User-Agent と
  // 'x-gemini-api-privileged-user-id'（インストール ID）ヘッダー付きで生成されることを確認。
  it('should defer Gemini content generator creation until first use', async () => {
    await geminiFirstUse(true);

    expect(GoogleGenAI).toHaveBeenCalledWith({
      apiKey: 'test-api-key',
      vertexai: undefined,
      httpOptions: {
        headers: {
          'User-Agent': expect.any(String),
          'x-gemini-api-privileged-user-id': expect.any(String),
        },
      },
    });
  });

  // 【補足】使用統計が無効なら、インストール ID ヘッダーを送らない（プライバシー配慮）ことを確認。
  it('should create a Gemini content generator with client install id logging disabled', async () => {
    await geminiFirstUse(false);
    expect(GoogleGenAI).toHaveBeenCalledWith({
      apiKey: 'test-api-key',
      vertexai: undefined,
      httpOptions: {
        headers: {
          'User-Agent': expect.any(String),
        },
      },
    });
  });

  // 【補足】createContentGenerator() の時点ではプロバイダーを読み込まず（createCount 0）、
  // 同時に 2 回呼ばれても生成 Promise を共有して読み込みは 1 回だけであることを確認。
  it('loads a provider once across concurrent first calls', async () => {
    const generator = await openaiGenerator();

    expect(openaiMockState.createCount).toBe(0);
    await Promise.all([embed(generator, 'one'), embed(generator, 'two')]);
    expect(openaiMockState.createCount).toBe(1);
  });

  it('routes USE_OPENAI_RESPONSES to the Responses API generator', async () => {
    // Regression guard for the import path / auth-type check in the
    // USE_OPENAI_RESPONSES branch: a typo there would silently break
    // generator creation only once a real method is invoked (the returned
    // generator is a LazyContentGenerator), so this must exercise a call,
    // not just check the returned object's shape.
    // USE_OPENAI_RESPONSES 分岐の import パスや authType 判定に対する退行防止。そこに誤字があっても
    // 返されるジェネレーターは LazyContentGenerator なので、実際のメソッドを呼ぶまで生成の失敗が
    // 表面化しない。そのため戻り値の形を見るだけでなく、実際に呼び出しを行う必要がある。
    const generator = await createContentGenerator(
      {
        model: 'gpt-5',
        apiKey: 'test-key',
        authType: AuthType.USE_OPENAI_RESPONSES,
      },
      fakeConfig(),
    );

    expect(openaiResponsesMockState.createCount).toBe(0);
    const result = await generator.embedContent({
      model: 'gpt-5',
      contents: 'hello world',
    });
    // Only the Responses mock returns the sentinel, so this fails if routing
    // falls back to createOpenAIContentGenerator; a truthy-shape check
    // alone couldn't tell the two generators apart.
    // 目印の値を返すのは Responses 用モックだけなので、ルーティングが createOpenAIContentGenerator に
    // フォールバックすればここで失敗する。真偽値的な形のチェックだけでは 2 つを区別できない。
    expect(result.embeddings).toEqual([{ values: [RESPONSES_EMBED_SENTINEL] }]);
    expect(openaiResponsesMockState.createCount).toBe(1);
    expect(openaiMockState.createCount).toBe(0);
  });

  // 【補足】LazyContentGenerator でない普通の ContentGenerator に preload/reset を呼んでも、
  // 何のメソッドも呼ばず無害であることを確認（instanceof による分岐の検証）。
  it('does not preload non-lazy content generators', async () => {
    const generator: ContentGenerator = {
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
    };

    await expect(preloadContentGenerator(generator)).resolves.toBeUndefined();
    resetPreloadedContentGenerator(generator);
    expect(generator.generateContent).not.toHaveBeenCalled();
    expect(generator.generateContentStream).not.toHaveBeenCalled();
    expect(generator.embedContent).not.toHaveBeenCalled();
  });

  // 【補足】先読みと初回使用が同時に走っても、読み込みは 1 回に集約されることを確認。
  it('loads a provider once across concurrent preload and first use', async () => {
    const generator = await openaiGenerator();

    await Promise.all([preloadContentGenerator(generator), embed(generator)]);

    expect(openaiMockState.createCount).toBe(1);
  });

  // 【補足】先読みだけされて未使用のまま reset されたら、キャッシュを捨てて次の使用時に作り直す（計 2 回）。
  // 認証やモデル切替の後に古い設定のジェネレーターを使い回さないため。
  it('discards an unused preload after session configuration changes', async () => {
    const generator = await openaiGenerator();

    await preloadContentGenerator(generator);
    resetPreloadedContentGenerator(generator);
    await embed(generator);

    expect(openaiMockState.createCount).toBe(2);
  });

  // 【補足】一度でも実際に使われたジェネレーターは reset しても破棄されない（計 1 回）。
  it('does not discard a generator that has already been used', async () => {
    const generator = await openaiGenerator();

    await preloadContentGenerator(generator);
    await embed(generator, 'first');
    resetPreloadedContentGenerator(generator);
    await embed(generator, 'second');

    expect(openaiMockState.createCount).toBe(1);
  });

  // 【補足】先読みの生成が完了前（ゲートで停止中）に実使用が始まった場合、その後の reset では
  // 破棄されないことを確認。実使用開始で preloadedOnly が false になるため。
  // vi.waitFor() は条件が満たされるまで繰り返し評価して待つヘルパー（動的 import の完了待ち）。
  it('does not discard an in-flight preload after real use begins', async () => {
    let releaseConstruction: () => void = () => undefined;
    openaiMockState.constructionGates = [
      new Promise<void>((resolve) => {
        releaseConstruction = resolve;
      }),
    ];
    const generator = await openaiGenerator();

    const preload = preloadContentGenerator(generator);
    await vi.waitFor(() => expect(openaiMockState.createCount).toBe(1));
    const firstUse = embed(generator);
    resetPreloadedContentGenerator(generator);
    releaseConstruction();

    await expect(preload).resolves.toBeUndefined();
    await expect(firstUse).resolves.toEqual({ embeddings: [] });
    expect(openaiMockState.createCount).toBe(1);
  });

  // 【補足】生成途中の先読みを reset → 新たな初回使用が 2 回目の生成を開始、という競合の検証。
  // 手順: 1) 先読み開始（1 回目、ゲート停止） 2) reset で破棄 3) 初回使用で 2 回目の生成開始
  // 4) 2 回目を解放して初回使用が成功 5) 1 回目を解放するとエラーで失敗するが、
  // それは破棄済みの先読みの Promise にだけ伝わり、以降の使用は 2 回目の生成物を使い続ける。
  it('isolates a reset in-flight preload from the replacement first use', async () => {
    let releasePreload: () => void = () => undefined;
    let releaseFirstUse: () => void = () => undefined;
    const preloadError = new Error('discarded preload failed');
    openaiMockState.constructionGates = [
      new Promise<void>((resolve) => {
        releasePreload = resolve;
      }),
      new Promise<void>((resolve) => {
        releaseFirstUse = resolve;
      }),
    ];
    openaiMockState.deferredErrors = [preloadError];
    const generator = await openaiGenerator();

    const discardedPreload = preloadContentGenerator(generator).catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(openaiMockState.createCount).toBe(1));
    resetPreloadedContentGenerator(generator);
    const firstUse = embed(generator);
    await vi.waitFor(() => expect(openaiMockState.createCount).toBe(2));

    releaseFirstUse();
    await expect(firstUse).resolves.toEqual({ embeddings: [] });
    releasePreload();
    await expect(discardedPreload).resolves.toBe(preloadError);
    await expect(
      embed(generator, 'still uses the replacement'),
    ).resolves.toEqual({ embeddings: [] });
    expect(openaiMockState.createCount).toBe(2);
  });

  // 【補足】先読み後にモデルがホットスイッチ（実行中の切替）された場合、reset 後の再生成では
  // 新しいモデル名（同じ設定オブジェクトを変更したもの）で QwenContentGenerator が作られることを確認。
  it('rebuilds a preloaded Qwen generator from a hot-switched config', async () => {
    const generatorConfig: ContentGeneratorConfig = {
      model: 'qwen3-coder-flash',
      authType: AuthType.QWEN_OAUTH,
    };
    const generator = await createContentGenerator(
      generatorConfig,
      fakeConfig(false, { getContentGeneratorConfig: () => generatorConfig }),
    );

    await preloadContentGenerator(generator);
    generatorConfig.model = 'coder-model';
    resetPreloadedContentGenerator(generator);
    await generator.embedContent({
      model: 'coder-model',
      contents: 'hello',
    });

    expect(qwenMockState.constructorModels).toEqual([
      'qwen3-coder-flash',
      'coder-model',
    ]);
  });

  // 【補足】作業ディレクトリが変わった（例: /cd による移動）後の再生成では、OpenAI のリクエストログ
  // （OpenAILogger）も新しい作業ディレクトリ基準で作り直されることを確認。
  it('rebuilds OpenAI logging with the relocated working directory', async () => {
    let workingDir = '/workspace/before';
    const generator = await createContentGenerator(
      {
        model: 'test-model',
        apiKey: 'test-key',
        authType: AuthType.USE_OPENAI,
        enableOpenAILogging: true,
        openAILoggingDir: 'logs',
      },
      fakeConfig(false, { getWorkingDir: () => workingDir }),
    );

    await preloadContentGenerator(generator);
    workingDir = '/workspace/after';
    resetPreloadedContentGenerator(generator);
    await embed(generator);

    expect(openaiLoggerMockState.constructorCalls).toEqual([
      { customLogDir: 'logs', cwd: '/workspace/before' },
      { customLogDir: 'logs', cwd: '/workspace/after' },
    ]);
  });

  // 【補足】先読みが失敗した場合、その失敗した Promise がキャッシュされ、初回使用でも
  // 同一のエラーオブジェクトが返ることを確認（toBe は参照の同一性）。モジュール未検出エラーは
  // 再起動を促すエラーに包まれ、元のエラーは cause に保持される。
  it('memoizes preload rejection for the first use', async () => {
    const moduleError = moduleNotFound(
      "Cannot find module './openaiContentGenerator-STALE.js'",
    );
    openaiMockState.generatorError = moduleError;
    const generator = await openaiGenerator();

    const preloadError = await preloadContentGenerator(generator).catch(
      (error: unknown) => error,
    );
    const firstUseError = await embed(generator).catch(
      (error: unknown) => error,
    );

    expect(preloadError).toBeInstanceOf(Error);
    expect(firstUseError).toBe(preloadError);
    expect((preloadError as Error).cause).toBe(moduleError);
  });

  // 【補足】Qwen OAuth だけは認証情報の確認（OAuth クライアント取得）を createContentGenerator() 内で
  // 即座に行い、QwenContentGenerator の生成は初回使用まで遅延することを確認。
  // 第 3 引数 true は isInitialAuth（起動時の初回認証。キャッシュ済み認証情報を必須とする）。
  it('checks Qwen credentials before deferring provider creation', async () => {
    const generator = await createContentGenerator(
      { model: 'test-model', authType: AuthType.QWEN_OAUTH },
      fakeConfig(),
      true,
    );

    expect(qwenMockState.oauthCount).toBe(1);
    expect(qwenMockState.constructorCount).toBe(0);
    await embed(generator);
    expect(qwenMockState.constructorCount).toBe(1);
  });

  // 【補足】認証情報が無い場合は、遅延ジェネレーターを返す前に createContentGenerator() 自体が失敗する。
  // 認証エラーを初回のチャット送信時まで先送りせず、起動・認証の時点でユーザーに示すため。
  it('rejects Qwen credential failures before returning a lazy generator', async () => {
    qwenMockState.oauthError = new Error('cached credentials are missing');

    await expect(
      createContentGenerator(
        { model: 'test-model', authType: AuthType.QWEN_OAUTH },
        fakeConfig(),
        true,
      ),
    ).rejects.toThrow('cached credentials are missing');
    expect(qwenMockState.oauthCount).toBe(1);
    expect(qwenMockState.constructorCount).toBe(0);
  });

  // 【補足】authType 未設定・未知の authType はいずれも明確なエラーで拒否されることを確認。
  // `as Parameters<typeof createContentGenerator>[0]` は関数の第 1 引数の型を取り出すユーティリティ型で、
  // 意図的に不正な値を型検査を通して渡すために使っている。
  it('should throw when the config has no authType', async () => {
    await expect(
      createContentGenerator(
        { model: 'test-model', apiKey: 'test-key' } as Parameters<
          typeof createContentGenerator
        >[0],
        fakeConfig(true),
      ),
    ).rejects.toThrow('must have an authType');
  });

  it('should throw on an unsupported authType', async () => {
    await expect(
      createContentGenerator(
        {
          model: 'test-model',
          apiKey: 'test-key',
          authType: 'bogus',
        } as unknown as Parameters<typeof createContentGenerator>[0],
        fakeConfig(true),
      ),
    ).rejects.toThrow('Unsupported authType');
  });
});

// 【補足】プロバイダー実装モジュールの動的 import が ERR_MODULE_NOT_FOUND で失敗したときの扱いを検証する。
// CLI 実行中にパッケージがバックグラウンドで更新されると、古いプロセスから見たチャンクファイル名が
// 存在しなくなることがあるため、「再起動が必要」という分かりやすいメッセージに変換する。
describe('createContentGenerator - ERR_MODULE_NOT_FOUND handling', () => {
  const mockConfig = fakeConfig(true);

  beforeEach(() => {
    resetMockState();
    vi.resetModules();
  });

  // The friendly restart error naming `provider`, with the original cause.
  // `provider` 名を含み、元のエラーを cause に持つ、分かりやすい再起動要求エラーであることを検証する。
  function expectRestartError(error: unknown, provider: RegExp, cause: Error) {
    expect(error).toBeInstanceOf(Error);
    const err = error as Error;
    expect(err.message).toMatch(
      /updated in the background and needs to be restarted/,
    );
    expect(err.message).toMatch(provider);
    expect(err.cause).toBe(cause);
  }

  // 【補足】モジュール未検出以外のエラー（ネットワークタイムアウト等）は包み直さずそのまま伝わる。
  it('should re-throw non-module errors unchanged', async () => {
    openaiMockState.generatorError = new Error('network timeout');

    const generator = await openaiGenerator(mockConfig);
    await expect(embed(generator)).rejects.toThrow('network timeout');
  });

  // 【補足】Qwen OAuth のセットアップ中に起きたモジュール未検出エラーも、一般エラーに潰されず
  // 再起動要求エラー（cause に元エラー）になることを確認。expect.unreachable は到達したら失敗させる。
  it('should preserve module-not-found errors from QWEN OAuth setup', async () => {
    const moduleError = moduleNotFound("Cannot find module '../qwen/stale.js'");
    qwenMockState.oauthError = moduleError;

    try {
      await createContentGenerator(
        { model: 'test-model', authType: AuthType.QWEN_OAUTH },
        mockConfig,
      );
      expect.unreachable('should have thrown');
    } catch (error) {
      expectRestartError(error, /qwen-oauth/, moduleError);
    }
  });

  // 【補足】vi.doMock（巻き上げされない動的なモック）でプロバイダーモジュールの読み込み自体を失敗させ、
  // vi.resetModules() 後に contentGenerator.js を再 import して、その状態で初回使用時のエラー変換を検証する。
  it('should throw friendly restart message with cause when dynamic import fails with ERR_MODULE_NOT_FOUND', async () => {
    const moduleError = moduleNotFound(
      "Cannot find module './openaiContentGenerator-STALE.js'",
    );
    vi.doMock('./openaiContentGenerator/index.js', () => {
      throw moduleError;
    });
    const { createContentGenerator: createWithMissingProvider } = await import(
      './contentGenerator.js'
    );

    try {
      const generator = await createWithMissingProvider(
        {
          model: 'test-model',
          apiKey: 'test-key',
          authType: AuthType.USE_OPENAI,
        },
        mockConfig,
      );
      await embed(generator);
      expect.unreachable('should have thrown');
    } catch (error) {
      expectRestartError(error, /openai/, moduleError);
    }
  });
});

// 【補足】Config と authType・部分設定からジェネレーター設定を組み立てる createContentGeneratorConfig() のテスト。
describe('createContentGeneratorConfig', () => {
  const mockConfig = {
    getProxy: () => undefined,
  } as unknown as Config;

  // 【補足】渡したモデル名・API キーが保持され、authType が設定されることを確認。
  it('should preserve provided fields and set authType for QWEN_OAUTH', () => {
    const cfg = createContentGeneratorConfig(mockConfig, AuthType.QWEN_OAUTH, {
      model: 'coder-model',
      apiKey: 'QWEN_OAUTH_DYNAMIC_TOKEN',
    });
    expect(cfg.authType).toBe(AuthType.QWEN_OAUTH);
    expect(cfg.model).toBe('coder-model');
    expect(cfg.apiKey).toBe('QWEN_OAUTH_DYNAMIC_TOKEN');
  });

  // 【補足】未知のモデル名でも警告やデフォルトへのフォールバックをしないことを確認
  // （モデル解決は ModelConfigResolver の責務であり、ここでは行わない）。
  it('should not warn or fallback for QWEN_OAUTH (resolution handled by ModelConfigResolver)', () => {
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const cfg = createContentGeneratorConfig(mockConfig, AuthType.QWEN_OAUTH, {
      model: 'some-random-model',
    });
    expect(cfg.model).toBe('some-random-model');
    expect(cfg.apiKey).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

// 【補足】Vertex AI では API キーの代わりに ADC（gcloud 等で設定したアプリケーションのデフォルト認証情報）を
// 使える。GOOGLE_CLOUD_PROJECT が設定されていればキーなしでも有効とする判定と、その適用範囲を検証する。
// vi.stubEnv で環境変数を一時的に差し替え、afterEach の vi.unstubAllEnvs() で元に戻す。
describe('validateModelConfig - Vertex AI Application Default Credentials', () => {
  const vertexConfig = {
    authType: AuthType.USE_VERTEX_AI,
    model: 'gemini-2.5-pro',
  } as ContentGeneratorConfig;

  beforeEach(() => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】プロジェクト設定済みなら、通常モード・厳格モード（第 2 引数 true）の両方でキーなしを許可する。
  it('accepts a keyless Vertex config when a project is configured', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'my-project');

    expect(validateModelConfig(vertexConfig).valid).toBe(true);
    expect(validateModelConfig(vertexConfig, true).valid).toBe(true);
  });

  // 【補足】プロジェクト未設定なら無効となり、エラーメッセージが API キーとプロジェクトの両方の選択肢を案内する。
  it('still requires credentials for Vertex when no project is configured', () => {
    const result = validateModelConfig(vertexConfig);

    expect(result.valid).toBe(false);
    expect(result.errors[0].message).toContain('GOOGLE_API_KEY');
    expect(result.errors[0].message).toContain('GOOGLE_CLOUD_PROJECT');
  });

  // 【補足】authType が USE_VERTEX_AI であれば、環境変数に頼らず vertexai: true・apiKey なしで
  // GoogleGenAI が生成されることを確認（キーを渡すと Vertex Express モードになり ADC が無効になるため）。
  it('builds the client in Vertex mode from the auth type alone', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'my-project');
    // Deliberately unset: the mode must not depend on the side effect that
    // only the CLI pre-flight check writes.
    // 意図的に未設定にしている: モードの判定が、CLI の事前チェックだけが書き込む副作用
    // （GOOGLE_GENAI_USE_VERTEXAI 環境変数）に依存してはならないため。
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', '');
    vi.mocked(GoogleGenAI).mockClear();
    vi.mocked(GoogleGenAI).mockImplementation(
      () =>
        ({
          models: {
            embedContent: vi.fn().mockResolvedValue({ embeddings: [] }),
          },
        }) as unknown as GoogleGenAI,
    );

    const generator = await createContentGenerator(
      { model: 'gemini-2.5-pro', authType: AuthType.USE_VERTEX_AI },
      fakeConfig(),
    );
    await generator.embedContent({
      model: 'gemini-2.5-pro',
      contents: 'hello',
    });

    expect(GoogleGenAI).toHaveBeenCalledWith(
      expect.objectContaining({ vertexai: true, apiKey: undefined }),
    );
  });

  // 【補足】厳格モードのエラーでも、キーなしの代替手段（GOOGLE_CLOUD_PROJECT）を案内することを確認。
  it('keeps the strict error pointing at the keyless alternative', () => {
    const result = validateModelConfig(vertexConfig, true);

    expect(result.valid).toBe(false);
    expect(result.errors[0].message).toContain('GOOGLE_CLOUD_PROJECT');
  });

  // 【補足】Gemini API（USE_GEMINI）ではプロジェクトが設定されていてもキーなしを許可しない。
  it('does not extend the keyless path to the Gemini API auth type', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'my-project');

    const result = validateModelConfig({
      authType: AuthType.USE_GEMINI,
      model: 'gemini-2.5-pro',
    } as ContentGeneratorConfig);

    expect(result.valid).toBe(false);
    // The keyless hint is Vertex-specific: recommending a project to a Gemini
    // API user is the misleading-placeholder advice it exists to prevent.
    // キーなしの案内は Vertex 専用。Gemini API の利用者にプロジェクト設定を勧めるのは、
    // まさにこの仕組みが防ごうとしている誤解を招く助言になってしまう。
    expect(result.errors[0].message).not.toContain('GOOGLE_CLOUD_PROJECT');
  });

  // 【補足】設定エントリが独自のキー環境変数（apiKeyEnvKey）を宣言している場合は ADC にフォールバックせず、
  // その変数名を示して失敗し続けることを確認（ユーザーの意図したキーを黙って無視しないため）。
  it('keeps failing on the declared key variable when the entry has an envKey', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'my-project');

    const withEnvKey = {
      ...vertexConfig,
      apiKeyEnvKey: 'MY_VERTEX_KEY',
    } as ContentGeneratorConfig;
    const loose = validateModelConfig(withEnvKey);
    const strict = validateModelConfig(withEnvKey, true);

    expect(loose.valid).toBe(false);
    expect(loose.errors[0].message).toContain('MY_VERTEX_KEY');
    // Such an entry never takes the ADC path, so the keyless hint must not
    // appear: it would be advice that cannot work.
    // そのようなエントリは ADC の経路を通らないので、キーなしの案内を出してはならない。
    // 出しても機能しない助言になってしまう。
    expect(loose.errors[0].message).not.toContain('GOOGLE_CLOUD_PROJECT');
    expect(strict.valid).toBe(false);
    expect(strict.errors[0].message).not.toContain('GOOGLE_CLOUD_PROJECT');
  });
});
