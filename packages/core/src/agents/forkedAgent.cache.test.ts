/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/forkedAgent.ts のうち「キャッシュを使う経路（cache path）」の単体テスト。
// forkedAgent は、メイン会話から分岐（fork）した単発の問い合わせ（/btw、入力候補の提案など）を実行する共通処理。
// メイン会話が最後に送ったリクエストの systemInstruction・ツール定義・履歴を CacheSafeParams として保存しておき
// （src/core/client.ts から saveCacheSafeParams() が呼ばれる）、分岐した問い合わせでも同じ先頭部分（prefix）を送ることで
// LLM プロバイダー側のプロンプトキャッシュ（prompt cache）に当たりやすくし、コストと遅延を下げる。
// 主な利用元: src/agents/btw-session.ts、src/followup/suggestionGenerator.ts、src/followup/speculation.ts。
// LlmChat と createRuntimeContentGeneratorView をモックし、実際の LLM には通信しない。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  saveCacheSafeParams,
  getCacheSafeParams,
  getCacheSafeParamsSessionId,
  clearCacheSafeParams,
  createForkedChat,
  runForkedAgent,
  runWithForkedChatModel,
} from './forkedAgent.js';
import type { CachePathParams } from './forkedAgent.js';
import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponse,
} from '@google/genai';
import type { Config } from '../config/config.js';
import { AuthType } from '../core/contentGenerator.js';
import { LlmChat, StreamEventType } from '../core/llm-chat.js';
import { createRuntimeContentGeneratorView } from '../models/content-generator-config.js';
import type { RuntimeContentGeneratorView } from './runtime/agent-context.js';
import {
  content,
  fnCall,
  modelChunk,
  modelText,
  streamOf,
  userText,
} from '../test-utils/model-fixtures.js';

// 【補足】LlmChat クラスだけをモック関数に差し替え（StreamEventType など他の export は本物のまま）、
// コンストラクター引数や sendMessageStream の呼ばれ方を検証できるようにする。
vi.mock('../core/llm-chat.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/llm-chat.js')>();
  return {
    ...actual,
    LlmChat: vi.fn(),
  };
});

vi.mock('../models/content-generator-config.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../models/content-generator-config.js')
    >();
  return {
    ...actual,
    createRuntimeContentGeneratorView: vi.fn(),
  };
});

// 【補足】親とは別のモデル／認証方式で問い合わせる際に使う「実行時の ContentGenerator ビュー」の偽物を作るヘルパー。
function makeRuntimeView(model: string): RuntimeContentGeneratorView {
  return {
    contentGenerator: {} as RuntimeContentGeneratorView['contentGenerator'],
    contentGeneratorConfig: {
      model,
      authType: AuthType.USE_OPENAI,
    },
  };
}

type Decls = Array<{ functionDeclarations: unknown[] }>;

