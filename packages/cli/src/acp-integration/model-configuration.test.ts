/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: model-configuration.ts の単体テスト。model-configuration.ts は、
// モデルごとの「推論（reasoning / thinking）」設定 — 思考の ON/OFF、推論努力度（effort:
// low / medium / high / xhigh / max）の選択肢と既定値 — を解決し、ACP のセッション設定オプション
// （SessionConfigOption、id: 'reasoning_effort'）としてクライアント（Web Shell・IDE 等）に提示し、
// ユーザーの選択を ContentGeneratorConfig（LLM 送信設定）へ反映する。
// 主な利用箇所: acpAgent.ts / session/Session.ts（ACP のモデル・推論設定）、
// serve/routes/session.ts・serve/routes/workspace-models.ts（デーモンの HTTP API）、
// ui/commands/effort-command.ts（/effort コマンド）、ui/hooks/useStatusLine.ts（ステータス行表示）。
// テストはプロバイダー/モデル系統ごとにまとまっている:
//  - DeepSeek（最終的に送るモデル名の決定、extra_body / samplingParams による上書き）
//  - プロバイダープリセット（Moonshot / DeepSeek / Alibaba / token-plan / coding-plan）のインストール結果
//  - GPT 系（モデル世代ごとの対応 effort、丸め込み（clamp）、思考必須モデル）
//  - Qwen 系（組み込みの段階制御、別名ルート）、OpenRouter、Kimi など
// 用語: 「選択肢の投影（project）」= 解決済みの能力から UI に出す選択肢・現在値を組み立てること。
// 「不透明なルート（opaque route）」= `qwen-route:...` のように実モデル名が隠れた ACP ルート ID。
import type {
  Config,
  ContentGeneratorConfig,
  ContentGeneratorConfigSources,
} from '@qwen-code/qwen-code-core';
import {
  buildInstallPlan,
  findProviderById,
  REASONING_EFFORT_TIERS,
  parseModelReasoningCapabilities,
  resolveBaseUrl,
} from '@qwen-code/qwen-code-core';
import {
  resolveReasoningCapabilities,
  resolveReasoningForModel,
} from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { LoadedSettings } from '../config/settings.js';
import { describe, expect, it, vi } from 'vitest';
import {
  applyReasoningSelection,
  buildModelReasoningConfigOption,
  buildModelReasoningConfigPreview,
  clearReasoningRequestOverrides,
  getConfiguredModelReasoning,
  getReasoningForDisplay,
  buildModelReasoningRoutePreview,
  getDefaultReasoningConfig,
  getModelConfiguration,
  getGptReasoningOverrideState,
  getReasoningEffortsForConfig,
  type ModelReasoningConfiguration,
  isReasoningSelectionSupported,
  resolvePersistedReasoningConfigState,
} from './model-configuration.js';

// 【補足】getDefaultReasoningConfig(): 「既定の推論設定」を、解決済みモデル設定（モデルレジストリ）の
// generationConfig.reasoning から優先して取り、無ければ settings の旧来の既定値にフォールバックする。
// 実行時モデルのスナップショット（runtime）がある場合は、永続化済みの選択が既に反映されているため
// レジストリを引かない。各行は [モデル側の generationConfig, 旧来の既定値, runtime の有無, 期待値]。
describe('default reasoning configuration', () => {
  it.each([
    [{ reasoning: false }, { effort: 'high' }, false, false],
    [{}, false, false, undefined],
    [undefined, false, false, false],
    [{ reasoning: { effort: 'max' } }, false, true, false],
  ] as const)(
    'resolves model defaults %j with legacy default %j and runtime %s',
    (generationConfig, legacyDefault, runtime, expected) => {
      const resolve = vi.fn(() =>
        generationConfig ? { generationConfig } : undefined,
      );
      const config = {
        getAuthType: () => 'openai',
        getModel: () => 'gpt-5.5',
        getCurrentModelRegistryBaseUrl: () => 'https://selected.example/v1',
        getActiveRuntimeModelSnapshot: () => (runtime ? {} : undefined),
        getResolvedModelConfig: resolve,
      } as unknown as Config;
      const settings = {
        merged: { model: { generationConfig: { reasoning: legacyDefault } } },
      } as unknown as LoadedSettings;
      expect(getDefaultReasoningConfig(config, settings)).toEqual(expected);
      if (runtime) {
        expect(resolve).not.toHaveBeenCalled();
      } else {
        expect(resolve).toHaveBeenCalledWith(
          'openai',
          'gpt-5.5',
          'https://selected.example/v1',
        );
      }
    },
  );
});

