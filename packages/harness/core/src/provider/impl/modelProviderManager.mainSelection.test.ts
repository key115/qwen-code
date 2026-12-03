/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SettingsService } from '@qwen-code/resource';
import type { ModelProvider } from '../modelProvider.js';
import type { Model } from '../model/model.js';
import { mergeModelConfig } from '../model/modelConfig.js';
import { ModelNotFoundError } from '../../utils/httpErrors.js';
import type { ModelSelectContext } from '../model/modelSelectContext.js';
import { ModelProviderManager } from './modelProviderManager.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import { resolveModelSelectionOverride } from '../session-model.js';

// 【補足】このファイルの役割:
// ModelProviderManager.select()（modelProviderManager.ts）の「メインモデル選択」まわりを検証するテスト。
// ModelProviderManager は複数のプロバイダー（Qoder 本体、ユーザー定義のカスタムゲートウェイ等）を束ね、
// 「この用途ではどのプロバイダーのどのモデルを使うか」を振り分ける中央窓口。
// 重要な概念:
//   - セッションのアンカー（session anchor）: setMainModel() で設定するセッションの基準メインモデル。
//     一時的な上書きやポリシーで別モデルを使っても、アンカー自体は変えてはいけない
//   - モデルの所有者（owner）: モデルの source（例: 'qoder' / 'gateway'）が示すプロバイダー。
//     選択はそのモデルを持つプロバイダーの select() に委譲する
// 一部のテスト名は中国語なので、各テストの上に日本語の意味を書いている。

// 【補足】model(): テスト用モデル定義（既定の source は 'qoder'）。
// provider(): ModelProvider インターフェースを満たす簡易な偽プロバイダー。select は vi.fn でラップして
// 呼び出し引数を検証できるようにし、上書き > 親 > メインモデルの順で選ぶ単純なロジックを持つ。
// `import('../model/model.js').ModelConfig` は import 文を書かずに型だけを参照する TypeScript の書き方。
function model(key: string, source = 'qoder'): Model {
  return {
    key,
    source,
    displayName: key,
    capabilities: {
      tools: true,
      vision: false,
      reasoning: {
        supported: true,
        supportedEfforts: ['none', 'low', 'medium', 'high'],
      },
      contextWindows: [{ tokens: 128000 }, { tokens: 256000 }],
    },
    limits: { maxContextTokens: 256000 },
  };
}

function provider(models: Model[]): ModelProvider {
  const configs = new Map<string, import('../model/model.js').ModelConfig>();
  return {
    providerId: models[0].source,
    start: async () => {},
    stop: async () => {},
    listModels: async () => models,
    getModel: async (key) => models.find((entry) => entry.key === key),
    select: vi.fn(async (ctx: ModelSelectContext) => {
      const override = ctx.overrideSelection;
      const selected =
        override && 'model' in override
          ? models.find((entry) => entry.key === override.model.key)
          : (ctx.parentSelection?.model ?? ctx.mainModel);
      if (!selected) {
        throw new ModelNotFoundError('模型不可用', 404);
      }
      if (ctx.parentSelection?.model.key === selected.key)
        return ctx.parentSelection;
      return {
        model: selected,
        config: mergeModelConfig(
          selected.defaultModelConfig,
          configs.get(selected.key),
        ),
      };
    }),
    getModelConfig: (model) => configs.get(model.key),
    setModelConfig: (model, patch) => {
      configs.set(model.key, { ...configs.get(model.key), ...patch });
      return true;
    },
    inference: vi.fn(),
  };
}