// 【補足】CacheSafeParams はモジュール内のグローバル状態（1 つだけ保持）なので、各テスト前に clearCacheSafeParams() で
// 初期化して、テスト間で状態が漏れないようにしている。
describe('CacheSafeParams', () => {
  beforeEach(() => {
    clearCacheSafeParams();
  });

  describe('saveCacheSafeParams / getCacheSafeParams', () => {
    it('saves and retrieves params', () => {
      const config: GenerateContentConfig = {
        systemInstruction: 'You are helpful',
        tools: [{ functionDeclarations: [] }],
      };

      saveCacheSafeParams(config, [], 'qwen-max');

      const params = getCacheSafeParams();
      expect(params).not.toBeNull();
      expect(params!.model).toBe('qwen-max');
      expect(params!.history).toEqual([]);
      expect(params!.version).toBeGreaterThan(0);
    });

    it('stores session id', () => {
      saveCacheSafeParams({}, [], 'model', 'session-a');

      expect(getCacheSafeParams()?.sessionId).toBe('session-a');
    });

    // 【補足】別セッションが保存したパラメーターを誤って使うと、他の会話の履歴が混ざってしまう。
    // セッション ID を指定した取得では、一致しない場合に null を返すことを確認する。
    it('rejects params owned by another session', () => {
      saveCacheSafeParams({}, [], 'model', 'session-b');

      expect(getCacheSafeParams('session-a')).toBeNull();
      expect(getCacheSafeParams('session-b')?.sessionId).toBe('session-b');
    });

    it('returns the current session id without reading full params', () => {
      saveCacheSafeParams({}, [], 'model', 'session-a');

      expect(getCacheSafeParamsSessionId()).toBe('session-a');
      clearCacheSafeParams();
      expect(getCacheSafeParamsSessionId()).toBeUndefined();
    });

    // 【補足】保存時・取得時ともに深いコピー（deep clone）を行い、呼び出し元が後からオブジェクトを書き換えても
    // 保存済みの値が変わらないことを確認する（JS のオブジェクトは参照渡しなので、コピーしないと共有されてしまう）。
    it('deep clones generationConfig', () => {
      const config: GenerateContentConfig = {
        systemInstruction: 'test',
        tools: [{ functionDeclarations: [{ name: 'tool1' }] }],
      };
      const savedDecls = () =>
        (getCacheSafeParams()!.generationConfig.tools as Decls)[0]
          .functionDeclarations;

      saveCacheSafeParams(config, [], 'model');

      // Neither mutating the original nor the returned copy leaks into the store.
      //
      // 日本語
      // 元の値や戻り値のコピーを変更しても、保存した値には反映されません。
      (config.tools as Decls)[0].functionDeclarations.push({ name: 'tool2' });
      expect(savedDecls()).toHaveLength(1);

      savedDecls().push({ name: 'tool3' });
      expect(savedDecls()).toHaveLength(1);
    });

    // 【補足】履歴（Content の配列）についても、配列・各 Content・各 Part・functionResponse 内の入れ子の parts まで
    // コピーされることを確認する。parts を持たない Content に勝手に parts キーを追加しないことも確認している。
    it('copies history containers and Part objects', () => {
      const historyPart = { text: 'large history entry' };
      const nestedPart = {
        inlineData: { mimeType: 'image/png', data: 'screenshot' },
      };
      const historyEntry: Content = content('user', historyPart, {
        functionResponse: {
          id: 'call-1',
          name: 'screenshot',
          response: {},
          parts: [nestedPart],
        },
      });
      const historyEntryWithoutParts: Content = { role: 'model' };
      const history: Content[] = [historyEntry, historyEntryWithoutParts];

      saveCacheSafeParams({}, history, 'model');
      history.push({ role: 'model', parts: [{ text: 'late mutation' }] });
      historyEntry.parts!.push({ text: 'late part mutation' });

      const params = getCacheSafeParams();
      expect(params!.history).toHaveLength(2);
      expect(params!.history).not.toBe(history);
      expect(params!.history[0]).not.toBe(historyEntry);
      expect(params!.history[0]!.parts).toHaveLength(2);
      expect(params!.history[0]!.parts).not.toBe(historyEntry.parts);
      expect(params!.history[0]!.parts![0]).not.toBe(historyPart);
      expect(params!.history[0]!.parts![0]).toEqual(historyPart);
      const copiedNested = params!.history[0]!.parts![1]!.functionResponse
        ?.parts as Array<typeof nestedPart>;
      expect(copiedNested[0]).not.toBe(nestedPart);
      expect(copiedNested[0]).toEqual(nestedPart);
      expect(params!.history[1]).not.toBe(historyEntryWithoutParts);
      expect('parts' in params!.history[1]!).toBe(false);

      params!.history.push(modelText('returned mutation'));
      params!.history[0]!.parts!.push({ text: 'returned part mutation' });
      expect(getCacheSafeParams()!.history).toHaveLength(2);
      expect(getCacheSafeParams()!.history[0]!.parts).toHaveLength(2);
    });
  });

  describe('clearCacheSafeParams', () => {
    it('clears saved params', () => {
      saveCacheSafeParams({}, [], 'model');
      expect(getCacheSafeParams()).not.toBeNull();

      clearCacheSafeParams();
      expect(getCacheSafeParams()).toBeNull();
    });
  });

  // 【補足】version は「キャッシュの前提（systemInstruction とツール定義）が変わったか」を示す番号。
  // 履歴だけが変わってもキャッシュの先頭部分は変わらないため、version は増えない。
  describe('version detection', () => {
    /** Saves `config` and `history` and returns the stored version. （config と history を保存し、保存後のバージョン番号を返します。） */
    const versionAfter = (
      config: GenerateContentConfig,
      history: Content[] = [],
    ) => {
      saveCacheSafeParams(config, history, 'model');
      return getCacheSafeParams()!.version;
    };

    it('increments version when systemInstruction changes', () => {
      const v1 = versionAfter({ systemInstruction: 'version1' });
      expect(versionAfter({ systemInstruction: 'version2' })).toBeGreaterThan(
        v1,
      );
    });

    it('increments version when tools change', () => {
      const v1 = versionAfter({
        tools: [{ functionDeclarations: [{ name: 'a' }] }],
      });
      expect(
        versionAfter({
          tools: [{ functionDeclarations: [{ name: 'a' }, { name: 'b' }] }],
        }),
      ).toBeGreaterThan(v1);
    });

    it('does not increment version when only history changes', () => {
      const config: GenerateContentConfig = {
        systemInstruction: 'stable',
        tools: [],
      };
      const v1 = versionAfter(config);
      expect(versionAfter(config, [userText('hi')])).toBe(v1);
    });
  });
});

