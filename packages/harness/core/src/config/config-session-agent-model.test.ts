/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config.applySessionAgent()（./config.ts）のテスト。
// 「セッションエージェント」とは、起動時に指定された特定のエージェント定義（ここでは 'review'）でメインセッションを動かす機能で、
// 適用時には 1) 定義のモデル名（表示名でも可）をモデルカタログで実際のモデル ID に解決して setModel() で切り替え、
// 2) 定義で許可されていないツール（ここでは 'Write'）を登録解除し、3) 定義をセッションに反映する。
// 検証の主眼は「途中で失敗したら何も適用せず再試行できる」「同時呼び出しは 1 回の適用を共有して待つ」という原子性と冪等性。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from './config.js';
import type { LocalAgentDefinition } from '../agents/types.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { testProviderModel } from '../test-utils/model-resolution.js';

// 【補足】テストで作った Config を記録し、afterEach でまとめて dispose()（後片付け）する。splice(0) は配列を空にしつつ中身を取り出す書き方。
const configs: Config[] = [];

afterEach(async () => {
  await Promise.all(configs.splice(0).map((config) => config.dispose()));
  vi.restoreAllMocks();
});

// 【補足】テスト用の Config と依存のスタブ（差し替え）を作るヘルパー。
// - definition: モデルに表示名（例: 'GLM-5.3'）を指定し、ツールは 'Read' だけ許可するエージェント定義
// - tools: ツールレジストリの代役。全ツールは ['Read', 'Write'] なので、適用すると 'Write' が登録解除されるはず
// - Object.assign で Config の内部フィールド（agentRegistry / _toolRegistry）を直接差し替えている（テスト専用の手法）
// - listModels: モデルカタログ（表示名 → ID の解決元）、setModel: モデル切り替え（成功で true）をスパイでモック化
// 戻り値の h（harness の略）から各モックにアクセスする。
function setup(displayName = 'GLM-5.3', key = 'gm51model') {
  const config = makeFakeConfig({ sessionAgent: 'review' });
  configs.push(config);
  const definition: LocalAgentDefinition = {
    kind: 'local',
    name: 'review',
    description: 'Review changes',
    modelConfig: { model: displayName },
    promptConfig: { systemPrompt: 'Review changes' },
    toolConfig: { tools: ['Read'] },
  };
  const tools = {
    getTool: vi.fn(),
    getKnownTool: vi.fn(),
    getAllToolNames: () => ['Read', 'Write'],
    unregisterTool: vi.fn(),
  };
  const getDefinition = vi.fn(
    (): LocalAgentDefinition | undefined => definition,
  );
  Object.assign(config, {
    agentRegistry: { getDefinition, dispose: vi.fn() },
    _toolRegistry: tools,
  });
  const model = { ...testProviderModel(key), displayName };
  const manager = config.getModelProviderManager();
  const listModels = vi.spyOn(manager, 'listModels').mockResolvedValue([model]);
  const getModel = vi.spyOn(manager, 'getModel').mockResolvedValue(undefined);
  const setModel = vi.spyOn(config, 'setModel').mockResolvedValue(true);
  return {
    config,
    definition,
    tools,
    model,
    listModels,
    getModel,
    setModel,
    getDefinition,
  };
}