describe('ModelProviderManager main selection', () => {
  // 【補足】setup(): 'qoder' プロバイダー（auto, lite）と 'gateway' プロバイダー（gateway/fast）を登録し、
  // メインモデル（アンカー）を auto にした manager を作る。
  function setup() {
    const anchor = model('auto');
    const override = model('gateway/fast', 'gateway');
    const primary = provider([anchor, model('lite')]);
    const gateway = provider([override]);
    const manager = new ModelProviderManager({
      userProviders: [primary, gateway],
      modelTransportManager: new ModelTransportManager([]),
      settingsService: new SettingsService(),
    });
    manager.setMainModel(anchor);
    return { manager, anchor, override, primary, gateway };
  }

  // 【補足】セッションの選択ポリシー（setSelectionPolicy）がモデルを差し替えても、アンカーは auto のまま。
  it('routes a session policy model override without changing the session anchor', async () => {
    const { manager, anchor, override } = setup();
    const policy = vi.fn(async () => ({ key: override.key }));
    manager.setSelectionPolicy(policy);
    expect(await manager.select({
        purpose: 'main',
        request: { sessionId: 'session', turnIndex: 0 },
      })).toMatchObject({ model: override });
    expect(policy).toHaveBeenCalledOnce();
    expect(manager.getMainModelKey()).toBe(anchor.key);
  });

  // 【補足】main の選択では用途と保存済みのモデル設定だけを使う。プロバイダーの select には
  // mainModel を渡し、余計な modelConfig プロパティは渡さない（設定の読み込みはプロバイダー側の責務）。
  it('selects main using only its purpose and stored model preferences', async () => {
    const { manager, primary, anchor } = setup();
    manager.setModelConfig(anchor, {
      reasoning: { effort: 'low' },
      context: { contextWindow: 128000 },
    });
    expect(
      await manager.select({
        purpose: 'main',
      }),
    ).toMatchObject({
      config: {
        reasoning: { effort: 'low' },
        context: { contextWindow: 128000 },
      },
    });
    expect(primary.select).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: 'main', mainModel: anchor }),
    );
    expect(vi.mocked(primary.select).mock.calls[0]![0]).not.toHaveProperty(
      'modelConfig',
    );
    expect(manager.getModelConfig(model('auto'))?.reasoning?.effort).toBe(
      'low',
    );
  });

  // 【補足】テスト名の意味: リクエスト単位の workdirs（作業ディレクトリ一覧）や providerContext を
  // 同じオブジェクトのままプロバイダーへ渡し、選択結果やセッションアンカーには書き込まない。
  // Object.freeze で入力を凍結し、manager が入力オブジェクトを書き換えないことも保証している。
  it('原样透传请求级 workdirs，不写入选模结果或会话锚点', async () => {
    const { manager, anchor, primary } = setup();
    const workdirs = Object.freeze(['/repo-a', '/repo-b']);
    const providerContext = Object.freeze({ tenant: 'test' });
    const input = Object.freeze({
      purpose: 'main' as const,
      workdirs,
      providerContext,
    });
    const result = await manager.select(input);
    const received = vi.mocked(primary.select).mock.calls[0]![0] as typeof input;
    expect(received.workdirs).toBe(workdirs);
    expect(received.providerContext).toBe(providerContext);
    expect(input).toEqual({ purpose: 'main', workdirs, providerContext });
    expect(result).not.toHaveProperty('workdirs');
    expect(result).not.toHaveProperty('providerContext');
    expect(await manager.getMainModel()).toBe(anchor);
  });

  it.each([false, true])(
    // 【補足】テスト名の意味: 親の選択を正規化する際（親が別プロバイダー＝foreign の場合も含む）、
    // 拡張フィールドやリクエストの上書きを保持し、入力は変更しない。上書きで auto が指定されているので
    // qoder 側が選ぶ。親が別プロバイダーのモデルなら、qoder には親を渡さない（undefined にする）。
    '规范化父选择（跨 owner=%s）时保留扩展和请求覆盖，不修改输入',
    async (foreign) => {
      const { manager, anchor, override, primary, gateway } = setup();
      const workdirs = Object.freeze(['/repo']);
      const parentSelection = {
        model: foreign ? override : anchor,
        config: {},
      };
      const overrideSelection = { model: anchor, config: {} };
      const input = Object.freeze({
        purpose: 'main' as const,
        parentSelection,
        overrideSelection,
        workdirs,
      });
      const result = await manager.select(input);
      const received = vi.mocked(primary.select).mock
        .calls[0]![0] as typeof input;
      expect(received.parentSelection).toBe(
        foreign ? undefined : parentSelection,
      );
      expect(received.overrideSelection).toBe(overrideSelection);
      expect(received.workdirs).toBe(workdirs);
      expect(input.parentSelection).toBe(parentSelection);
      expect(result.model).toBe(anchor);
      expect(gateway.select).not.toHaveBeenCalled();
      expect(await manager.getMainModel()).toBe(anchor);
    },
  );

  // 【補足】テスト名の意味: 今回の呼び出しの上書き（effort: 'high'）が優先されるが、プロバイダーの
  // ユーザー設定（'low'）には書き戻さない。次の通常の選択では 'low' に戻る。
  it('本次业务覆盖优先，但不写回 provider 偏好', async () => {
    const { manager, anchor } = setup();
    manager.setModelConfig(anchor, { reasoning: { effort: 'low' } });
    expect(
      (
        await manager.select({
          purpose: 'main',
          overrideSelection: {
            model: anchor,
            config: { reasoning: { effort: 'high' } },
          },
        })
      ).config.reasoning?.effort,
    ).toBe('high');
    expect(manager.getModelConfig(model('auto'))?.reasoning?.effort).toBe(
      'low',
    );
    expect(
      (await manager.select({ purpose: 'main' })).config.reasoning?.effort,
    ).toBe('low');
  });

  // 【補足】テスト名の意味: context のメインモデルは現在のセッションアンカーを使い、呼び出し側が渡した
  // 古い mainModel（override）は無視する（入力オブジェクトは書き換えない）。アンカーを lite に変えると
  // それ以降は lite が使われ、明示的な上書きで auto を選んでもアンカーは lite のまま。
  it('context 主模型取当前会话锚点，覆盖调用方旧值且不修改输入', async () => {
    const { manager, anchor, override, primary, gateway } = setup();
    const input = Object.freeze({
      purpose: 'main' as const,
      mainModel: override,
    });
    expect((await manager.select(input)).model).toBe(anchor);
    expect(vi.mocked(primary.select).mock.calls[0]![0]).toHaveProperty(
      'mainModel',
      anchor,
    );
    expect(input.mainModel).toBe(override);
    expect(await manager.getMainModel()).toBe(anchor);
    expect(gateway.select).not.toHaveBeenCalled();
    const next = (await manager.getModel('lite'))!;
    manager.setMainModel(next);
    expect(await manager.getMainModel()).toBe(next);
    expect((await manager.select(input)).model).toBe(next);
    expect(vi.mocked(primary.select).mock.lastCall?.[0].mainModel).toBe(next);
    expect(
      (
        await manager.select({
          purpose: 'main',
          overrideSelection: { model: anchor, config: {} },
        })
      ).model,
    ).toBe(anchor);
    expect(await manager.getMainModel()).toBe(next);
  });

  // 【補足】テスト名の意味: 1 回の select でメインモデルの取得は 1 回だけ行い、プロバイダーは context から直接読む。
  it('一次 select 只查询一次主模型，Provider 直接读取 context', async () => {
    const { manager, anchor, primary } = setup();
    const getMainModel = vi.spyOn(manager, 'getMainModel');
    expect((await manager.select({ purpose: 'main' })).model).toBe(anchor);
    expect(getMainModel).toHaveBeenCalledOnce();
    expect(vi.mocked(primary.select).mock.lastCall?.[0].mainModel).toBe(anchor);
  });

  // 【補足】テスト名の意味: メインモデルの取得に失敗したらプロバイダーに委譲せず、黙って別モデルへ
  // フォールバックもしない（エラーをそのまま投げる）。
  it('主模型获取失败时不委派 Provider，不静默回退', async () => {
    const { manager, primary, gateway } = setup();
    const error = new Error('会话主模型未就绪');
    vi.spyOn(manager, 'getMainModel').mockRejectedValue(error);
    await expect(manager.select({ purpose: 'main' })).rejects.toBe(error);
    expect(primary.select).not.toHaveBeenCalled();
    expect(gateway.select).not.toHaveBeenCalled();
  });

  // 【補足】保存済み設定が無ければモデルの既定値（思考 medium、コンテキストは最大の 256000）を使い、
  // その既定値をユーザー設定として保存したりはしない。
  it('uses model defaults when there are no stored preferences', async () => {
    const { manager } = setup();
    expect((await manager.select({ purpose: 'main' })).config).toEqual({
      reasoning: { effort: 'medium' },
      context: { contextWindow: 256000 },
    });
    expect(manager.getModelConfig(model('auto'))).toBeUndefined();
  });

  it.each(['main', 'task', 'compact', 'title', 'hook_prompt', 'web_fetch'] as const)(
    // 【補足】key で明示されたモデル（gateway/fast）は所有者の gateway プロバイダーに委譲し、推論も gateway で行う。
    // 親（qoder の auto）は別プロバイダーのものなので gateway には渡さない。アンカーは変えない。
    '%s routes an explicit model to its owner without switching the session anchor',
    async (purpose) => {
      const { manager, anchor, override, primary, gateway } = setup();
      const selected = await manager.select({
          purpose,
          parentSelection: { model: anchor, config: {} },
          overrideSelection: { key: override.key },
        });
      expect(selected.model).toBe(override);
      expect(primary.select).not.toHaveBeenCalled();
      expect(gateway.select).toHaveBeenCalledWith(expect.objectContaining({
        mainModel: anchor,
        parentSelection: undefined,
      }));
      const request = { resolution: selected, prompt: { messages: [] } };
      await manager.inference(request);
      expect(gateway.inference).toHaveBeenCalledWith(request);
      expect(primary.inference).not.toHaveBeenCalled();
      expect(await manager.getMainModel()).toBe(anchor);
    },
  );

  it.each(['main', 'task', 'compact', 'title', 'hook_prompt', 'web_fetch'] as const)(
    // 【補足】親の選択が gateway のモデルなら gateway に委譲するが、それを明示的な上書き扱いにはしない
    // （overrideSelection は undefined のまま）。
    '%s routes a parent to its Provider without making it an explicit override',
    async (purpose) => {
      const { manager, anchor, override, primary, gateway } = setup();
      const parentSelection = {
        model: override,
        config: { sampling: { temperature: 0.2 } },
      };
      expect(await manager.select({ purpose, parentSelection })).toMatchObject(parentSelection);
      expect(gateway.select).toHaveBeenCalledWith(expect.objectContaining({ parentSelection, overrideSelection: undefined }));
      expect(primary.select).not.toHaveBeenCalled();
      expect(await manager.getMainModel()).toBe(anchor);
    },
  );

  // 【補足】サブエージェント（agentId: 'child'）の設定だけの上書きは、親モデル（gateway/fast）とは分けて扱い、
  // プロバイダーへ渡す overrideSelection に model/key を勝手に足さない。
  it('keeps an inherited Agent configuration override separate from its parent model', async () => {
    const { manager, anchor, override, gateway } = setup();
    expect((await manager.select({
      purpose: 'task',
      request: { sessionId: 'session', turnIndex: 0, agentId: 'child' },
      parentSelection: { model: override, config: {} },
      overrideSelection: { config: { sampling: { temperature: 0.6 } } },
    })).model).toBe(override);
    const received = vi.mocked(gateway.select).mock.lastCall![0];
    expect(received.overrideSelection).not.toHaveProperty('model');
    expect(received.overrideSelection).not.toHaveProperty('key');
    expect(received.overrideSelection?.config?.sampling?.temperature).toBe(0.6);
    expect(await manager.getMainModel()).toBe(anchor);
  });

  // 【補足】プロバイダーが自分の持ち物ではないモデルを返したら、整合性違反としてエラーにする。
  it('rejects a Provider returning a model outside its own catalog ownership', async () => {
    const { manager, anchor, override, gateway } = setup();
    vi.mocked(gateway.select).mockResolvedValue({ model: anchor, config: {} });
    await expect(manager.select({
      purpose: 'task', overrideSelection: { model: override, config: {} },
    })).rejects.toThrow("outside the selected provider 'gateway'");
    expect(await manager.getMainModel()).toBe(anchor);
  });

  // 【補足】メインがカスタムプロバイダーでも、task で Qoder のモデルを指定すれば Qoder に委譲する。
  it('routes from a custom main Provider back to a Qoder task without changing the anchor', async () => {
    const { manager, anchor, override, primary, gateway } = setup();
    manager.setMainModel(override);
    expect((await manager.select({
      purpose: 'task', overrideSelection: { key: anchor.key },
    })).model).toBe(anchor);
    expect(primary.select).toHaveBeenCalledOnce();
    expect(gateway.select).not.toHaveBeenCalled();
    expect(await manager.getMainModel()).toBe(override);
  });

  // 【補足】別プロバイダーのモデルへの上書きでも、プロバイダーのエラー（403）やアクセスチェック
  // （setModelAccessCheck で登録した関数。例: 契約で使えないモデルの拒否）はそのまま適用される。
  it('retains Provider failures and access checks for cross-Provider overrides', async () => {
    const { manager, anchor, override, gateway } = setup();
    const input = { purpose: 'task' as const, overrideSelection: { model: override, config: {} } };
    vi.mocked(gateway.select).mockRejectedValueOnce(new ModelNotFoundError('Provider denied model access', 403));
    await expect(manager.select(input)).rejects.toMatchObject({ code: 403 });
    const denied = new Error('target model access denied');
    manager.setModelAccessCheck(async (model) => {
      if (model.source === override.source) throw denied;
    });
    await expect(manager.select(input)).rejects.toBe(denied);
    expect(await manager.getMainModel()).toBe(anchor);
    expect(gateway.inference).not.toHaveBeenCalled();
  });

  // 【補足】メインモデルを明示的に gateway のモデルへ切り替えた後なら、main 用途で gateway が使われる。
  it('allows the other provider only after explicitly switching the main model', async () => {
    const { manager, override, primary, gateway } = setup();
    manager.setMainModel(override, false);
    expect((await manager.select({ purpose: 'main' })).model).toBe(override);
    expect(gateway.select).toHaveBeenCalledOnce();
    expect(primary.select).not.toHaveBeenCalled();
  });

  // 【補足】親と同じモデルを選び直す場合は親の設定（effort、温度）を保ち、上書き分（preserve）をマージする。
  // ただし maxOutputTokens はモデルの上限（1024）で頭打ちにする。結果には model と config 以外の
  // 余計なプロパティを含めない。
  it('keeps parent configuration on a same-model policy reselect and caps output', async () => {
    const { manager, anchor } = setup();
    const parentResolution = {
      model: { ...anchor, limits: { ...anchor.limits, maxOutputTokens: 1024 } },
      config: {
        reasoning: { effort: 'high' as const },
        sampling: { temperature: 0.2 },
      },
    };
    const resolution = await manager.select({
      purpose: 'compact',
      parentSelection: parentResolution,
      overrideSelection: {
        model: parentResolution.model,
        config: {
          context: { maxOutputTokens: 4096 },
          reasoning: { preserve: false },
        },
      },
    });
    expect(resolution.config).toMatchObject({
      reasoning: { effort: 'high', preserve: false },
      sampling: { temperature: 0.2 },
      context: { maxOutputTokens: 1024 },
    });
    expect(Object.keys(resolution).sort()).toEqual(['config', 'model']);
  });

  // 【補足】存在しないモデルを明示指定したら 404 で失敗させ、黙ってセッション既定のモデルに置き換えない。
  it('fails an unknown explicit main model without selecting the session default', async () => {
    const { manager, primary } = setup();
    await expect(
      manager.select({
        purpose: 'main',
        overrideSelection: { model: model('missing'), config: {} },
      }),
    ).rejects.toMatchObject({ code: 404 });
    expect(primary.select).toHaveBeenCalledOnce();
  });

  // 【補足】テスト名の意味: resolveModelSelectionOverride()（モデルキーを上書き指定オブジェクトに変換する
  // 関数、../session-model.ts）はモデルの同一性を保ち、選択やメインモデルの切り替えは行わず、
  // キーが存在しなければ 404 エラーにする。
  it('模型 key 兑换保留模型身份，不选择或切换主模型，缺失时报错', async () => {
    const { manager, anchor, primary } = setup();
    const config = { context: { maxOutputTokens: 4096 } };
    const override = await resolveModelSelectionOverride(
      manager,
      'lite',
      config,
    );
    expect(override.model.key).toBe('lite');
    expect(override.config).toBe(config);
    expect(primary.select).not.toHaveBeenCalled();
    expect(await manager.getMainModel()).toBe(anchor);
    await expect(
      resolveModelSelectionOverride(manager, 'missing'),
    ).rejects.toMatchObject({ code: 404 });
  });

  // 【補足】プロバイダーが選んだメインモデルは enabled=false でも受け入れる（一覧での表示有無と選択可否は別）。
  it('accepts the selected main model regardless of its enabled flag', async () => {
    const { manager, anchor, primary } = setup();
    const selected = { ...anchor, enabled: false };
    vi.mocked(primary.select).mockResolvedValue({
      model: selected,
      config: {},
    });
    expect((await manager.select({ purpose: 'main' })).model).toBe(selected);
    expect(primary.select).toHaveBeenCalledOnce();
  });
});