// 【補足】モデル設定マニフェスト（モデル ID → 推論能力の対応表と、その解決・表示・反映）のテスト群。
describe('model configuration manifest', () => {
  it.each([
    [{ samplingParams: { model: 'deepseek-v4-pro' } }, ['high', 'max'], 'high'],
    [{ extra_body: { model: 'deepseek-v4-pro' } }, ['high', 'max'], 'high'],
    [
      {
        samplingParams: { model: 'deepseek-v4-pro' },
        extra_body: { model: 'deepseek-v4.1-flash-1017' },
      },
      ['low', 'high', 'max'],
      'low',
    ],
    [
      {
        samplingParams: { model: 'deepseek-v4.1-flash-1017' },
        extra_body: { model: 'deepseek-v4-pro' },
      },
      ['high', 'max'],
      'high',
    ],
  ] as const)(
    'matches DeepSeek options, validation and display to final model in %j',
    (overrides, efforts, currentValue) => {
      // 【補足】DeepSeek では samplingParams.model / extra_body.model でリクエスト上のモデル名を
      // 上書きできる（extra_body が最優先）。選択肢・妥当性判定・表示のすべてが「実際に送られる最終モデル」
      // （flash なら low/high/max、pro なら high/max）に一致することを確認する。
      const generation = {
        model: 'deepseek-v4.1-flash-1017',
        authType: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        reasoning: { effort: 'low' },
        ...overrides,
      } as ContentGeneratorConfig;
      const config = {
        getModel: () => generation.model,
        getContentGeneratorConfig: () => generation,
      } as unknown as Config;
      const reasoning = resolveReasoningForModel(config, generation);
      expect(getConfiguredModelReasoning(config)).toEqual(reasoning);
      expect(reasoning).toMatchObject({ efforts });
      expect(
        isReasoningSelectionSupported(
          generation.model,
          'low',
          false,
          reasoning,
        ),
      ).toBe(currentValue === 'low');
      expect(
        buildModelReasoningRoutePreview(generation, reasoning, 'low')?.[0],
      ).toMatchObject({
        currentValue,
        options: [{ value: 'none' }, ...efforts.map((value) => ({ value }))],
      });
      expect(getReasoningForDisplay(config, generation)).toEqual({
        effort: currentValue,
      });
    },
  );

  it('keeps the final model declaration ahead of the configured DeepSeek declaration', () => {
    // 【補足】reasoningSnapshot（モデルごとの推論能力宣言の一覧）に設定モデルと最終モデルの両方が
    // ある場合、extra_body.model で指定された最終モデル（deepseek-v4-pro: max のみ）の宣言が優先される。
    const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const generation = {
      model: 'deepseek-v4.1-flash-1017',
      authType: 'openai',
      baseUrl,
      thinkingMandatory: true,
      extra_body: { model: 'deepseek-v4-pro' },
      reasoningSnapshot: [
        {
          id: 'deepseek-v4.1-flash-1017',
          authType: 'openai',
          baseUrl,
          reasoning: {
            thinking: true,
            disableField: 'enable_thinking',
            efforts: ['low'],
            defaultEffort: 'low',
          },
        },
        {
          id: 'deepseek-v4-pro',
          authType: 'openai',
          baseUrl,
          reasoning: {
            thinking: true,
            disableField: 'enable_thinking',
            efforts: ['max'],
            defaultEffort: 'max',
          },
        },
      ],
    } as ContentGeneratorConfig;
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
    } as unknown as Config;
    const reasoning = resolveReasoningForModel(config, generation);
    expect(getConfiguredModelReasoning(config)).toEqual(reasoning);
    expect(reasoning).toMatchObject({ efforts: ['max'], defaultEffort: 'max' });
    expect(
      buildModelReasoningRoutePreview(generation, reasoning, undefined)?.[0],
    ).toMatchObject({
      currentValue: 'max',
      options: [{ value: 'none' }, { value: 'max' }],
    });
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'max',
    });
  });

  it('does not restore the configured model manifest after a static model override', () => {
    // 【補足】extra_body.model で未知のモデルへ固定的に上書きされている場合、元の設定モデル（gpt-5.5）の
    // 能力表を使い回さず、推論コントロール自体を出さない（誤った選択肢を見せないため）。
    const generation = {
      model: 'gpt-5.5',
      authType: 'openai',
      extra_body: { model: 'unknown-target' },
    } as ContentGeneratorConfig;
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
    } as unknown as Config;
    expect(getConfiguredModelReasoning(config)).toBeUndefined();
    expect(
      buildModelReasoningRoutePreview(generation, undefined, 'high'),
    ).toBeUndefined();
    expect(
      getGptReasoningOverrideState({
        ...generation,
        samplingParams: { reasoning_effort: 'high' },
      }),
    ).toBeUndefined();
  });

  it.each([
    ['deepseek-flash', 'https://api.deepseek.com/v1', ['low', 'high', 'max']],
    [
      'deepseek-v4.1-flash',
      'https://model-proxy.alibaba-inc.com/v1',
      ['low', 'high', 'max'],
    ],
    [
      'deepseek-v4.1-flash',
      'https://model-proxy.aliyun-inc.com/v1',
      ['low', 'high', 'max'],
    ],
    [
      'deepseek-v4.1-flash',
      'https://model-proxy.alicloudapi.com/v1',
      ['low', 'high', 'max'],
    ],
    [
      'deepseek-v4.1-flash-1017',
      'https://gateway.cn-shanghai.pai-eas.aliyuncs.com/api/predict/demo/v1',
      ['low', 'high', 'max'],
    ],
    [
      'DeepSeek-V4-Pro',
      'https://gateway.cn-shanghai.pai-eas.aliyuncs.com/api/predict/demo/v1',
      ['high', 'max'],
    ],
    [
      'deepseek-v4.1-flash-1017',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ['low', 'high', 'max'],
    ],
    [
      'deepseek-v4-pro',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ['high', 'max'],
    ],
  ] as const)(
    'resolves built-in DeepSeek controls for %s on %s',
    (model, baseUrl, efforts) => {
      // 【補足】宣言が無くても、既知のエンドポイント（DeepSeek 公式・Alibaba 系ゲートウェイ・DashScope・
      // PAI-EAS）上の DeepSeek モデルには組み込みの推論能力が適用され、既定 high で選択肢が出ること。
      // モデル名の大文字小文字（'DeepSeek-V4-Pro'）も区別しない。
      const generation = {
        model,
        baseUrl,
        authType: 'openai',
      } as ContentGeneratorConfig;
      const reasoning = resolveReasoningCapabilities(generation, undefined);
      expect(
        buildModelReasoningRoutePreview(
          generation,
          reasoning,
          undefined,
          true,
        )?.[0],
      ).toMatchObject({
        currentValue: 'high',
        options: [{ value: 'none' }, ...efforts.map((value) => ({ value }))],
        _meta: { 'qwenCode/reasoning': { defaultEffort: 'high' } },
      });
    },
  );

  it.each([
    [{ reasoning: { effort: 'low' } }, undefined, 'low'],
    [{ reasoning: { effort: 'max' } }, 'medium', 'high'],
    [{ extra_body: { reasoning_effort: 'max' } }, undefined, 'max'],
    [{ samplingParams: { reasoning: { effort: 'max' } } }, undefined, 'max'],
    [{ extra_body: { thinking: { type: 'disabled' } } }, undefined, 'none'],
    [{ extra_body: { thinking: { type: 'disabled' } } }, 'max', 'max'],
    [
      { reasoning: { effort: 'low' }, extra_body: { reasoning_effort: 'max' } },
      'medium',
      'max',
    ],
  ] as const)(
    'projects effective DeepSeek defaults %j with persisted %s',
    (configured, selection, currentValue) => {
      // 【補足】設定ファイル側の推論指定（reasoning / extra_body / samplingParams、thinking 無効化）と
      // 永続化済みの選択（selection）の組み合わせから、表示される現在値を確認する。
      // 選択値がモデル未対応（medium）なら近い段階（high）に丸められる。extra_body の
      // reasoning_effort 指定は永続化選択より優先される一方、extra_body の thinking 無効化は
      // 永続化選択（max）があればそちらが表示される（表の 6・7 行目）。
      const generation = {
        model: 'deepseek-flash',
        authType: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        ...configured,
      } as ContentGeneratorConfig;
      const reasoning = resolveReasoningCapabilities(generation, undefined);
      expect(
        buildModelReasoningRoutePreview(generation, reasoning, selection)?.[0]
          ?.currentValue,
      ).toBe(currentValue);
    },
  );

  it('uses declared legacy DeepSeek capabilities for opaque previews and static overrides', () => {
    // 【補足】旧形式（profile 無し）の DeepSeek 宣言で、extra_body に thinking 無効化がある場合は
    // 現在値 'none'・表示 false になる。clearReasoningRequestOverrides() で推論関連の上書きだけを
    // 取り除くと（budget_tokens は残る）、宣言の既定値 high が表示されることを確認する。
    const generation = {
      model: 'deepseek-flash',
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      extra_body: {
        thinking: { type: 'disabled' },
        reasoning: { effort: 'max', budget_tokens: 8192 },
      },
      reasoningSnapshot: [
        {
          id: 'deepseek-flash',
          authType: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          reasoning: {
            thinking: true,
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'high',
            disableField: 'thinking',
          },
        },
      ],
    } as ContentGeneratorConfig;
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
    } as unknown as Config;
    const reasoning = resolveReasoningForModel(config, generation);
    expect(getConfiguredModelReasoning(config)).toEqual(reasoning);
    expect(reasoning?.profile).toBeUndefined();
    expect(
      buildModelReasoningRoutePreview(
        generation,
        reasoning,
        undefined,
        true,
      )?.[0]?.currentValue,
    ).toBe('none');
    expect(getReasoningForDisplay(config, generation)).toBe(false);
    clearReasoningRequestOverrides(generation);
    expect(generation.extra_body).toEqual({
      reasoning: { budget_tokens: 8192 },
    });
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'high',
    });
  });

  it('keeps an explicit DeepSeek profile declaration ahead of the built-in capability', () => {
    // 【補足】ユーザーが profile 付きで明示的に宣言した能力（medium/high、既定 medium）は、
    // 組み込みの DeepSeek 能力より優先される。
    const generation = {
      model: 'deepseek-flash',
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
    } as ContentGeneratorConfig;
    const reasoning = resolveReasoningCapabilities(generation, {
      profile: 'openai-effort',
      efforts: ['medium', 'high'],
      defaultEffort: 'medium',
    });
    expect(
      buildModelReasoningRoutePreview(generation, reasoning, undefined)?.[0],
    ).toMatchObject({
      currentValue: 'medium',
      options: [{ value: 'none' }, { value: 'medium' }, { value: 'high' }],
    });
  });

  it('shows provider default for a legacy DeepSeek declaration without a default tier', () => {
    // 【補足】既定段階（defaultEffort）が宣言されていなければ、現在値は 'default'（プロバイダー任せ）、
    // 表示用の effort は undefined になる。
    const generation = {
      model: 'deepseek-flash',
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      reasoningSnapshot: [
        {
          id: 'deepseek-flash',
          authType: 'openai',
          baseUrl: 'https://api.deepseek.com/v1',
          reasoning: {
            thinking: true,
            efforts: ['low', 'max'],
            disableField: 'thinking',
          },
        },
      ],
    } as ContentGeneratorConfig;
    const config = {} as Config;
    const reasoning = resolveReasoningForModel(config, generation);
    expect(
      buildModelReasoningRoutePreview(
        generation,
        reasoning,
        undefined,
        true,
      )?.[0]?.currentValue,
    ).toBe('default');
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: undefined,
    });
  });

  it('clears DeepSeek request overrides without dropping nested siblings', () => {
    // 【補足】推論関連のリクエスト上書き（thinking / reasoning.effort / reasoning_effort）だけを削除し、
    // 同じオブジェクト内の無関係な兄弟プロパティ（budget_tokens, seed）は残すこと。
    const generation = {
      model: 'deepseek-flash',
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      extra_body: {
        thinking: { type: 'disabled' },
        reasoning: { effort: 'max', budget_tokens: 8192 },
      },
      samplingParams: {
        reasoning_effort: 'low',
        reasoning: { effort: 'low' },
        seed: 7,
      },
    } as ContentGeneratorConfig;
    clearReasoningRequestOverrides(generation);
    expect(generation.extra_body).toEqual({
      reasoning: { budget_tokens: 8192 },
    });
    expect(generation.samplingParams).toEqual({ seed: 7 });
  });

  it('clears explicit DeepSeek off provenance when restoring an off preset', () => {
    // 【補足】applyReasoningSelection() は選択を live（現在の送信設定）と rebuildable（モデル再構築用の
    // 設定）の両方に反映し、設定値の出所（provenance、sources）も記録する。
    // 'none' を選ぶと出所が programmatic（プログラムからの変更）になり、その後プリセットの既定（OFF）へ
    // 'default' で戻すと、値は false のまま出所記録が消える（＝ユーザーの明示的な選択ではなくなる）ことを確認する。
    const live: ContentGeneratorConfig = {
      model: 'deepseek-flash',
      authType: 'openai' as ContentGeneratorConfig['authType'],
      baseUrl: 'https://api.deepseek.com/v1',
      reasoning: false,
    };
    const rebuildable = { ...live };
    const sources: ContentGeneratorConfigSources = {
      reasoning: { kind: 'settings', settingsPath: 'model.reasoningEffort' },
    };
    const rebuildableSources = { ...sources };
    const config = {
      getContentGeneratorConfig: () => live,
      getContentGeneratorConfigSources: () => sources,
      getModelsConfig: () => ({
        getGenerationConfig: () => rebuildable,
        getGenerationConfigSources: () => rebuildableSources,
      }),
    } as unknown as Config;
    applyReasoningSelection(config, 'none');
    expect(sources['reasoning']).toEqual({
      kind: 'programmatic',
      detail: 'reasoning selection',
    });
    applyReasoningSelection(config, 'default', false);
    expect(live.reasoning).toBe(false);
    expect(rebuildable.reasoning).toBe(false);
    expect(sources['reasoning']).toBeUndefined();
    expect(rebuildableSources['reasoning']).toBeUndefined();
  });

  it.each([
    ['moonshot', 'kimi-k3', ['low', 'high', 'max'], 'max'],
    ['moonshot', 'kimi-k2.7-code', ['default'], 'default'],
    ['moonshot', 'kimi-k2.7-code-highspeed', ['default'], 'default'],
    ['moonshot', 'kimi-k2.6', ['none', 'default'], 'default'],
    ['deepseek', 'deepseek-v4-pro', ['none', 'low', 'high', 'max'], 'high'],
    ['deepseek', 'deepseek-flash', ['none', 'low', 'high', 'max'], 'high'],
    [
      'alibabaStandard',
      'qwen3.8-max',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    [
      'alibabaStandard',
      'qwen3.8-max-0902',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    [
      'alibabaStandard',
      'qwen3.8-flash',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    ['alibabaStandard', 'deepseek-v4-pro', ['none', 'high', 'max'], 'high'],
    [
      'alibabaStandard',
      'deepseek-v4-pro-0813',
      ['none', 'low', 'high', 'max'],
      'high',
    ],
    ['alibabaStandard', 'kimi-k3', ['low', 'high', 'max'], 'max'],
    [
      'token-plan',
      'qwen3.8-max',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    [
      'token-plan',
      'qwen3.8-flash',
      ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'xhigh',
    ],
    [
      'token-plan',
      'deepseek-v4-flash-0731',
      ['none', 'low', 'high', 'max'],
      'high',
    ],
    ['coding-plan', 'qwen3.5-plus', ['none', 'default'], 'default'],
    ['coding-plan', 'kimi-k2.5', ['none', 'default'], 'default'],
  ] as const)(
    'projects installed %s / %s native choices',
    (providerId, model, values, currentValue) => {
      // 【補足】プロバイダープリセットから buildInstallPlan() で実際にインストールされるモデル定義を作り、
      // その capabilities.reasoning から UI の選択肢・既定値が正しく出ることを確認する。
      // さらに永続化値 'high' を復元したとき、high が選択肢にあれば high、無ければ既定値になること。
      const preset = findProviderById(providerId)!;
      const installed = buildInstallPlan(preset, {
        baseUrl: resolveBaseUrl(preset),
        apiKey: 'test-key',
        modelIds: [model],
      }).modelProviders![0].models[0];
      const reasoning = parseModelReasoningCapabilities(
        installed.capabilities?.reasoning,
      );
      expect(reasoning).toBeDefined();
      const option = buildModelReasoningConfigOption(model, {}, reasoning);
      expect(
        option?.options.map((item) =>
          'value' in item ? item.value : undefined,
        ),
      ).toEqual(values);
      expect(option?.currentValue).toBe(currentValue);
      const restored = buildModelReasoningConfigOption(
        model,
        { effort: 'high' },
        reasoning,
      );
      expect(restored?.currentValue).toBe(
        values.some((value) => value === 'high') ? 'high' : currentValue,
      );
    },
  );
  it.each([
    ['gpt-5.1', ['none', 'low', 'medium', 'high'], 'none'],
    ['gpt-5.4', ['none', 'low', 'medium', 'high', 'xhigh'], 'none'],
    ['gpt-5.5', ['none', 'low', 'medium', 'high', 'xhigh'], 'medium'],
    ['gpt-5.6', ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 'medium'],
    ['gpt-6-astra', ['low', 'medium', 'high', 'xhigh', 'max'], 'medium'],
    ['gpt-5.3-codex', ['low', 'medium', 'high', 'xhigh'], 'medium'],
    ['gpt-5-pro', ['high'], 'high'],
  ] as const)(
    'previews the supported efforts and default for %s',
    (model, values, currentValue) => {
      // 【補足】GPT 系はモデル世代ごとに対応する effort と既定値が異なる（組み込みの能力表）。
      // 'none' が無いモデル（codex, gpt-6-astra, pro）は思考を無効化できない。
      const option = buildModelReasoningConfigOption(model);
      expect(option?.currentValue).toBe(currentValue);
      expect(
        option?.options.map((choice) =>
          'value' in choice ? choice.value : undefined,
        ),
      ).toEqual(values);
      expect(buildModelReasoningConfigPreview(model)).toEqual([option]);
    },
  );

  it.each([
    ['gpt-5.4', 'max', 'xhigh'],
    ['gpt-5.1', 'max', 'high'],
    ['gpt-5-pro', 'low', 'high'],
  ] as const)(
    'displays the same clamped %s tier as the provider',
    (model, effort, expected) => {
      // 【補足】未対応の段階を選んでいた場合、プロバイダーが実際に適用するのと同じ段階に丸めて
      // （clamp）表示・永続化状態を返す（例: gpt-5.4 の max → xhigh）。
      expect(buildModelReasoningConfigOption(model, { effort })).toMatchObject({
        currentValue: expected,
      });
      expect(resolvePersistedReasoningConfigState(model, effort)).toEqual({
        enabled: true,
        effort: expected,
        thinkingMandatory: model === 'gpt-5-pro',
      });
    },
  );

  it('shows a selected effort when a GPT model defaults to thinking off', () => {
    // 【補足】既定で思考 OFF のモデルでも、effort が選択されていればその値を表示し、
    // enabled: false が明示されていれば 'none' を表示する。
    expect(
      buildModelReasoningConfigOption('gpt-5.4', { effort: 'high' }),
    ).toMatchObject({ currentValue: 'high' });
    expect(
      buildModelReasoningConfigOption('gpt-5.4', {
        enabled: false,
        effort: 'high',
      }),
    ).toMatchObject({ currentValue: 'none' });
  });

  it.each(['gpt-5.3-codex', 'gpt-6-astra'])(
    'advertises mandatory thinking for %s even when the state does not require it',
    (model) => {
      // 【補足】思考必須のモデルでは、状態側が enabled: false / thinkingMandatory: false でも
      // thinkingMandatory: true をメタ情報で広告し、'none' 選択を不可とする。
      expect(
        buildModelReasoningConfigOption(model, {
          enabled: false,
          thinkingMandatory: false,
        }),
      ).toMatchObject({
        currentValue: 'medium',
        _meta: { 'qwenCode/reasoning': { thinkingMandatory: true } },
      });
      expect(isReasoningSelectionSupported(model, 'none')).toBe(false);
      expect(resolvePersistedReasoningConfigState(model, 'none')).toEqual({
        thinkingMandatory: true,
      });
    },
  );

  it('validates persisted GPT tiers against model capabilities', () => {
    // 【補足】永続化された段階がモデルの対応範囲内かを検証する（gpt-5.6 以降だけ max 可）。
    expect(isReasoningSelectionSupported('gpt-5.1', 'xhigh')).toBe(false);
    expect(isReasoningSelectionSupported('gpt-5.4', 'max')).toBe(false);
    expect(isReasoningSelectionSupported('gpt-5.6', 'max')).toBe(true);
    expect(isReasoningSelectionSupported('gpt-6-astra', 'max')).toBe(true);
    expect(resolvePersistedReasoningConfigState('gpt-5.4', 'high')).toEqual({
      thinkingMandatory: false,
      enabled: true,
      effort: 'high',
    });
  });

  it.each(['gpt-5.4', 'gpt-6-astra'])(
    'preserves explicit %s reasoning overrides',
    (model) => {
      // 【補足】GPT 系ではユーザーが samplingParams / extra_body で明示した推論上書きを
      // clearReasoningRequestOverrides() で消さない（DeepSeek とは扱いが異なる）。
      // structuredClone はオブジェクトの深いコピーを作る標準関数。
      const generation = {
        model,
        samplingParams: {
          max_completion_tokens: 1024,
          reasoning_effort: 'low',
        },
        extra_body: { reasoning: { effort: 'high' } },
      } as ContentGeneratorConfig;
      const original = structuredClone(generation);
      clearReasoningRequestOverrides(generation);
      expect(generation).toEqual(original);
    },
  );
  it('keeps configured GPT tiers and defaults ahead of the built-in fallback', () => {
    // 【補足】設定で宣言された段階・既定値（medium/max、既定 max）は組み込みの GPT 能力表より優先される。
    // ただし思考必須モデル（gpt-6-astra）では 'none' は出さず thinkingMandatory を広告する。
    const reasoning = {
      thinking: true,
      efforts: ['medium', 'max'],
      defaultEffort: 'max',
      disableField: 'reasoning_effort',
    } as const;
    expect(
      buildModelReasoningConfigOption('gpt-5.4', {}, reasoning),
    ).toMatchObject({
      currentValue: 'max',
      options: [{ value: 'none' }, { value: 'medium' }, { value: 'max' }],
    });
    expect(
      resolvePersistedReasoningConfigState('gpt-5.4', 'max', false, reasoning),
    ).toEqual({ thinkingMandatory: false, enabled: true, effort: 'max' });
    expect(
      isReasoningSelectionSupported('gpt-5.4', 'low', false, reasoning),
    ).toBe(false);
    expect(
      buildModelReasoningConfigOption(
        'gpt-6-astra',
        { enabled: false },
        reasoning,
      ),
    ).toMatchObject({
      currentValue: 'max',
      options: [{ value: 'medium' }, { value: 'max' }],
      _meta: { 'qwenCode/reasoning': { thinkingMandatory: true } },
    });
  });

  it('projects reasoning declared by the resolved provider model', () => {
    // 【補足】解決済みのプロバイダーモデル定義（getResolvedModelConfig）の capabilities.reasoning を使うこと。
    // ただし実行時モデルスナップショットがある場合や、不透明なルート ID（qwen-route:...）の場合は
    // 使わない（別のモデルの能力を誤適用しないため）。canDisable: false なら 'none' を出さない。
    const reasoning = {
      thinking: true,
      efforts: ['high', 'max'],
      defaultEffort: 'high',
      disableField: 'thinking',
    } as const;
    const config = {
      getModel: () => 'deepseek-v4-pro',
      getAuthType: () => 'openai',
      getContentGeneratorConfig: () => ({
        model: 'deepseek-v4-pro',
        authType: 'openai',
        baseUrl: 'https://api.deepseek.com',
      }),
      getResolvedModelConfig: () => ({ capabilities: { reasoning } }),
    } as unknown as Config;

    expect(getConfiguredModelReasoning(config)).toBe(reasoning);
    for (const guarded of [
      { getActiveRuntimeModelSnapshot: () => ({ id: 'runtime-model' }) },
      { getModel: () => 'qwen-route:v1:opaque' },
    ]) {
      expect(
        getConfiguredModelReasoning({
          ...config,
          ...guarded,
        } as unknown as Config),
      ).toBeUndefined();
    }
    expect(
      buildModelReasoningConfigOption('deepseek-v4-pro', {}, reasoning),
    ).toMatchObject({
      currentValue: 'high',
      options: [{ value: 'none' }, { value: 'high' }, { value: 'max' }],
    });
    expect(
      isReasoningSelectionSupported('deepseek-v4-pro', 'low', false, reasoning),
    ).toBe(false);

    expect(
      buildModelReasoningConfigOption(
        'deepseek-v4-pro',
        {},
        {
          ...reasoning,
          canDisable: false,
        },
      )?.options,
    ).toMatchObject([{ value: 'high' }, { value: 'max' }]);
  });

  it('ignores an incomplete user-provided reasoning capability', () => {
    // 【補足】efforts も toggleOnly も無い不完全な宣言（thinking: true だけ）は無視する。
    const config = {
      getModel: () => 'custom-model',
      getAuthType: () => 'openai',
      getResolvedModelConfig: () => ({
        capabilities: { reasoning: { thinking: true } },
      }),
    } as unknown as Config;
    expect(getConfiguredModelReasoning(config)).toBeUndefined();
  });

  it.each(['qwen3.8-max', 'qwen3.8-flash'])(
    'registers the exact stable %s reasoning controls',
    (modelId) => {
      // 【補足】組み込み表 MODEL_CONFIGURATIONS の qwen3.8 系の登録内容を固定する。
      expect(getModelConfiguration(modelId)).toEqual({
        reasoning: {
          thinking: true,
          efforts: ['low', 'medium', 'xhigh'],
          defaultEffort: 'xhigh',
        },
      });
    },
  );

  it.each([
    'qwen-latest-series-invite-202610-m6',
    'QWEN-LATEST-SERIES-INVITE-202610-m6',
    'qwen4',
    'qwen4-plus',
  ])('registers the stable tiered controls for %s', (modelId) => {
    // 【補足】招待制の最新系列名や qwen4 / qwen4-plus（大文字小文字を問わない）は qwen3.8-max と
    // 同じ段階制御（low/medium/xhigh、既定 xhigh）として扱われる。
    expect(getModelConfiguration(modelId)).toEqual(
      getModelConfiguration('qwen3.8-max'),
    );
    expect(buildModelReasoningConfigOption(modelId)).toMatchObject({
      id: 'reasoning_effort',
      currentValue: 'xhigh',
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'xhigh' },
      ],
      _meta: {
        'qwenCode/reasoning': { defaultEffort: 'xhigh' },
      },
    });
  });

  it.each(['qwen4-max', 'Qwen4-Max-2026-10-01'])(
    'registers the qwen4 native controls for %s',
    (modelId) => {
      // 【補足】qwen4-max（日付付きスナップショット名も含む）は独自の段階（low/high/xhigh、既定 high）。
      expect(getModelConfiguration(modelId)).toEqual(
        getModelConfiguration('qwen4-max'),
      );
      expect(buildModelReasoningConfigOption(modelId)).toMatchObject({
        id: 'reasoning_effort',
        currentValue: 'high',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'high' },
          { value: 'xhigh' },
        ],
        _meta: {
          'qwenCode/reasoning': { defaultEffort: 'high' },
        },
      });
    },
  );

  it.each(['qwen-latest-series-other', 'company-qwen4', 'qwen3.9-max'])(
    'does not register tiered controls for %s',
    (modelId) => {
      // 【補足】名前が似ているだけのモデル（接頭辞違い・未知の系列）には登録しない（誤検出防止）。
      expect(getModelConfiguration(modelId)).toBeUndefined();
    },
  );

  it.each([
    [
      'qwen-latest-series-invite-202610-m6',
      'xhigh',
      ['none', 'low', 'medium', 'xhigh'],
    ],
    ['qwen4-plus', 'xhigh', ['none', 'low', 'medium', 'xhigh']],
    ['qwen4-max', 'high', ['none', 'low', 'high', 'xhigh']],
  ] as const)(
    'projects tiered controls for %s on opaque duplicate-endpoint routes',
    (model, currentValue, tiers) => {
      // 【補足】同じモデル ID が複数エンドポイントに登録されている（ルート ID が不透明になる）場合でも、
      // reasoningRouteBaseUrl で選ばれたルートについて組み込みの段階制御が投影されること。
      const baseUrl =
        'https://llm-a.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
      const generation = {
        model,
        authType: 'openai',
        baseUrl,
        reasoningSnapshot: [
          { id: model, authType: 'openai', baseUrl, reasoning: undefined },
          {
            id: model,
            authType: 'openai',
            baseUrl:
              'https://llm-b.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
            reasoning: undefined,
          },
        ],
        reasoningRouteBaseUrl: baseUrl,
      } as unknown as ContentGeneratorConfig;
      expect(
        buildModelReasoningRoutePreview(
          generation,
          resolveReasoningForModel(undefined, generation),
          undefined,
          true,
        )?.[0],
      ).toMatchObject({
        currentValue,
        options: tiers.map((value) => ({ value })),
      });
    },
  );

  it('keeps opaque routes without a known contract control-free', () => {
    // 【補足】既知の段階契約が無いモデル（qwen3.7-plus）の不透明ルートでは推論コントロールを出さない。
    const generation = {
      model: 'qwen3.7-plus',
      authType: 'openai',
      baseUrl: 'https://llm-a.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    } as ContentGeneratorConfig;
    expect(
      buildModelReasoningRoutePreview(generation, undefined, undefined, true),
    ).toBeUndefined();
  });

  it('does not re-tier the display for a declared new-alias route', () => {
    const generation = {
      model: 'deepseek-v4.1-flash-custom',
      authType: 'openai',
      baseUrl:
        'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      reasoning: { effort: 'xhigh' },
    } as ContentGeneratorConfig;
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            disableField: 'reasoning_effort',
          },
        },
      }),
    } as unknown as Config;
    // The display reports the configured tier as the user set it. The
    // declared-capability wire path separately drops an out-of-ladder tier
    // (pinned by the sibling pipeline test); the built-in normalizer must
    // not re-tier the display into a tier the user did not choose.
    // 表示には、ユーザーが設定したとおりの段階を出す。宣言された能力に基づく送信経路では、
    // 段階表に無い値を別途落としている（兄弟のパイプラインテストで固定済み）。組み込みの正規化処理が、
    // ユーザーの選んでいない段階に表示を付け替えてはならない。
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'xhigh',
    });
  });

  it.each(['qwen3.8-max', 'qwen3.8-flash'])(
    'builds the stable %s default reasoning option',
    (modelId) => {
      // 【補足】状態を渡さない場合に組み立てられる ACP 設定オプションの形（id・現在値・選択肢・メタ）を固定する。
      expect(buildModelReasoningConfigOption(modelId)).toMatchObject({
        id: 'reasoning_effort',
        currentValue: 'xhigh',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'medium' },
          { value: 'xhigh' },
        ],
        _meta: {
          'qwenCode/reasoning': { defaultEffort: 'xhigh' },
        },
      });
    },
  );

  it('omits Thinking off when qwen3.8-max requires thinking', () => {
    // 【補足】思考必須（thinkingMandatory）の状態では選択肢から 'none'（Thinking off）を外す。
    expect(
      buildModelReasoningConfigOption('qwen3.8-max', {
        thinkingMandatory: true,
      }),
    ).toMatchObject({
      currentValue: 'xhigh',
      options: [{ value: 'low' }, { value: 'medium' }, { value: 'xhigh' }],
      _meta: {
        'qwenCode/reasoning': {
          defaultEffort: 'xhigh',
          thinkingMandatory: true,
        },
      },
    });
  });

  it.each(['high', 'max'] as const)(
    'falls back from stale %s to the qwen3.8-max model default',
    (effort) => {
      // 【補足】以前保存された、今は選択肢に無い段階（high / max）は既定値 xhigh に戻して表示する。
      expect(
        buildModelReasoningConfigOption('qwen3.8-max', { effort }),
      ).toMatchObject({ currentValue: 'xhigh' });
    },
  );

  it.each([
    undefined,
    'qwen3.8-max-preview',
    'qwen3.8-max-latest',
    'qwen3.8-max-2026-08-12',
    'qwen-route:v1:stable',
    '$runtime|qwen-oauth|qwen3.8-max',
  ])('does not project a tiered welcome preview for %s', (modelId) => {
    // 【補足】Welcome 画面（セッション開始前）のプレビューは、完全一致する安定版モデル名だけに出す。
    // 未指定・preview/latest/日付付き・不透明なルート ID・$runtime 形式では出さない。
    expect(buildModelReasoningConfigPreview(modelId)).toBeUndefined();
  });

  it('projects toggle-only reasoning on Welcome without effort tiers', () => {
    // 【補足】ON/OFF だけのモデル（qwen3.7-plus）は段階なしのプレビューを出す。
    expect(buildModelReasoningConfigPreview('qwen3.7-plus')).toEqual([
      buildModelReasoningConfigOption('qwen3.7-plus'),
    ]);
  });

  it.each([
    ['qwen3.8-max', 'low', false, true],
    ['qwen3.8-max', 'max', false, false],
    ['qwen3.8-max', 'none', false, true],
    ['qwen3.8-max', 'none', true, false],
    ['qwen3.8-flash', 'low', false, true],
    ['qwen3.8-flash', 'medium', false, true],
    ['qwen3.8-flash', 'xhigh', false, true],
    ['qwen3.8-flash', 'high', false, false],
    ['qwen3.8-flash', 'max', false, false],
    ['qwen3.8-flash', 'none', false, true],
    ['qwen3.8-flash', 'none', true, false],
    ['qwen-latest-series-invite-202610-m6', 'low', false, true],
    ['qwen-latest-series-invite-202610-m6', 'max', false, false],
    ['qwen4-plus', 'none', false, true],
    ['qwen4-plus', 'none', true, false],
    ['qwen4-plus', 'low', false, true],
    ['qwen4-plus', 'medium', false, true],
    ['qwen4-plus', 'xhigh', false, true],
    ['qwen4-plus', 'high', false, false],
    ['qwen4-plus', 'max', false, false],
    ['qwen4-max', 'low', false, true],
    ['qwen4-max', 'high', false, true],
    ['qwen4-max', 'xhigh', false, true],
    ['qwen4-max', 'medium', false, false],
    ['qwen4-max', 'max', false, false],
    ['qwen3.7-plus', 'default', false, true],
    ['qwen3.7-plus', 'none', false, true],
    ['qwen3.7-plus', 'low', false, false],
    ['qwen-plus', 'max', false, false],
    ['claude-opus-4-6', 'max', false, true],
  ] as const)(
    'validates %s selection %s with mandatory=%s',
    (modelId, selection, thinkingMandatory, supported) => {
      // 【補足】モデル × 選択値 × 思考必須フラグごとに、選択を受け付けるかの真理値表を固定する。
      // 思考必須なら 'none' は不可、toggle-only モデルは default/none のみ、組み込み表に無い
      // qwen 系（qwen-plus）は一律不可、qwen 以外の未知モデル（claude-opus-4-6）は全段階を受け付ける、
      // といった規則が読み取れる（model-configuration.ts の isReasoningSelectionSupported() 参照）。
      expect(
        isReasoningSelectionSupported(modelId, selection, thinkingMandatory),
      ).toBe(supported);
    },
  );

  it.each([
    'qwen3.8-max',
    'qwen3.8-flash',
    'qwen3.7-plus',
    'future-served-model',
  ])(
    'shows the subscription default for %s in the workspace preview',
    (modelId) => {
      // 【補足】Qwen サブスクリプション認証（QWEN_SUBSCRIPTION）では、モデルに関わらず
      // ワークスペースのプレビュー既定値が medium で、保存された選択（xhigh）があればそれを表示する。
      const generation = {
        model: modelId,
        authType: AuthType.QWEN_SUBSCRIPTION,
      };
      const reasoning = resolveReasoningForModel(undefined, generation);
      expect(
        buildModelReasoningRoutePreview(generation, reasoning, undefined, true),
      ).toMatchObject([{ currentValue: 'medium' }]);
      expect(
        buildModelReasoningRoutePreview(generation, reasoning, 'xhigh', true),
      ).toMatchObject([{ currentValue: 'xhigh' }]);
    },
  );

  it('preserves mandatory thinking in the workspace preview', () => {
    // 【補足】プレビューにも思考必須の状態が反映されること（オプション生成と同じ結果）。
    expect(
      buildModelReasoningConfigPreview('qwen3.8-max', {
        thinkingMandatory: true,
      }),
    ).toEqual([
      buildModelReasoningConfigOption('qwen3.8-max', {
        thinkingMandatory: true,
      }),
    ]);
  });

  it.each([
    ['qwen3.8-max', 'medium', false, { enabled: true, effort: 'medium' }],
    ['qwen3.8-max', 'none', false, { enabled: false }],
    ['qwen3.8-max', 'max', false, {}],
    ['qwen3.8-max', 'none', true, {}],
    ['qwen3.8-flash', 'medium', false, { enabled: true, effort: 'medium' }],
    ['qwen3.8-flash', 'none', false, { enabled: false }],
    ['qwen3.8-flash', 'max', false, {}],
    ['qwen3.8-flash', 'none', true, {}],
  ] as const)(
    'projects persisted %s selection %s with mandatory=%s',
    (modelId, selection, mandatory, expected) => {
      // 【補足】永続化された選択を状態オブジェクトへ変換する。未対応の段階（max）や、
      // 思考必須時の 'none' は無効な選択として捨てられ、空の状態（＝既定）になる。
      expect(
        resolvePersistedReasoningConfigState(modelId, selection, mandatory),
      ).toEqual({ ...expected, thinkingMandatory: mandatory });
    },
  );

  it.each([
    'qwen3.5-plus',
    'qwen3.6-plus',
    'qwen3.6-flash',
    'qwen3.7-plus',
    'qwen3.7-max',
  ])('registers toggle-only reasoning for %s', (modelId) => {
    // 【補足】qwen3.5〜3.7 系は思考 ON/OFF だけ（toggleOnly）として登録されている。
    expect(getModelConfiguration(modelId)).toEqual({
      reasoning: {
        thinking: true,
        toggleOnly: true,
      },
    });
  });

  it.each([
    undefined,
    'qwen3.8-max-preview',
    'qwen3.8-max-latest',
    'qwen3.8-max-2026-08-12',
    'vendor/qwen3.8-max',
    'qwen3.7-plus-latest',
    'vendor/qwen3.7-plus',
    'QWEN3.7-PLUS',
    'qwen3-max-2026-01-23',
    'qwen3-coder-plus',
    'qwen3-coder-next',
  ])('does not broaden the manifest to %s', (modelId) => {
    // 【補足】組み込み表は完全一致（qwen3.8/qwen3.7 系は大文字小文字も区別）で、接尾辞・ベンダー接頭辞付きの
    // 名前や別系列には広げない。誤った能力を適用しないための境界テスト。
    expect(getModelConfiguration(modelId)).toBeUndefined();
  });

  it('preserves reasoning siblings when returning to the model default', () => {
    // 【補足】'default' に戻すときは effort だけを消し、budget_tokens などの兄弟設定は残す。
    // live と rebuildable（モデル再構築時に使う設定）の両方に同じ変更が入ることも確認する。
    const live = {
      reasoning: { effort: 'high' as const, budget_tokens: 42_000 },
    };
    const rebuildable = {
      reasoning: { effort: 'high' as const, budget_tokens: 42_000 },
    };
    const config = {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({
        getGenerationConfig: () => rebuildable,
      }),
    } as unknown as Config;

    applyReasoningSelection(config, 'default');

    expect(live.reasoning).toEqual({ budget_tokens: 42_000 });
    expect(rebuildable.reasoning).toEqual({ budget_tokens: 42_000 });
  });

  it('restores configured reasoning siblings after thinking is turned off', () => {
    // 【補足】'none'（reasoning: false で兄弟設定も消える）にした後で 'default' に戻すと、
    // 第 3 引数で渡された設定ファイル上の既定値（budget_tokens）が復元される。
    const live: Partial<ContentGeneratorConfig> = {
      reasoning: { effort: 'max', budget_tokens: 42_000 },
    };
    const rebuildable = { ...live };
    const config = {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({
        getGenerationConfig: () => rebuildable,
      }),
    } as unknown as Config;

    applyReasoningSelection(config, 'none');
    applyReasoningSelection(config, 'default', { budget_tokens: 42_000 });

    expect(live.reasoning).toEqual({ budget_tokens: 42_000 });
    expect(rebuildable.reasoning).toEqual({ budget_tokens: 42_000 });
  });

  it('resets to a configured default-off state instead of enabling thinking', () => {
    // 【補足】設定上の既定が OFF（false）なら、'default' へのリセットで思考を有効化せず false に戻す。
    const live: Partial<ContentGeneratorConfig> = {
      reasoning: { effort: 'max' },
    };
    const config = {
      getContentGeneratorConfig: () => live,
    } as unknown as Config;

    applyReasoningSelection(config, 'default', false);

    expect(live.reasoning).toBe(false);
  });
});