describe('session agent model names', () => {
  // 【補足】カタログに大文字小文字違いのモデル ID（'Target' と 'TARGET'）があって表示名から一意に決まらない場合は 'ambiguous' エラーで失敗し、
  // 定義・ツール・モデルのどれも変更しない。その後カタログが変われば再試行で正しく適用される（setModel の第 2 引数 true の意味は config.ts 参照）。
  it('leaves an ambiguous model unapplied and retries after the catalog changes', async () => {
    const h = setup('target', 'Target');
    h.listModels.mockResolvedValue([h.model, { ...h.model, key: 'TARGET' }]);

    await expect(h.config.applySessionAgent()).rejects.toThrow('ambiguous');
    expect(h.config.getSessionAgentDefinition()).toBeUndefined();
    expect(h.tools.unregisterTool).not.toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.getModel).not.toHaveBeenCalled();

    h.listModels.mockResolvedValue([h.model]);
    await h.config.applySessionAgent();
    expect(h.config.getSessionAgentDefinition()).toBe(h.definition);
    expect(h.setModel).toHaveBeenCalledExactlyOnceWith('Target', true);
    expect(h.tools.unregisterTool).toHaveBeenCalledExactlyOnceWith('Write');
  });

  // 【補足】表示名（'GLM-5.3' など）をカタログ上の ID（'gm51model' など）に変換して setModel() に渡すこと、
  // 元の定義オブジェクトの表示名は書き換えないこと、2 回目の呼び出しは適用済みなので何もしない（冪等）ことを確認する。
  it.each([
    ['GLM-5.3', 'gm51model'],
    ['Kimi-K3.1-Pro', 'kmodel_latest'],
  ])(
    'applies display name %s using its catalog ID',
    async (displayName, key) => {
      const h = setup(displayName, key);
      await h.config.applySessionAgent();

      expect(h.setModel).toHaveBeenCalledExactlyOnceWith(key, true);
      expect(h.definition.modelConfig.model).toBe(displayName);
      expect(h.config.getSessionAgentDefinition()).toBe(h.definition);
      await h.config.applySessionAgent();
      expect(h.setModel).toHaveBeenCalledOnce();
      expect(h.tools.unregisterTool).toHaveBeenCalledExactlyOnceWith('Write');
    },
  );

  // 【補足】モデル切り替えが完了する前は:
  // - 定義はまだ外部から見えない（getSessionAgentDefinition() が undefined）、ツールも変更しない
  // - 同時に呼ばれた 2 つ目の呼び出しも完了せず待たされる
  // resolveSwitch(true) で切り替えを完了させると、両方の呼び出しが完了し、カタログ参照・ツール解除は 1 回だけで済むことを確認する。
  // `let resolveSwitch!:` の `!` は「後で必ず代入される」ことを示す確定代入アサーション。
  it('keeps pending application private and makes concurrent callers wait', async () => {
    const h = setup();
    let resolveSwitch!: (value: boolean) => void;
    h.setModel.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveSwitch = resolve;
      }),
    );
    const firstCompleted = vi.fn();
    const secondCompleted = vi.fn();
    const first = h.config.applySessionAgent().then(firstCompleted);
    const second = h.config.applySessionAgent().then(secondCompleted);

    await vi.waitFor(() => expect(h.setModel).toHaveBeenCalledOnce());
    expect(h.config.getSessionAgentDefinition()).toBeUndefined();
    expect(h.tools.unregisterTool).not.toHaveBeenCalled();
    expect(firstCompleted).not.toHaveBeenCalled();
    expect(secondCompleted).not.toHaveBeenCalled();
    resolveSwitch(true);
    await Promise.all([first, second]);
    expect(firstCompleted).toHaveBeenCalledOnce();
    expect(secondCompleted).toHaveBeenCalledOnce();
    expect(h.listModels).toHaveBeenCalledOnce();
    expect(h.tools.unregisterTool).toHaveBeenCalledExactlyOnceWith('Write');
    expect(h.config.getSessionAgentDefinition()).toBe(h.definition);
  });

  // 【補足】モデル切り替えが例外で失敗する場合（rejection）と、false が返る（その間に別の選択が入って古くなった: stale selection）場合のどちらでも、
  // 同時に待っていた 2 つの呼び出しがともに失敗し、プロンプト・ツールは適用されないこと。その後の再試行では正常に適用されることを確認する。
  // Promise.allSettled は成功・失敗にかかわらず全 Promise の結果を集める（Promise.all と違い 1 つの失敗で即 reject しない）。
  it.each(['rejection', 'stale selection'])(
    'leaves model %s retryable without applying prompt or tools',
    async (failure) => {
      const h = setup();
      if (failure === 'rejection')
        h.setModel.mockRejectedValueOnce(new Error('model switch failed'));
      else h.setModel.mockResolvedValueOnce(false);
      const results = await Promise.allSettled([
        h.config.applySessionAgent(),
        h.config.applySessionAgent(),
      ]);
      expect(results.map((result) => result.status)).toEqual([
        'rejected',
        'rejected',
      ]);
      expect(h.setModel).toHaveBeenCalledOnce();
      expect(h.config.getSessionAgentDefinition()).toBeUndefined();
      expect(h.tools.unregisterTool).not.toHaveBeenCalled();

      await h.config.applySessionAgent();
      expect(h.setModel).toHaveBeenCalledTimes(2);
      expect(h.tools.unregisterTool).toHaveBeenCalledExactlyOnceWith('Write');
      expect(h.config.getSessionAgentDefinition()).toBe(h.definition);
    },
  );

  // 【補足】モデルカタログの読み込みに失敗したら同じエラーで失敗し何も適用しないが、次の呼び出しで再試行できることを確認する。
  it('can retry an application after the model directory fails to load', async () => {
    const h = setup();
    const error = new Error('catalog unavailable');
    h.listModels.mockRejectedValueOnce(error);
    await expect(h.config.applySessionAgent()).rejects.toBe(error);
    expect(h.config.getSessionAgentDefinition()).toBeUndefined();
    expect(h.tools.unregisterTool).not.toHaveBeenCalled();
    expect(h.setModel).not.toHaveBeenCalled();

    await h.config.applySessionAgent();
    expect(h.config.getSessionAgentDefinition()).toBe(h.definition);
  });

  // 【補足】初回の起動時点ではエージェント定義がまだ登録されていなくても（エラーにはせず何もしない）、後で登録された後の呼び出しで適用できることを確認する。
  it('can apply an agent that is registered after the first startup attempt', async () => {
    const h = setup();
    h.getDefinition.mockReturnValueOnce(undefined);
    await h.config.applySessionAgent();
    expect(h.config.getSessionAgentDefinition()).toBeUndefined();
    expect(h.setModel).not.toHaveBeenCalled();

    await h.config.applySessionAgent();
    expect(h.setModel).toHaveBeenCalledOnce();
    expect(h.config.getSessionAgentDefinition()).toBe(h.definition);
  });
});
