/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '@qwen-code/resource';
import { CustomProviderRegistry } from '../provider/custom/registry.js';
import type { Config } from '../config/config.js';
import { ENV_BUSINESS_SUB_TASK } from '../config/brand.js';
import { MaxOutputTokensError } from '../core/max-output-tokens.js';
import { systemPromptFromText } from '../prompts/system-prompt.js';
import { ModelProviderManager } from '../provider/impl/modelProviderManager.js';
import { ModelTransportManager } from '../provider/transport/modelTransportManager.js';
import type { Model } from '../provider/model/model.js';
import type { ModelSelectContext } from '../provider/model/modelSelectContext.js';
import type { ModelStreamRequest } from '../provider/modelStreamRequest.js';

// 【補足】このファイルの役割: insights/modelRequest.ts の generateInsight() の単体テスト。
// generateInsight() は /insights 機能（facetExtractor.ts・insightGenerator.ts）が LLM を呼ぶ共通入口で、
//   1. セッションのモデルプロバイダーを同期し、用途 'insights' でモデルを選ぶ（select）
//   2. 必要なら JSON Schema の指示をシステムプロンプトに付けて推論する（inference）
//   3. 空応答・不正 JSON・スキーマ違反のときだけ再試行する
// という流れを持つ。ここでは本物の ModelProviderManager を使い、その下のプロバイダー（select/inference）だけを
// 偽物に差し替えて、プロバイダーの切り替え・BYOK（Bring Your Own Key: ユーザー自身の API キーで使う独自モデル）・
// 再試行・キャンセル・課金用メタ情報（business）の引き継ぎを検証する。

// 【補足】inference() に渡るリクエストの型。ModelStreamRequest に、qoder 独自の識別情報
// （sessionId / requestSetId / requestId）、課金・追跡用の business、ホスト由来の customContext を加えたもの。
// `&` は交差型（intersection type）で、両方の型のプロパティを併せ持つ型を表す。
type InsightModelRequest = ModelStreamRequest & {
  qoder: {
    identity: { sessionId?: string; requestSetId?: string; requestId?: string };
    business?: unknown;
    customContext?: Readonly<Record<string, string>>;
  };
};
import type { ModelStreamResponse } from '../provider/modelStreamResponse.js';
import {
  businessInfoContext,
  customContextContext,
  requestSetIdContext,
} from '../utils/sessionIdContext.js';
import { generateInsight } from './modelRequest.js';

// 【補足】テスト用の最小限のモデル定義を作るヘルパー（source は既定で 'qoder' = プラットフォーム提供モデル）。
function model(key: string): Model {
  return {
    key,
    source: 'qoder',
    displayName: key,
    capabilities: {
      tools: false,
      vision: false,
      reasoning: { supported: true, supportedEfforts: ['none', 'high'] },
      contextWindows: [],
    },
    limits: { maxContextTokens: 32000, maxOutputTokens: 4096 },
  };
}

// 【補足】inference() の戻り値（ストリーミング応答）を作るヘルパー。
// events は空のストリーム、completed は最終メッセージで解決する Promise。
// thinking（推論過程）ブロックはテキストとして返してはいけないので、わざと含めている。
// stopReason に null を渡すと「終了理由なし＝途中で切れた応答」を表現できる。
function response(
  text = 'hello',
  stopReason: 'end_turn' | 'max_tokens' | null = 'end_turn',
): ModelStreamResponse {
  const message: Awaited<ModelStreamResponse['completed']> = {
    messageId: 'message',
    model: 'selected',
    stopReason: stopReason ?? undefined,
    blocks: [
      { type: 'thinking', thinking: 'private' },
      { type: 'text', text },
    ],
  };
  return {
    events: (async function* () {})(),
    completed: Promise.resolve(message),
    partial: Promise.resolve({
      messageId: message.messageId,
      model: message.model,
      stopReason: message.stopReason,
      blocks: message.blocks,
      openBlocks: new Map(),
    }),
  };
}