// 【補足】getGptReasoningOverrideState(): GPT 系で、ユーザーが samplingParams / extra_body に生の推論
// パラメータ（reasoning_effort, reasoning）を直接書いている場合、それが実際に送られる推論状態を報告する。
// 戻り値の blocksTierChange: true は「生の上書きがあるので UI からの段階変更は効かない」ことを示す。
// 上書きが無い・解釈できない場合は undefined。
describe('GPT raw reasoning reporting', () => {
  it.each([
    [{ model: 'custom-model', extra_body: { reasoning: false } }, undefined],
    [{ reasoning: false, extra_body: { reasoning: false } }, undefined],
    [
      { extra_body: { reasoning: false } },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      { extra_body: { reasoning: null } },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      { model: 'gpt-5.4', extra_body: { reasoning: { effort: 'high' } } },
      { enabled: false, useDefaultEffort: true },
    ],
    [
      { extra_body: { reasoning: { effort: 'high' } } },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      { extra_body: { reasoning: false, reasoning_effort: 'none' } },
      { enabled: false, useDefaultEffort: true },
    ],
    [
      { extra_body: { reasoning_effort: 'high' } },
      { enabled: true, effort: 'high', useDefaultEffort: false },
    ],
    [
      { samplingParams: { reasoning_effort: 'high' } },
      { enabled: true, effort: 'high', useDefaultEffort: false },
    ],
    [
      {
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: 'low' },
      },
      { enabled: true, effort: 'low', useDefaultEffort: false },
    ],
    [
      {
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: null },
      },
      undefined,
    ],
    [
      { model: 'gpt-6-astra', extra_body: { reasoning_effort: 'none' } },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      {
        model: 'gpt-5.5',
        thinkingMandatory: true,
        extra_body: { reasoning_effort: 'none' },
      },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        extra_body: { reasoning_effort: 'high' },
      },
      undefined,
    ],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'high' },
      },
      { enabled: true, effort: 'high', useDefaultEffort: false },
    ],
    [
      {
        model: 'gpt-5.4',
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: 'low' },
      },
      { enabled: true, effort: 'low', useDefaultEffort: false },
    ],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'none' },
      },
      { enabled: false, useDefaultEffort: true },
    ],
    [
      {
        model: 'gpt-6-astra',
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'none' },
      },
      { enabled: true, useDefaultEffort: true },
    ],
    [
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: '' },
      },
      undefined,
    ],
  ] as const)(
    'reports effective raw precedence for %j',
    (overrides, expected) => {
      // 【補足】基準は gpt-5.5 + OpenAI 公式 + reasoning.effort=xhigh。各行の上書きを重ねて、
      // 優先順位（extra_body > samplingParams、null/空文字は「上書きを外す」扱い、思考必須モデルでは
      // 'none' が無効化にならない、OpenRouter では extra_body のフラットな reasoning_effort は送られない 等）
      // を確認する。
      expect(
        getGptReasoningOverrideState({
          model: 'gpt-5.5',
          baseUrl: 'https://api.openai.com/v1',
          reasoning: { effort: 'xhigh' },
          ...overrides,
        } as ContentGeneratorConfig),
      ).toEqual(expected ? { ...expected, blocksTierChange: true } : undefined);
    },
  );

  it.each(['samplingParams', 'extra_body'] as const)(
    'projects OpenRouter nested overrides from %s',
    (layer) => {
      // 【補足】OpenRouter では入れ子の reasoning オブジェクト（enabled / effort / max_tokens）が
      // フラットな reasoning_effort より優先される。samplingParams・extra_body どちらの層でも
      // 同じ規則で解釈されることを、モデル（既定 ON の gpt-5.5、既定 OFF の gpt-5.4）ごとに確認する。
      for (const [model, reasoning, expected] of [
        ['gpt-5.5', null, { enabled: true, useDefaultEffort: true }],
        ['gpt-5.5', false, { enabled: false, useDefaultEffort: true }],
        [
          'gpt-5.5',
          { enabled: false },
          { enabled: false, useDefaultEffort: true },
        ],
        [
          'gpt-5.5',
          { effort: 'none' },
          { enabled: false, useDefaultEffort: true },
        ],
        ['gpt-5.5', {}, { enabled: true, useDefaultEffort: true }],
        [
          'gpt-5.4',
          { enabled: true },
          { enabled: true, useDefaultEffort: true },
        ],
        [
          'gpt-5.4',
          { max_tokens: 1024 },
          { enabled: true, useDefaultEffort: true },
        ],
        [
          'gpt-5.4',
          { effort: 'high' },
          { enabled: true, effort: 'high', useDefaultEffort: false },
        ],
        ['gpt-5.4', {}, { enabled: false, useDefaultEffort: true }],
      ] as const) {
        expect(
          getGptReasoningOverrideState({
            model,
            baseUrl: 'https://openrouter.ai/api/v1',
            reasoning: { effort: 'xhigh' },
            [layer]: { reasoning, reasoning_effort: 'none' },
          } as ContentGeneratorConfig),
        ).toEqual({ ...expected, blocksTierChange: true });
      }
    },
  );

  it('allows configured capability injection past an OpenRouter sampling flat override', () => {
    // 【補足】reasoning_effort を disableField とする能力が設定で宣言されていれば、UI の選択を注入できるので
    // samplingParams のフラットな上書きは「段階変更をブロックする」扱いにしない（undefined）。
    expect(
      getGptReasoningOverrideState(
        {
          model: 'gpt-5.5',
          baseUrl: 'https://openrouter.ai/api/v1',
          reasoning: { effort: 'high' },
          samplingParams: { reasoning_effort: 'low' },
        } as ContentGeneratorConfig,
        {
          thinking: true,
          disableField: 'reasoning_effort',
          efforts: ['low', 'high'],
        } as ModelReasoningConfiguration,
      ),
    ).toBeUndefined();
  });
});