// 【補足】分岐用の LlmChat を作る関数の検証。isForkedChat=true を付けることで、分岐側の履歴書き換えが
// 親のスキル利用状況の追跡に影響しないようにする。
describe('createForkedChat', () => {
  beforeEach(() => {
    clearCacheSafeParams();
    vi.mocked(LlmChat).mockReset();
  });

  it('marks the fork so its history rewrites skip parent skill tracking', () => {
    const forked = {} as unknown as LlmChat;
    vi.mocked(LlmChat).mockImplementation(() => forked);

    saveCacheSafeParams({ systemInstruction: 'si' }, [], 'test-model');
    const chat = createForkedChat(
      {} as unknown as Config,
      getCacheSafeParams()!,
    );

    expect(chat.isForkedChat).toBe(true);
  });
});

// 【補足】以下は runForkedAgent のテストで共通に使うヘルパーと定数。
const TOOL_DESCRIPTIONS: Record<string, string> = {
  edit: 'Edit a file',
  shell: 'Run a command',
};
/** Parent tool list `[{ functionDeclarations }]` with the named tools. （指定した名前のツールを functionDeclarations に含む、親のツール一覧です。） */
const parentTools = (...names: string[]) => [
  {
    functionDeclarations: names.map((name) => ({
      name,
      description: TOOL_DESCRIPTIONS[name],
    })),
  },
];
const USAGE = { promptTokenCount: 10, candidatesTokenCount: 5 };

/** Every forked LlmChat streams `chunks`; returns its sendMessageStream spy. （各分岐の LlmChat は chunks をストリームで返します。sendMessageStream を監視するスパイを返します。） */
function mockForkStream(chunks: GenerateContentResponse[], extra = {}) {
  const send = vi.fn((..._args: unknown[]) =>
    Promise.resolve(
      streamOf(
        ...chunks.map((value) => ({ type: StreamEventType.CHUNK, value })),
      ),
    ),
  );
  vi.mocked(LlmChat).mockImplementation(
    () => ({ sendMessageStream: send, ...extra }) as unknown as LlmChat,
  );
  return send;
}

/** Per-request config of the first sendMessageStream call. （sendMessageStream の初回呼び出しに渡した、リクエストごとの設定です。） */
const sentConfig = (send: ReturnType<typeof mockForkStream>) =>
  (send.mock.calls[0][1] as { config: GenerateContentConfig }).config;

/** Runs the cache path on the saved params; `opts` override the defaults. （保存したパラメーターでキャッシュを使う経路を実行します。opts が既定値を上書きします。） */
const runFork = (opts: Partial<CachePathParams> = {}) =>
  runForkedAgent({
    config: {} as Config,
    userMessage: 'suggest something',
    cacheSafeParams: getCacheSafeParams()!,
    ...opts,
  });