// 【補足】偽のモデルプロバイダーを作るヘルパー。select() は常に selected モデルと推論設定
// （reasoning effort: high, コンテキスト 32000）を返し、inference() は text を返す。
// select / inference は vi.fn なので呼ばれ方を検査できる。
function provider(
  id: string,
  models: Model[],
  selected = models[0],
  text = 'hello',
) {
  return {
    providerId: id,
    start: async () => {},
    stop: async () => {},
    getModel: async (key: string) => models.find((entry) => entry.key === key),
    listModels: async () => models,
    getModelConfig: () => undefined,
    setModelConfig: () => true,
    select: vi.fn(async (_context: ModelSelectContext) => ({
      model: selected,
      config: { reasoning: { effort: 'high' as const }, context: { contextWindow: 32000 } },
    })),
    inference: vi.fn(async (_request: InsightModelRequest) => response(text)),
  };
}

// 【補足】標準のテスト環境を作る。プラットフォーム（qoder）プロバイダーだけを持つ本物の
// ModelProviderManager に、わざと古いメインモデル（'stale-session'）を設定しておき、
// generateInsight() が Config.getModel() の 'session' に同期し直すことを検証できるようにしている。
// options は generateInsight() に渡す標準のリクエスト（解析対象の履歴セッション ID 'history-session'）。
function setup() {
  const sessionModel = model('session');
  const selectedModel = model('selected');
  const qoder = provider('qoder', [sessionModel, selectedModel], selectedModel);
  const { select, inference } = qoder;
  const manager = new ModelProviderManager({
    userProviders: [qoder],
    modelTransportManager: new ModelTransportManager([]),
    settingsService: new SettingsService(),
  });
  manager.setMainModel(model('stale-session'));
  const config = {
    getModelProviderManager: () => manager,
    getModel: () => 'session',
    getModelRequestIdentity: () => 'test-account',
    getSessionId: () => 'history-session',
    isConfiguredCustomProviderModelKey: () => false,
  } as unknown as Config;
  const options = {
    sessionId: 'history-session',
    messages: [{ role: 'user' as const, content: 'Analyze this session' }],
    systemPrompt: systemPromptFromText('Analyze coding activity.'),
    abortSignal: new AbortController().signal,
    promptId: 'insights-test',
  };
  return {
    generate: (options: Parameters<typeof generateInsight>[1]) =>
      generateInsight(config, options),
    config,
    manager,
    select,
    inference,
    sessionModel,
    selectedModel,
    resolution: {
      model: selectedModel,
      config: { reasoning: { effort: 'high' as const }, context: { contextWindow: 32000 } },
    },
    options,
  };
}

// 【補足】「topics は文字列の配列で必須」という JSON Schema。スキーマ検証・再試行のテストで使う。
const schema = {
  type: 'object',
  properties: { topics: { type: 'array', items: { type: 'string' } } },
  required: ['topics'],
};