// `/effort` and a workflow agent's per-call effort share one tier rule (core's
// reasoningEffortsForCapability); these pin it at the `/effort` read site.
// `/effort` コマンドとワークフローエージェントの呼び出しごとの effort は、同じ段階規則
// （core の reasoningEffortsForCapability）を共有している。ここではそれを `/effort` の読み取り箇所で固定する。
// 【補足】getReasoningEffortsForConfig() は ui/commands/effort-command.ts から呼ばれる。
describe('getReasoningEffortsForConfig', () => {
  // 【補足】指定した推論能力宣言（reasoning）を解決済みモデル設定として返す Config を作るヘルパー。
  // modelId / authType を変えて、組み込み表やプロトコル別の能力の適用を試す。
  const configWith = (
    reasoning: unknown,
    modelId = 'custom-model',
    authType = 'openai',
  ) =>
    ({
      getModel: () => modelId,
      getAuthType: () => authType,
      getContentGeneratorConfig: () => ({
        model: modelId,
        authType,
        baseUrl: 'https://example.com',
      }),
      getResolvedModelConfig: () => ({ capabilities: { reasoning } }),
    }) as unknown as Config;

  it('offers nothing for a toggle-only model', () => {
    // 【補足】ON/OFF だけのモデルでは /effort に出す段階は無い（空配列）。
    expect(
      getReasoningEffortsForConfig(
        configWith({
          thinking: true,
          toggleOnly: true,
          disableField: 'enable_thinking',
        }),
      ),
    ).toEqual([]);
  });

  it('offers exactly the declared tiers', () => {
    // 【補足】宣言された段階をそのまま提示する。
    expect(
      getReasoningEffortsForConfig(
        configWith({
          thinking: true,
          disableField: 'reasoning_effort',
          efforts: ['low', 'high'],
        }),
      ),
    ).toEqual(['low', 'high']);
  });

  it('offers every tier for a model that declares none', () => {
    // 【補足】宣言も組み込み表も無い未知のモデルでは全段階（REASONING_EFFORT_TIERS）を提示する。
    expect(getReasoningEffortsForConfig(configWith(undefined))).toEqual(
      REASONING_EFFORT_TIERS,
    );
  });

  // The built-in tables are the only tier source for these models, so skipping
  // them offered the whole ladder and let `/effort` persist a tier the wire
  // then re-tiered (#17411).
  // これらのモデルの段階情報源は組み込み表だけなので、それを飛ばすと全段階を提示してしまい、
  // `/effort` が保存した段階を送信時に別の段階へ付け替える事態になっていた（#17411）。
  it.each([
    { modelId: 'gpt-5-pro', tiers: ['high'] },
    { modelId: 'gpt-5.1', tiers: ['low', 'medium', 'high'] },
    { modelId: 'qwen3.8-max', tiers: ['low', 'medium', 'xhigh'] },
    { modelId: 'qwen4-max', tiers: ['low', 'high', 'xhigh'] },
  ])(
    'offers the built-in tiers for $modelId with no declaration',
    ({ modelId, tiers }) => {
      expect(
        getReasoningEffortsForConfig(configWith(undefined, modelId)),
      ).toEqual(tiers);
    },
  );

  it('offers nothing for a toggle-only manifest model with no declaration', () => {
    // 【補足】組み込み表で toggle-only のモデル（qwen3.7-max）も段階なし。
    expect(
      getReasoningEffortsForConfig(configWith(undefined, 'qwen3.7-max')),
    ).toEqual([]);
  });

  it('offers only the native Gemini 4 tiers on a Gemini route', () => {
    // 【補足】Gemini / Vertex AI 認証のルートでは Gemini 4 固有の段階（argon-high は high まで）を使う。
    expect(
      getReasoningEffortsForConfig(
        configWith(undefined, 'gemini-4-neon', 'gemini'),
      ),
    ).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(
      getReasoningEffortsForConfig(
        configWith(undefined, 'gemini-4-neon', 'vertex-ai'),
      ),
    ).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(
      getReasoningEffortsForConfig(
        configWith(undefined, 'gemini-4-hydrogen', 'gemini'),
      ),
    ).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(
      getReasoningEffortsForConfig(
        configWith(undefined, 'gemini-4-argon-high', 'gemini'),
      ),
    ).toEqual(['low', 'medium', 'high']);
  });

  it('does not apply Gemini protocol capabilities to an OpenAI route', () => {
    // 【補足】同じモデル名でも OpenAI 互換ルートでは Gemini 固有の能力を適用しない（全段階）。
    expect(
      getReasoningEffortsForConfig(configWith(undefined, 'gemini-4-neon')),
    ).toEqual(REASONING_EFFORT_TIERS);
  });
});