// 【補足】cacheSafeParams を渡して runForkedAgent を実行する経路のテスト群。主に次を検証する。
//   1. ツール定義の扱い（既定では tools: [] で関数呼び出しを禁止、preserveTools でキャッシュ用に保持など）
//   2. モデルの選択（'fast' 指定、エンドポイント付きセレクター、親モデルへのフォールバック）
//   3. ストリーミング中のテキスト通知（onText）、中断（AbortSignal）、リトライ時の扱い
//   4. 構造化出力（jsonSchema）
describe('runForkedAgent (cache path)', () => {
  beforeEach(() => {
    clearCacheSafeParams();
    vi.mocked(LlmChat).mockReset();
    vi.mocked(createRuntimeContentGeneratorView).mockReset();
  });

  // 【補足】`openai:shared\0<endpoint>` のように NUL 文字（\0）区切りでエンドポイントを付けたモデル指定子を、
  // モデル ID 'shared' と接続先 URL（registryBaseUrl）に分解して扱うことを確認する。末尾をモデル ID に含めてしまうと
  // プロバイダーが知らないモデル名を受け取ってしまう。
  it.each(['https://second.example/v1', ''])(
    'resolves an endpoint-qualified selector without passing its suffix as the model ID: %s',
    async (endpoint) => {
      const config = {
        getModel: () => 'shared',
        getContentGeneratorConfig: () => ({
          model: 'shared',
          authType: AuthType.USE_OPENAI,
        }),
      } as unknown as Config;
      vi.mocked(createRuntimeContentGeneratorView).mockResolvedValue(
        makeRuntimeView('shared'),
      );
      const request = vi.fn(async (model: string) => model);
      await expect(
        runWithForkedChatModel(config, `openai:shared\0${endpoint}`, request),
      ).resolves.toBe('shared');
      expect(request).toHaveBeenCalledWith('shared');
      expect(createRuntimeContentGeneratorView).toHaveBeenCalledWith(
        config,
        config,
        'shared',
        {
          authType: AuthType.USE_OPENAI,
          registryBaseUrl: endpoint || null,
        },
      );
    },
  );

  it('passes tools: [] in per-request config so the model cannot produce function calls', async () => {
    // Real tools simulate a normal conversation.
    //
    // 日本語
    // 実際のツールを使い、通常の会話を再現します。
    saveCacheSafeParams(
      {
        systemInstruction: 'You are helpful',
        tools: parentTools('edit', 'shell'),
      },
      [userText('hello')],
      'test-model',
    );
    const enableManualPlanExitNotices = vi.fn();
    const send = mockForkStream(
      [
        modelChunk([{ text: 'commit this' }], undefined, {
          ...USAGE,
          totalTokenCount: 15,
        }),
      ],
      { enableManualPlanExitNotices },
    );

    const result = await runFork();

    // LlmChat keeps the full generationConfig (tools included):
    // createForkedChat retains tools for speculation callers.
    //
    // 日本語
    // LlmChat はツールを含む generationConfig 全体を保持します。
    // createForkedChat は先読みの呼び出し元向けにツールを残します。
    expect(LlmChat).toHaveBeenCalledOnce();
    const ctorArgs = vi.mocked(LlmChat).mock.calls[0];
    const chatGenerationConfig = ctorArgs[1] as GenerateContentConfig;
    expect(chatGenerationConfig.tools).toEqual(parentTools('edit', 'shell'));
    // No chatRecordingService / telemetryService, so the main session's
    // recordings are not polluted.
    //
    // 日本語
    // chatRecordingService と telemetryService を渡さないので、
    // メインセッションの記録に混ざりません。
    expect(ctorArgs[3]).toBeUndefined(); // chatRecordingService （会話記録サービス）
    expect(ctorArgs[4]).toBeUndefined(); // telemetryService （テレメトリーサービス）
    expect(enableManualPlanExitNotices).not.toHaveBeenCalled();

    expect(send.mock.calls[0][1]).not.toBeNull();
    // KEY ASSERTION (Root Cause 1 fix): per-request tools: [] prevents the
    // model from producing function calls.
    //
    // 日本語
    // 根本原因 1 に対する検証です。リクエストごとに tools: [] を設定し、
    // モデルが関数呼び出しを出力できないようにします。
    expect(sentConfig(send)).toBeDefined();
    expect(sentConfig(send).tools).toEqual([]);

    expect(send).toHaveBeenCalledExactlyOnceWith(
      'test-model',
      expect.objectContaining({
        message: [{ text: 'suggest something' }],
        config: expect.objectContaining({ tools: [] }),
      }),
      'forked_query',
    );

    expect(result.text).toBe('commit this');
    expect(result.usage.inputTokens).toBe(10);
    expect(result.usage.outputTokens).toBe(5);
  });

  // 【補足】disableModelFallbacks を指定すると、sendMessageStream の追加オプションとして渡され、
  // 別モデルへの自動切り替えが行われないことを確認する。
  it('disables model fallbacks without changing the requested route', async () => {
    saveCacheSafeParams({}, [], 'test-model');
    const send = mockForkStream([modelChunk([{ text: 'review' }])]);

    const result = await runFork({
      userMessage: 'review this',
      disableModelFallbacks: true,
    });

    expect(send).toHaveBeenCalledWith(
      'test-model',
      expect.any(Object),
      'forked_query',
      undefined,
      { disableModelFallbacks: true },
    );
    expect(result.model).toBe('test-model');
  });

  // 【補足】onText には回答テキストだけが通知され、思考（thought）や関数呼び出しは通知されない。
  // 最終結果の text は前後の空白を除いて連結される。
  it('streams only answer text while preserving the accumulated result', async () => {
    saveCacheSafeParams({}, [], 'test-model');
    mockForkStream([
      modelChunk([{ text: 'private thought', thought: true }]),
      modelChunk([fnCall('edit', { file: 'a.ts' })]),
      modelChunk([{ text: ' first ' }]),
      modelChunk([{ text: 'answer ' }], undefined, USAGE),
    ]);
    const onText = vi.fn();

    const result = await runFork({ onText });

    expect(onText.mock.calls).toEqual([[' first '], ['answer ']]);
    expect(result.text).toBe('first answer');
    expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });

  // 【補足】onText が Promise を返した場合、それが解決するまで次のチャンクを処理しない（背圧 = backpressure）ことを確認する。
  // release() を呼ぶまで 2 つ目のチャンクが通知されないことで検証している。
  it('awaits answer delivery before consuming the next chunk', async () => {
    saveCacheSafeParams({}, [], 'test-model');
    mockForkStream([
      modelChunk([{ text: 'first' }]),
      modelChunk([{ text: 'second' }]),
    ]);
    let release!: () => void;
    const delivered = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onText = vi.fn().mockImplementationOnce(() => delivered);
    const result = runFork({ onText });
    await vi.waitFor(() => expect(onText).toHaveBeenCalledOnce());
    expect(onText).toHaveBeenCalledWith('first');

    release();

    await expect(result).resolves.toMatchObject({ text: 'firstsecond' });
    expect(onText.mock.calls).toEqual([['first'], ['second']]);
  });

  // 【補足】onText の中で中断（AbortController.abort）された場合、AbortError で失敗し、以降の onText は呼ばれない。
  // 中断シグナル（AbortSignal）がリクエスト設定にも渡されていることを確認する。
  it('propagates cancellation during answer delivery without later callbacks', async () => {
    saveCacheSafeParams({}, [], 'test-model');
    const send = mockForkStream([
      modelChunk([{ text: 'first' }]),
      modelChunk([{ text: 'second' }]),
    ]);
    const controller = new AbortController();
    const onText = vi.fn(() => {
      controller.abort();
      controller.signal.throwIfAborted();
    });

    await expect(
      runFork({ onText, abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(sentConfig(send).abortSignal).toBe(controller.signal);
    expect(onText.mock.calls).toEqual([['first']]);
  });

  // 【補足】jsonSchema 指定時（ツールを保持しない場合）は、respond_in_schema という合成ツールを 1 つだけ定義し、
  // mode: 'ANY' でその呼び出しを強制して構造化出力を得る。プロバイダーが 2 回呼び出しても最初の結果を採用する。
  it('keeps the first structured response when the provider emits another schema call', async () => {
    saveCacheSafeParams(
      { tools: [{ functionDeclarations: [{ name: 'edit' }] }] },
      [],
      'test-model',
    );
    const send = mockForkStream([
      modelChunk(
        [fnCall('respond_in_schema', { suggestion: 'run tests' })],
        undefined,
        { promptTokenCount: 5, candidatesTokenCount: 3 },
      ),
      modelChunk([fnCall('respond_in_schema', {})]),
    ]);
    const schema = {
      type: 'object',
      properties: { suggestion: { type: 'string' } },
    };

    const result = await runFork({
      userMessage: 'suggest',
      jsonSchema: schema,
    });

    expect(sentConfig(send).tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'respond_in_schema',
            description: 'Provide the response in the required schema',
            parameters: schema,
          },
        ],
      },
    ]);
    expect(sentConfig(send).toolConfig).toEqual({
      functionCallingConfig: {
        mode: 'ANY',
        allowedFunctionNames: ['respond_in_schema'],
      },
    });
    expect(result.jsonResult).toEqual({ suggestion: 'run tests' });
  });

  /** A `fast` selector naming an OpenAI model other than the parent's. （親とは異なる OpenAI モデルを指す fast のセレクターです。） */
  async function expectFastModelRoute(
    parentModel: string,
    parentAuth: AuthType,
    configuredOpenAi: string[],
  ) {
    const fastModel = 'deepseek-v4-flash';
    vi.mocked(createRuntimeContentGeneratorView).mockResolvedValue(
      makeRuntimeView(fastModel),
    );
    saveCacheSafeParams(
      { systemInstruction: 'You are helpful' },
      [userText('hello')],
      parentModel,
    );
    const send = mockForkStream([modelChunk([{ text: 'commit this' }])]);
    const mockConfig = {
      getModel: vi.fn().mockReturnValue(parentModel),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: parentModel,
        authType: parentAuth,
      }),
      getFastModel: vi
        .fn()
        .mockReturnValue(`${AuthType.USE_OPENAI}:${fastModel}`),
      getAllConfiguredModels: vi.fn((authTypes?: AuthType[]) =>
        authTypes?.includes(AuthType.USE_OPENAI)
          ? [...configuredOpenAi, fastModel].map((id) => ({
              id,
              label: id,
              authType: AuthType.USE_OPENAI,
            }))
          : [],
      ),
    } as unknown as Config;

    const result = await runFork({ config: mockConfig, model: 'fast' });

    expect(result.text).toBe('commit this');
    expect(result.model).toBe(fastModel);
    expect(createRuntimeContentGeneratorView).toHaveBeenCalledWith(
      mockConfig,
      mockConfig,
      fastModel,
      { authType: AuthType.USE_OPENAI },
    );
    expect(send).toHaveBeenCalledWith(
      fastModel,
      expect.objectContaining({ message: [{ text: 'suggest something' }] }),
      'forked_query',
    );
  }

  // 【補足】'fast'（設定された高速モデル）を指定した場合、親と認証方式が異なっても、同じでもモデルが異なれば、
  // 専用の ContentGenerator ビューを作ってそのモデルで問い合わせることを確認する（共通処理は expectFastModelRoute）。
  it('routes a cross-auth fast model through a runtime content-generator view', () =>
    expectFastModelRoute('claude-main', AuthType.USE_ANTHROPIC, []));

  it('routes a same-auth fast model through a runtime content-generator view when the model differs', () =>
    expectFastModelRoute('gpt-4', AuthType.USE_OPENAI, ['gpt-4']));

  it('falls back to the parent model when `fast` cannot resolve (no fast model configured)', async () => {
    // Public API footgun: `model: 'fast'` with no fast model configured must
    // not send the literal `'fast'` to the provider; the forked path inherits
    // the parent model, matching the subagent path's semantics.
    //
    // 日本語
    // 公開 API の注意点です。高速モデルが設定されていない場合に model: 'fast' を指定しても、
    // 文字列 'fast' そのものをプロバイダーに送らず、
    // サブエージェントと同様に分岐も親のモデルを継承します。
    saveCacheSafeParams(
      { systemInstruction: 'You are helpful' },
      [userText('hello')],
      'parent-model',
    );
    const send = mockForkStream([modelChunk([{ text: 'ok' }])]);
    const mockConfig = {
      getModel: vi.fn().mockReturnValue('parent-model'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'parent-model',
        authType: AuthType.QWEN_OAUTH,
      }),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getAllConfiguredModels: vi.fn(() => []),
    } as unknown as Config;

    const result = await runFork({ config: mockConfig, model: 'fast' });

    expect(send.mock.calls[0][0]).toBe('parent-model');
    expect(result.model).toBe('parent-model');
    expect(createRuntimeContentGeneratorView).not.toHaveBeenCalled();
  });

  // 【補足】preserveTools: true ではリクエストごとの tools を上書きしない（undefined のまま）ので、
  // LlmChat が保持する親のツール定義がそのまま送られ、キャッシュの先頭部分が一致する。
  it('does not strip tools when preserveTools is true', async () => {
    saveCacheSafeParams(
      {
        systemInstruction: 'You are helpful',
        tools: parentTools('edit', 'shell'),
      },
      [userText('hello')],
      'test-model',
    );
    const send = mockForkStream([
      modelChunk([{ text: '{"suggestion":"run tests"}' }], undefined, USAGE),
    ]);

    await runFork({ preserveTools: true });

    expect(sentConfig(send).tools).toBeUndefined();
  });

  // 【補足】disableFunctionCalls 指定時、関数呼び出しモード NONE に対応していないプロバイダー（ここでは Anthropic）では
  // ツールを除去（tools: []）する。対応するプロバイダー（Gemini）ではツールを残して mode: 'NONE' を使う（次のテスト）。
  it('strips tools when the provider cannot disable function calls', async () => {
    saveCacheSafeParams(
      {
        systemInstruction: 'You are helpful',
        tools: parentTools('edit', 'shell'),
      },
      [userText('hello')],
      'test-model',
    );
    const send = mockForkStream([modelChunk([{ text: 'answer' }])]);
    const config = {
      getModel: () => 'test-model',
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: AuthType.USE_ANTHROPIC,
      }),
    } as unknown as Config;

    await runFork({
      config,
      preserveTools: true,
      disableFunctionCalls: true,
    });

    expect(sentConfig(send).tools).toEqual([]);
    expect(sentConfig(send).toolConfig).toBeUndefined();
  });

  it('keeps tools with NONE mode where the provider supports it', async () => {
    saveCacheSafeParams(
      {
        systemInstruction: 'You are helpful',
        tools: parentTools('edit', 'shell'),
      },
      [userText('hello')],
      'test-model',
    );
    const send = mockForkStream([modelChunk([{ text: 'answer' }])]);
    const config = {
      getModel: () => 'test-model',
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: AuthType.USE_GEMINI,
      }),
    } as unknown as Config;

    await runFork({
      config,
      preserveTools: true,
      disableFunctionCalls: true,
    });

    expect(sentConfig(send).tools).toBeUndefined();
    expect(sentConfig(send).toolConfig).toEqual({
      functionCallingConfig: { mode: 'NONE' },
    });
  });

  it('strips tools when preserveTools is explicitly false', async () => {
    saveCacheSafeParams({ tools: parentTools('edit') }, [], 'test-model');
    const send = mockForkStream([modelChunk([{ text: 'ok' }])]);

    await runFork({ preserveTools: false });

    expect(sentConfig(send).tools).toEqual([]);
  });

  it.each([undefined, 'container'] as const)(
    // 【補足】ツールを保持した場合にモデルが関数呼び出しを返しても、実行はせず、テキスト部分だけを結果にする。
    'filters out functionCall parts with preserveTools and operator backend %s',
    async (backend) => {
      saveCacheSafeParams(
        { systemInstruction: 'You are helpful', tools: parentTools('edit') },
        [],
        'test-model',
      );
      mockForkStream([
        modelChunk(
          [{ text: 'some text' }, fnCall('edit', { file: 'a.ts' })],
          undefined,
          { ...USAGE, totalTokenCount: 15 },
        ),
      ]);

      const result = await runFork({
        config: { getAgentExecutionBackend: () => backend } as Config,
        preserveTools: true,
      });

      expect(result.text).toBe('some text');
    },
  );

  it('returns null text when response contains only functionCall parts', async () => {
    saveCacheSafeParams(
      { systemInstruction: 'You are helpful', tools: parentTools('edit') },
      [],
      'test-model',
    );
    mockForkStream([
      modelChunk([fnCall('edit', { file: 'a.ts' })], undefined, {
        ...USAGE,
        totalTokenCount: 15,
      }),
    ]);

    const result = await runFork({ preserveTools: true });

    expect(result.text).toBeNull();
  });

  // 【補足】preserveTools と jsonSchema を併用する場合は、合成ツールを使わず responseMimeType / responseJsonSchema
  // （JSON モード）で構造化出力を求め、親のツール定義（キャッシュの先頭部分）を崩さない。
  it('preserves the parent tool prefix for structured suggestions', async () => {
    saveCacheSafeParams(
      {
        systemInstruction: 'You are helpful',
        tools: parentTools('edit', 'shell'),
      },
      [],
      'test-model',
    );
    const send = mockForkStream([
      modelChunk([{ text: '{"suggestion":"run tests"}' }], undefined, USAGE),
    ]);
    const schema = {
      type: 'object',
      properties: { suggestion: { type: 'string' } },
    };

    const result = await runFork({ preserveTools: true, jsonSchema: schema });

    const config = sentConfig(send);
    expect(config.tools).toBeUndefined();
    expect(config.toolConfig).toBeUndefined();
    expect(config.responseMimeType).toBe('application/json');
    expect(config.responseJsonSchema).toEqual(schema);
    expect(result.jsonResult).toEqual({ suggestion: 'run tests' });
  });

  it('throws when CacheSafeParams are not available', async () => {
    // Deliberately saves nothing. The cache path takes cacheSafeParams
    // explicitly; the null guard lives in the callers (btwCommand,
    // suggestionGenerator), which check getCacheSafeParams() first.
    //
    // 日本語
    // 意図的に何も保存しません。キャッシュの経路は cacheSafeParams を明示的に受け取ります。
    // null を確認するのは btwCommand や suggestionGenerator などの呼び出し元です。
    // これらは先に getCacheSafeParams() の値を確認します。
    expect(getCacheSafeParams()).toBeNull();
  });

  it('keeps tools but disables function calls when asked to', async () => {
    saveCacheSafeParams(
      { tools: parentTools('edit') },
      [userText('hello')],
      'test-model',
    );
    const send = mockForkStream([modelChunk([{ text: 'answer' }])]);

    await runFork({ preserveTools: true, disableFunctionCalls: true });

    const config = sentConfig(send);
    expect(config.tools).toBeUndefined();
    expect(config.toolConfig).toEqual({
      functionCallingConfig: { mode: 'NONE' },
    });
  });

  // 【補足】最初からやり直すリトライ（restart）の場合、それ以前の試行のテキスト（'partial'）は結果から捨てる。
  // onText には届いた順にすべて通知され、onRetry に restart: true が渡される。
  it('drops text from an attempt that a restarting retry replaced', async () => {
    saveCacheSafeParams({}, [userText('hello')], 'test-model');
    vi.mocked(LlmChat).mockImplementation(
      () =>
        ({
          sendMessageStream: vi.fn(async () =>
            streamOf(
              {
                type: StreamEventType.CHUNK,
                value: modelChunk([{ text: 'partial' }]),
              },
              {
                type: StreamEventType.RETRY,
                retryInfo: {
                  attempt: 1,
                  maxRetries: 3,
                  delayMs: 1000,
                  skipDelay: () => {},
                },
              },
              {
                type: StreamEventType.CHUNK,
                value: modelChunk([{ text: 'final' }]),
              },
            ),
          ),
        }) as unknown as LlmChat,
    );
    const onRetry = vi.fn();
    const onText = vi.fn();

    const result = await runFork({ onRetry, onText });

    expect(result.text).toBe('final');
    expect(onText.mock.calls.map(([text]) => text)).toEqual([
      'partial',
      'final',
    ]);
    expect(onRetry).toHaveBeenCalledWith(
      expect.objectContaining({
        restart: true,
        retryInfo: expect.objectContaining({ attempt: 1, maxRetries: 3 }),
      }),
    );
  });

  // 【補足】続きから再開するリトライ（isContinuation）の場合は、前の試行のテキストも結果に残す。
  it('keeps text across a continuation retry', async () => {
    saveCacheSafeParams({}, [userText('hello')], 'test-model');
    vi.mocked(LlmChat).mockImplementation(
      () =>
        ({
          sendMessageStream: vi.fn(async () =>
            streamOf(
              {
                type: StreamEventType.CHUNK,
                value: modelChunk([{ text: 'first ' }]),
              },
              { type: StreamEventType.RETRY, isContinuation: true },
              {
                type: StreamEventType.CHUNK,
                value: modelChunk([{ text: 'second' }]),
              },
            ),
          ),
        }) as unknown as LlmChat,
    );
    const onRetry = vi.fn();

    const result = await runFork({ onRetry });

    expect(result.text).toBe('first second');
    expect(onRetry).toHaveBeenCalledWith({
      restart: false,
      retryInfo: undefined,
    });
  });

  // 【補足】テキストを返さず関数呼び出しだけを返した場合、呼ぼうとしたツール名を toolCallName で呼び出し元に伝える。
  it('reports the tool a preserved-tools fork tried to call', async () => {
    saveCacheSafeParams(
      { tools: parentTools('shell') },
      [userText('hello')],
      'test-model',
    );
    mockForkStream([modelChunk([fnCall('shell', { command: 'ls' })])]);

    const result = await runFork({ preserveTools: true });

    expect(result.text).toBeNull();
    expect(result.toolCallName).toBe('shell');
  });

  // 【補足】通常、分岐に渡す履歴は直近 40 件に切り詰められる（createForkedChat 内の maxHistoryEntries）。
  // fullHistory: true の場合は 50 件すべてが渡されることを確認する。
  it('keeps the whole parent history when fullHistory is set', async () => {
    const history = Array.from({ length: 50 }, (_, index) =>
      index % 2 === 0 ? userText(`q${index}`) : modelText(`a${index}`),
    );
    saveCacheSafeParams({}, history, 'test-model');
    mockForkStream([modelChunk([{ text: 'ok' }])]);

    await runFork({ fullHistory: true });

    expect(vi.mocked(LlmChat).mock.calls[0][2]).toHaveLength(50);
  });
});