// 【補足】偽タイマー・spy・環境変数のスタブを毎回元に戻し、テスト間の干渉を防ぐ。
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('generateInsight', () => {
  // 【補足】アカウント（ログイン ID）が無くても、BYOK のローカルプロバイダーのモデルがメインなら
  // それを使って生成できることを確認する。select() には用途・メインモデルが渡り、
  // プラットフォーム側（f.inference）は呼ばれない。
  it('uses an available BYOK provider without an account or legacy registry projection', async () => {
    const f = setup();
    const main = { ...model('local/main'), source: 'local' };
    const local = provider('local', [main], main, 'BYOK insights');
    const manager = new ModelProviderManager({
      userProviders: [local],
      modelTransportManager: new ModelTransportManager([]),
      settingsService: new SettingsService(),
    });
    const registry = new CustomProviderRegistry();
    const config = {
      ...f.config,
      getModelProviderManager: () => manager,
      getModel: () => main.key,
      getModelRequestIdentity: () => '',
      isConfiguredCustomProviderModelKey: () => true,
      getCustomProviderRegistry: () => registry,
    } as unknown as Config;

    expect(await generateInsight(config, f.options)).toBe('BYOK insights');
    expect(local.select).toHaveBeenCalledExactlyOnceWith({
      purpose: 'insights',
      mainModel: main,
      parentSelection: undefined,
    });
    expect(f.inference).not.toHaveBeenCalled();
  });

  // 【補足】セッションのモデルが BYOK（local/main）→ プラットフォーム（platform）と切り替わったとき、
  // 毎回正しいプロバイダーへ同期（session anchor = セッションの基準モデルの更新）されることを確認する。
  // 1 回目は local の select/inference が使われ、2 回目は platform の select が使われる。
  // `let key` を書き換えることで、Config.getModel() の戻り値を途中で変えている。
  it('uses the shared session anchor synchronization when switching providers in either direction', async () => {
    const f = setup();
    const main = { ...model('local/main'), source: 'local' };
    const helper = { ...model('local/helper'), source: 'local' };
    const local = provider('local', [main, helper], helper, 'custom result');
    const platform = provider('qoder', [model('platform')]);
    const manager = new ModelProviderManager({
      userProviders: [platform, local],
      modelTransportManager: new ModelTransportManager([]),
      settingsService: new SettingsService(),
    });
    manager.setMainModel(model('old-platform-anchor'));
    let key = main.key;
    const config = {
      ...f.config,
      getModelProviderManager: () => manager,
      getModel: () => key,
      isConfiguredCustomProviderModelKey: (value: string) =>
        value.startsWith('local/'),
      getCustomProviderRegistry: () => ({ isCustomProviderModel: () => true }),
    } as unknown as Config;
    expect(await generateInsight(config, f.options)).toBe('custom result');
    expect(local.select).toHaveBeenCalledExactlyOnceWith({
      purpose: 'insights',
      mainModel: main,
      parentSelection: undefined,
    });
    expect(local.inference).toHaveBeenCalledWith(
      expect.objectContaining({ resolution: expect.objectContaining({ model: helper }) }),
    );
    expect(platform.select).not.toHaveBeenCalled();
    key = 'platform';
    expect(await generateInsight(config, f.options)).toBe('hello');
    expect(platform.select).toHaveBeenCalledExactlyOnceWith({
      purpose: 'insights',
      mainModel: await manager.getModel('platform'),
      parentSelection: undefined,
    });
  });

  // 【補足】マネージャーのアクセスチェック（setModelAccessCheck）で BYOK モデルが拒否された場合、
  // 勝手にプラットフォームのモデルへ切り替えず「unavailable」で失敗することを確認する。
  // ユーザーが選んだのと違うモデル（＝別の課金先・データ送信先）を黙って使わないため。
  it('rejects a BYOK model denied by the manager without a platform fallback', async () => {
    const f = setup();
    const main = { ...model('local/main'), source: 'local' };
    const local = provider('local', [main]);
    const platform = provider('qoder', [model('platform')]);
    const manager = new ModelProviderManager({
      userProviders: [platform, local],
      modelTransportManager: new ModelTransportManager([]),
      settingsService: new SettingsService(),
    });
    manager.setModelAccessCheck(async (entry) => {
      if (entry.source === 'local') throw new Error('Access denied');
    });
    const config = {
      ...f.config,
      getModelProviderManager: () => manager,
      getModel: () => main.key,
      isConfiguredCustomProviderModelKey: () => true,
    } as unknown as Config;

    await expect(generateInsight(config, f.options)).rejects.toThrow('unavailable');
    expect(local.inference).not.toHaveBeenCalled();
    expect(platform.select).not.toHaveBeenCalled();
    expect(platform.inference).not.toHaveBeenCalled();
  });

  // 【補足】設定上はカスタムモデル（local/missing）なのにプロバイダーに存在しない場合も、
  // レジストリの判定結果に関わらずフォールバックせず失敗し、select/inference を呼ばないことを確認する。
  it.each([false, true])(
    'rejects an unavailable custom model without a platform fallback (registry available: %s)',
    async (available) => {
      const f = setup();
      const config = {
        ...f.config,
        getModel: () => 'local/missing',
        isConfiguredCustomProviderModelKey: () => true,
        getCustomProviderRegistry: () => ({
          isCustomProviderModel: () => available,
        }),
      } as unknown as Config;
      await expect(generateInsight(config, f.options)).rejects.toThrow(
        'unavailable',
      );
      expect(f.select).not.toHaveBeenCalled();
      expect(f.inference).not.toHaveBeenCalled();
    },
  );

  // 【補足】標準ケースで inference() に渡すリクエストの中身を詳細に確認する:
  //   - select() のメインモデルは古い 'stale-session' ではなく、同期後の 'session'
  //   - プロンプトは「system メッセージ + 呼び出し元の messages」
  //   - 中断シグナルが control.signal として渡る
  //   - qoder.identity に履歴セッション ID と毎回のリクエスト ID、business に type/name 'insights'
  // 応答の thinking ブロックは無視され、テキスト 'hello' だけが返る。
  it('uses the session manager, refreshes a stale anchor, and consumes the selected model completion', async () => {
    const f = setup();
    expect(await f.generate(f.options)).toBe('hello');
    expect(f.select).toHaveBeenCalledExactlyOnceWith({
      purpose: 'insights',
      mainModel: f.sessionModel,
      parentSelection: undefined,
    });
    expect(f.inference).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        resolution: f.resolution,
        prompt: {
          messages: [{ role: 'system', content: 'Analyze coding activity.' }, ...f.options.messages],
        },
        control: { signal: f.options.abortSignal },
        qoder: {
          identity: {
            sessionId: 'history-session',
            requestId: expect.any(String),
            requestSetId: undefined,
          },
          business: expect.objectContaining({
            id: expect.any(String),
            product: expect.any(String),
            version: expect.any(String),
            type: 'insights',
            name: 'insights',
          }),
          customContext: undefined,
        },
      }),
    );
    expect(f.inference.mock.calls[0][0].resolution.model).toBe(f.selectedModel);
  });

  // 【補足】不正な出力による再試行のテスト。応答を 1 回目「JSON でない」→ 2 回目「スキーマ違反」→
  // 3 回目「Markdown のコードブロックに包まれた正しい JSON」とし、次を確認する:
  //   1. 3 回目で成功し、コードブロックを外してパースしたオブジェクトが返る
  //   2. モデル選択は最初の 1 回だけ、推論は 3 回
  //   3. システムプロンプトにスキーマが整形済み JSON で埋め込まれる
  //   4. リクエスト ID は毎回異なるが、sessionId・requestSetId・business（同一オブジェクト）・
  //      customContext（コピーされた同値オブジェクト）は再試行間で保たれる
  //   5. 親の business の sub_task は環境変数が無いので取り除かれるが、親オブジェクト自体は変更されない
  // businessInfoContext.run(...) 等は AsyncLocalStorage（スレッドローカルの非同期版）に値を設定して実行する。
  // vi.useFakeTimers + runAllTimersAsync で再試行の待ち時間（バックオフ）を即座に進めている。
  it('preserves JSON schema and request context across invalid-output retries', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.inference
      .mockResolvedValueOnce(response('not json'))
      .mockResolvedValueOnce(response('{"topics":false}'))
      .mockResolvedValueOnce(response('```json\n{"topics":["testing"]}\n```'));
    const parent = {
      version: '1',
      id: 'parent-business',
      model_key: 'business-model',
      sub_task: 'parent-task',
    };
    const customContext = { host: 'sdk' };
    const promise = businessInfoContext.run(parent, () =>
      requestSetIdContext.run('request-set', () =>
        customContextContext.run(customContext, () =>
          f.generate({ ...f.options, schema }),
        ),
      ),
    );
    await vi.runAllTimersAsync();
    expect(await promise).toEqual({ topics: ['testing'] });
    expect(f.select).toHaveBeenCalledTimes(1);
    expect(f.inference).toHaveBeenCalledTimes(3);
    expect(f.inference.mock.calls[0][0].prompt.messages[0].content).toContain(
      JSON.stringify(schema, null, 2),
    );
    const requests = f.inference.mock.calls.map(([request]) => request);
    expect(new Set(requests.map((r) => r.qoder.identity.requestId)).size).toBe(3);
    for (const request of requests) {
      expect(request.qoder.identity).toEqual({
        sessionId: 'history-session',
        requestSetId: 'request-set',
        requestId: expect.any(String),
      });
      expect(request.qoder.business).toEqual({
        version: '1',
        id: 'parent-business',
        model_key: 'business-model',
      });
      expect(request.qoder.business).toBe(requests[0].qoder.business);
      expect(request.qoder.customContext).toEqual(customContext);
      expect(request.qoder.customContext).not.toBe(customContext);
    }
    expect(parent.sub_task).toBe('parent-task');
  });

  // 【補足】空白だけの応答は「中身が無い」として再試行し、2 回目の 'hello' を返すことを確認する。
  it('retries empty text content', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.inference.mockResolvedValueOnce(response('  '));
    const result = f.generate(f.options);
    await vi.runAllTimersAsync();
    expect(await result).toBe('hello');
    expect(f.inference).toHaveBeenCalledTimes(2);
  });

  // 【補足】通信エラー（fetch 失敗・429・503）はここでは再試行せず、そのまま投げ直すことを確認する。
  // 通信エラーの再試行は下位のクライアント（RetryValve）が担当しており、ここでも再試行すると
  // 試行回数が掛け算で増えてしまう（二重リトライ）ため。
  it.each([
    new Error('fetch failed'),
    Object.assign(new Error('429'), { status: 429 }),
    Object.assign(new Error('503'), { status: 503 }),
  ])('leaves transport errors to Client RetryValve: %s', async (error) => {
    const f = setup();
    f.inference.mockRejectedValueOnce(error);
    await expect(f.generate(f.options)).rejects.toBe(error);
    expect(f.inference).toHaveBeenCalledTimes(1);
  });

  // 【補足】ストリームの途中で切断された（completed が reject した）場合も、外側で再試行せず
  // 同じエラーを返すことを確認する。
  it('propagates completion stream failures without an outer transport retry', async () => {
    const f = setup();
    const error = new Error('stream disconnected');
    f.inference.mockImplementationOnce(async () => ({
      ...response(),
      completed: Promise.reject(error),
    }));
    await expect(f.generate(f.options)).rejects.toBe(error);
    expect(f.inference).toHaveBeenCalledTimes(1);
  });

  // 【補足】モデル選択が失敗したら推論せず、別モデルへのフォールバックもせずにエラーを返すことを確認する。
  it('does not infer or fall back when selection fails', async () => {
    const f = setup();
    f.select.mockRejectedValueOnce(new Error('model unavailable'));
    await expect(f.generate(f.options)).rejects.toThrow('model unavailable');
    expect(f.inference).not.toHaveBeenCalled();
  });

  // 【補足】キャンセル（AbortSignal）のタイミング 3 通りを検証する:
  //   - before:  開始前に中断済み → select も呼ばない
  //   - after:   select の完了直前に中断 → select は 1 回、inference は呼ばない
  //   - pending: select が永遠に終わらない間に中断 → 待ち続けず即座に AbortError で終わる
  // いずれも AbortError で reject し、無駄な推論（＝課金）を発生させないことが目的。
  it.each(['before', 'after', 'pending'] as const)(
    'handles cancellation %s selection',
    async (stage) => {
      const f = setup();
      const controller = new AbortController();
      if (stage === 'before') controller.abort();
      if (stage === 'after')
        f.select.mockImplementationOnce(async () => {
          controller.abort();
          return f.resolution;
        });
      if (stage === 'pending')
        f.select.mockImplementationOnce(() => new Promise(() => {}));
      const result = f.generate({
        ...f.options,
        abortSignal: controller.signal,
      });
      if (stage === 'pending') {
        await vi.waitFor(() => expect(f.select).toHaveBeenCalledOnce());
        controller.abort();
      }
      await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      expect(f.select).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
      expect(f.inference).not.toHaveBeenCalled();
    },
  );

  // 【補足】終了理由（stopReason）が無い応答は途中で切れたものとみなし、
  // 部分的なテキストを結果として使わずにエラーにすることを確認する（再試行もしない）。
  it('rejects an incomplete response with no stop reason', async () => {
    const f = setup();
    f.inference.mockResolvedValueOnce(response('partial', null));
    await expect(f.generate(f.options)).rejects.toThrow(
      'Incomplete insights response',
    );
    expect(f.inference).toHaveBeenCalledTimes(1);
  });

  // 【補足】出力トークン上限（max_tokens）で毎回 JSON が途中で切れる場合、最大試行回数
  // （DEFAULT_MAX_ATTEMPTS = 5）まで再試行した後、単なる「JSON 不正」ではなく
  // MaxOutputTokensError として報告することを確認する。原因が「出力が長すぎる」ことを呼び出し側に伝えるため。
  it('preserves output-limit errors after invalid JSON exhausts the content budget', async () => {
    vi.useFakeTimers();
    const f = setup();
    f.inference.mockImplementation(async () =>
      response('{"topics":', 'max_tokens'),
    );
    const result = f
      .generate({ ...f.options, schema })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await result).toBeInstanceOf(MaxOutputTokensError);
    expect(f.inference).toHaveBeenCalledTimes(5);
  });

  // 【補足】テスト名の意味: 「環境変数に既に設定された sub_task の業務識別子と名前を保持する」。
  // 環境変数 ENV_BUSINESS_SUB_TASK が設定されていれば、新規の business の name と sub_task に
  // その値を使い（type: 'insights' ではなく）、model_key にはセッションのモデルが入ることを確認する。
  it('保留已有环境 sub_task 的业务标识与名称', async () => {
    vi.stubEnv(ENV_BUSINESS_SUB_TASK, 'existing-subtask');
    const f = setup();
    await f.generate(f.options);
    expect(f.inference.mock.calls[0][0].qoder).toMatchObject({
      business: {
        id: expect.any(String),
        model_key: 'session',
        name: 'existing-subtask',
        sub_task: 'existing-subtask',
        stage: 'init',
      },
    });
  });

  // 【補足】テスト名の意味: 「ホストのバージョンは新規の業務に使い、親業務の過去のバージョンは上書きしない」。
  // 親 business が無いときはホストが設定したバージョン（getConfiguredBusinessVersion）を使い、
  // 親 business があるときはその id と version をそのまま引き継ぐことを確認する。
  it('宿主版本用于新业务，父业务的历史版本不被覆盖', async () => {
    const brand = await import('../config/brand.js');
    vi.spyOn(brand, 'getConfiguredBusinessVersion').mockReturnValue('9.8.7');
    const f = setup();
    await f.generate(f.options);
    expect(f.inference.mock.calls[0][0].qoder.business).toMatchObject({
      version: '9.8.7',
    });
    await businessInfoContext.run({ id: 'history', version: 'old-host' }, () =>
      f.generate(f.options),
    );
    expect(f.inference.mock.calls[1][0].qoder.business).toMatchObject({
      id: 'history',
      version: 'old-host',
    });
  });

  // 【補足】セッション ID が空（空白のみ）なら、モデル選択の前にエラーにすることを確認する。
  // ID なしのリクエストは追跡・課金の対応付けができなくなるため、早期に不変条件違反として止める。
  it('rejects an empty session ID before model selection', async () => {
    const f = setup();
    await expect(f.generate({ ...f.options, sessionId: '  ' })).rejects.toThrow(
      'non-empty sessionId',
    );
    expect(f.select).not.toHaveBeenCalled();
  });
});