// 【補足】外部（ユーザー設定・ゲートウェイ）で宣言された推論能力を使う場合のテスト群。
// declaration は「社内ゲートウェイ上の別名モデル（company-alias）」に付けた OpenAI effort 型の宣言。
describe('external reasoning controls', () => {
  const declaration = {
    profile: 'openai-effort',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  } as const;
  const generation = {
    model: 'company-alias',
    authType: 'openai',
    baseUrl: 'https://gateway.example/v1',
  } as ContentGeneratorConfig;

  it.each([undefined, 'openai-reasoning'] as const)(
    'previews a saved enabled-only GPT preference with profile %s',
    (profile) => {
      // 【補足】既定で思考 OFF の gpt-5.4 は通常 'none' と表示されるが、保存済みの設定（モデル設定の好み）が
      // enabled: true だけを持つ場合は既定段階 medium で ON として表示する。
      const gpt = { ...generation, model: 'gpt-5.4' };
      const reasoning = resolveReasoningCapabilities(
        gpt,
        profile ? { profile } : undefined,
      );
      expect(
        buildModelReasoningRoutePreview(gpt, reasoning, undefined)?.[0]
          .currentValue,
      ).toBe('none');
      expect(
        buildModelReasoningRoutePreview(gpt, reasoning, undefined, false, {
          enabled: true,
        })?.[0].currentValue,
      ).toBe('medium');
    },
  );

  it('previews the built-in Gemini 4 ladder without persisting its default', () => {
    // 【補足】Gemini 4 の組み込み段階（neon は xhigh まで、argon は high まで、既定 high）をプレビューするが、
    // その既定値を generation.reasoning に書き込まない（表示のための解決が設定を汚さない）こと。
    const geminiGeneration: ContentGeneratorConfig = {
      model: 'gemini-4-neon',
      authType: AuthType.USE_GEMINI,
      baseUrl: 'https://proxy.example.test',
    };
    const resolved = resolveReasoningForModel(undefined, geminiGeneration);
    expect(
      buildModelReasoningRoutePreview(
        geminiGeneration,
        resolved,
        undefined,
      )?.[0],
    ).toMatchObject({
      currentValue: 'high',
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
        { value: 'xhigh' },
      ],
    });
    expect(geminiGeneration.reasoning).toBeUndefined();

    const argonGeneration: ContentGeneratorConfig = {
      ...geminiGeneration,
      model: 'gemini-4-argon',
    };
    const argonResolved = resolveReasoningForModel(undefined, argonGeneration);
    expect(
      buildModelReasoningRoutePreview(
        argonGeneration,
        argonResolved,
        undefined,
      )?.[0],
    ).toMatchObject({
      currentValue: 'high',
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
      ],
    });
  });

  it('shows concrete defaults without persisting them as a selection', () => {
    // 【補足】宣言の既定値 medium を表示には出すが、generation.reasoning は undefined のまま（選択として
    // 保存しない）。段階を制限した宣言（low/high）では、保存値 medium は high に丸めて表示する。
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => generation,
      getResolvedModelConfig: () => ({
        capabilities: { reasoning: declaration },
      }),
    } as unknown as Config;
    const reasoning = resolveReasoningForModel(config, generation);
    expect(getConfiguredModelReasoning(config)).toEqual(reasoning);
    expect(
      buildModelReasoningRoutePreview(generation, reasoning, undefined)?.[0],
    ).toMatchObject({
      currentValue: 'medium',
      options: [
        { value: 'none' },
        { value: 'low' },
        { value: 'medium' },
        { value: 'high' },
      ],
    });
    expect(getReasoningForDisplay(config, generation)).toEqual({
      effort: 'medium',
    });
    expect(generation.reasoning).toBeUndefined();
    const limited = resolveReasoningCapabilities(generation, {
      ...declaration,
      efforts: ['low', 'high'],
      defaultEffort: 'low',
    });
    expect(
      buildModelReasoningRoutePreview(generation, limited, 'medium')?.[0]
        .currentValue,
    ).toBe('high');
  });

  it('uses the captured exact route while live settings change', () => {
    // 【補足】セッション開始時に取り込んだ reasoningSnapshot と reasoningRouteBaseUrl から能力を引き、
    // ライブのモデルレジストリ（getResolvedModelConfig）は読まない（読めば例外になるよう仕込んである）。
    // ルートの baseUrl 指定に応じて、registryBaseUrl が一致するエントリ（既定 high）が選ばれることも確認する。
    const active = {
      ...generation,
      reasoningRouteBaseUrl: null,
      reasoningSnapshot: [
        {
          id: generation.model,
          authType: generation.authType!,
          baseUrl: generation.baseUrl,
          reasoning: declaration,
        },
        {
          id: generation.model,
          authType: generation.authType!,
          baseUrl: generation.baseUrl,
          registryBaseUrl: generation.baseUrl,
          reasoning: { ...declaration, defaultEffort: 'high' as const },
        },
      ],
    };
    const config = {
      getModel: () => generation.model,
      getContentGeneratorConfig: () => active,
      getResolvedModelConfig: () => {
        throw new Error('must not read live registry');
      },
    } as unknown as Config;
    expect(getReasoningForDisplay(config, active)).toEqual({
      effort: 'medium',
    });
    expect(
      getReasoningForDisplay(config, {
        ...active,
        reasoningRouteBaseUrl: generation.baseUrl,
      }),
    ).toEqual({ effort: 'high' });
  });

  it.each(['openai-effort', 'openai-reasoning'] as const)(
    'projects canonical raw overrides for %s aliases',
    (profile) => {
      // 【補足】別名モデルでも、宣言の profile に応じた正準形の生パラメータ（openai-effort なら
      // reasoning_effort、openai-reasoning なら reasoning.effort）は「ユーザーの明示的な上書き」として
      // 認識・保持され（clearReasoningRequestOverrides で消えない）、表示に反映されること。
      // reasoning: false が併記されれば 'none' 表示になる。
      const reasoning = resolveReasoningCapabilities(generation, {
        ...declaration,
        profile,
      });
      expect(
        getGptReasoningOverrideState(
          {
            ...generation,
            baseUrl: 'https://openrouter.ai/api/v1',
            extra_body: { reasoning: { enabled: false } },
          },
          reasoning,
        )?.enabled,
      ).toBe(false);
      const extra_body =
        profile === 'openai-effort'
          ? { reasoning_effort: 'high' }
          : { reasoning: { effort: 'high' } };
      const raw = {
        ...generation,
        extra_body,
        reasoningSnapshot: [
          {
            id: generation.model,
            authType: generation.authType!,
            baseUrl: generation.baseUrl,
            reasoning: { ...declaration, profile },
          },
        ],
      };
      clearReasoningRequestOverrides(raw);
      expect(raw.extra_body).toEqual(extra_body);
      expect(
        buildModelReasoningRoutePreview(
          { ...generation, extra_body },
          reasoning,
          undefined,
        )?.[0].currentValue,
      ).toBe('high');
      expect(
        buildModelReasoningRoutePreview(
          { ...generation, extra_body, reasoning: false },
          reasoning,
          undefined,
        )?.[0].currentValue,
      ).toBe('none');
    },
  );
});
