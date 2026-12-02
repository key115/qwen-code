/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AuthType,
  type ContentGeneratorConfig,
  type ContentGenerator,
} from './contentGenerator.js';
import { BaseLlmClient } from './baseLlmClient.js';
import { LlmClient, SendMessageType } from './client.js';
import { buildAgentContentGeneratorConfig } from '../models/content-generator-config.js';
import { Config } from '../config/config.js';
import {
  captureReasoningSnapshot,
  getEffectiveReasoning,
  resolveReasoningCapabilities,
  validateReasoningCapabilities,
  resolveReasoningForModel,
} from './reasoning-overrides.js';
import type { AvailableModel } from '../models/types.js';
import { QWENCLOUD_MAAS_HOSTS } from './dashscope-source-config.js';

// 【補足】このファイルの役割: reasoning-overrides.ts（モデルごとの推論 reasoning / thinking 能力の解決）のユニットテスト。
// 「推論能力」とは、どの形式（profile。例: 'openai-effort' なら reasoning_effort パラメータ）で、どの段階
// （efforts: low / medium / high / xhigh / max）を、既定でどれ（defaultEffort）にして送るか、無効化できるか（canDisable）等の情報。
// settings の `capabilities.reasoning` 宣言と、組み込みの知識（DeepSeek / Kimi K3 / GPT / Claude / DashScope 等）を合成して決まる。
// テストは大きく 2 部構成:
// 1. 'reasoning declarations': resolveReasoningCapabilities() / getEffectiveReasoning() による宣言と組み込み知識の合成・
//    不正な宣言の拒否・ホスト名による判定（偽装ホストの拒否を含む）
// 2. 'prompt reasoning snapshots': 設定変更をすぐ反映せず「ステージ → ユーザーのプロンプト受付時に採用」する
//    スナップショット方式（config.ts の stageReasoningOverrides / applyReasoningOverrides）と、ルート単位の参照
// 本体は config.ts（設定の検証・スナップショット）、openaiContentGenerator/pipeline.ts・anthropicContentGenerator.ts
// （リクエスト整形）、packages/cli/src/acp-integration/model-configuration.ts（UI 表示）などから使われる。

// 【補足】テスト共通のルート（どのモデル名を、どの認証方式・どの API ホストへ送るか）。
const route: ContentGeneratorConfig = {
  model: 'alias',
  authType: AuthType.USE_OPENAI,
  baseUrl: 'https://one.example/v1',
};
// 【補足】settings に書く推論宣言の例。`as const` で各値をリテラル型に固定し、型チェックを通している。
const declaration = {
  profile: 'openai-effort' as const,
  efforts: ['low', 'medium', 'high'] as const,
  defaultEffort: 'medium' as const,
};
// 【補足】利用可能モデル一覧（AvailableModel）の 1 行を作るヘルパー。既定段階だけを変えたものを簡単に作れる。
// registryBaseUrl はモデルレジストリ上で登録されたエンドポイント（ルートの識別に使われる）。
const model = (
  id = 'alias',
  defaultEffort: 'low' | 'medium' | 'high' = 'medium',
): AvailableModel => ({
  id,
  label: id,
  authType: AuthType.USE_OPENAI,
  baseUrl: route.baseUrl,
  registryBaseUrl: route.baseUrl,
  capabilities: { reasoning: { ...declaration, defaultEffort } },
});

// 【補足】推論スナップショットを持つ最小限の Config と生成設定（generation）を組み立てるヘルパー。
// - Object.create(Config.prototype) でコンストラクタを通さずに Config のインスタンスを作り、本物のメソッド
//   （stageReasoningOverrides 等）を使えるようにしたうえで、必要な依存だけを Object.assign で差し込む
// - marker は reasoningRouteBaseUrl（主モデルがどの registryBaseUrl の行を使うか。null は「registryBaseUrl 未指定の行」）
// `marker: string | null = route.baseUrl!` の `!` は undefined でないことを型チェッカーに伝える非 null アサーション。
function snapshotConfig(
  rows: AvailableModel[],
  marker: string | null = route.baseUrl!,
) {
  const generation = {
    ...route,
    apiKey: 'dummy',
    reasoningRouteBaseUrl: marker,
    reasoningSnapshot: captureReasoningSnapshot(rows),
  };
  const config = Object.create(Config.prototype) as Config;
  Object.assign(config, {
    reasoningSnapshot: generation.reasoningSnapshot,
    getAllConfiguredModels: () => rows,
    getContentGeneratorConfig: () => generation,
    getModel: () => route.model,
    getFastModel: () => undefined,
    getModelsConfig: () => ({
      getResolvedModel: (_auth: string, id: string) => ({
        ...rows.find((row) => row.id === id),
        generationConfig: {},
      }),
    }),
    notifyModelChangeListeners: vi.fn(),
    debugLogger: { error: vi.fn() },
  });
  return { config, generation };
}

describe('reasoning declarations', () => {
  // 【補足】samplingParams / extra_body の model 上書き（実際に送るモデル名 = deepseek-v4-pro）に基づいて
  // DeepSeek の能力（段階 high / max）を推定し、'xhigh' のような DeepSeek に無い段階を 'max' に読み替えること。
  // thinkingMandatory（思考必須）が付いていても canDisable は未設定のまま。
  // `[source]: {...}` は計算されたプロパティ名（変数の値をキー名にする構文）。
  it.each(['samplingParams', 'extra_body'] as const)(
    'resolves DeepSeek capabilities and aliases against %s.model',
    (source) => {
      const generation: ContentGeneratorConfig = {
        model: 'deepseek-v4.1-flash-1017',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        thinkingMandatory: true,
        reasoning: { effort: 'xhigh' },
        [source]: { model: 'deepseek-v4-pro' },
      };
      const resolved = resolveReasoningForModel(undefined, generation);
      expect(resolved).toMatchObject({ efforts: ['high', 'max'] });
      expect(resolved?.canDisable).toBeUndefined();
      expect(getEffectiveReasoning(generation, resolved)).toEqual({
        effort: 'max',
      });
    },
  );

  // 【補足】上書き先のモデル（'target'）の宣言を使う際、主モデル用のルート目印（reasoningRouteBaseUrl）を
  // 引き継がず、現在の baseUrl に一致する行（既定段階 'high'）を選ぶこと。
  it('uses the final static model declaration without inheriting the configured route marker', () => {
    const { generation } = snapshotConfig(
      [
        model('alias', 'low'),
        {
          ...model('target', 'low'),
          registryBaseUrl: 'https://original.example/v1',
        },
        model('target', 'high'),
      ],
      'https://original.example/v1',
    );
    Object.assign(generation, {
      samplingParams: { model: 'alias' },
      extra_body: { model: 'target' },
      thinkingMandatory: true,
    });
    const resolved = resolveReasoningForModel(
      undefined,
      generation,
      generation.model,
      true,
    );
    expect(resolved).toMatchObject({ defaultEffort: 'high' });
    expect(resolved?.canDisable).toBeUndefined();
  });

  it.each([
    AuthType.USE_OPENAI_RESPONSES,
    AuthType.USE_ANTHROPIC,
    AuthType.USE_GEMINI,
    // 【補足】OpenAI Responses / Anthropic / Gemini 認証では、samplingParams / extra_body の model 上書きは
    // Chat Completions 専用の機能なので適用せず、設定上のモデル名 'configured' でレジストリを引くこと。
  ])('does not apply Chat Completions model overrides to %s', (authType) => {
    const getResolvedModelConfig = vi.fn();
    resolveReasoningForModel(
      { getResolvedModelConfig },
      {
        model: 'configured',
        authType,
        baseUrl: route.baseUrl,
        samplingParams: { model: 'sampling' },
        extra_body: { model: 'extra' },
      },
    );
    expect(getResolvedModelConfig).toHaveBeenCalledWith(
      authType,
      'configured',
      route.baseUrl,
    );
  });

  // 【補足】OpenAI 互換 / Qwen OAuth では、呼び出しごとのモデル名（'per-call'）よりも extra_body の上書き
  // （'extra'）が最終的な送信モデルとなり、その名前でレジストリを引くこと。
  it.each([AuthType.USE_OPENAI, AuthType.QWEN_OAUTH])(
    'resolves the final Chat Completions model for %s',
    (authType) => {
      const getResolvedModelConfig = vi.fn();
      resolveReasoningForModel(
        { getResolvedModelConfig },
        {
          model: 'configured',
          authType,
          samplingParams: { model: 'sampling' },
          extra_body: { model: 'extra' },
        },
        'per-call',
      );
      expect(getResolvedModelConfig).toHaveBeenCalledWith(
        authType,
        'extra',
        undefined,
      );
    },
  );

  // 【補足】既知の DeepSeek ルートでは、宣言が無いときだけ組み込みの DeepSeek 能力（deepseek-openai）を推定すること。
  // 完全な宣言があれば宣言が優先され（無効化フィールドだけ組み込みから補う）、
  // 旧形式（thinking: true + 段階）の宣言はそのまま、段階の無い不完全な旧形式は undefined。
  it('infers known DeepSeek routes only when no capability is declared', () => {
    const target = {
      ...route,
      model: 'deepseek-v4.1-flash-1017',
      baseUrl:
        'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    };
    expect(resolveReasoningCapabilities(target, undefined)).toMatchObject({
      profile: 'deepseek-openai',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      disableField: 'enable_thinking',
    });
    expect(resolveReasoningCapabilities(target, declaration)).toMatchObject({
      ...declaration,
      disableField: 'reasoning_effort',
    });
    const legacy = {
      thinking: true,
      efforts: ['high', 'max'],
      defaultEffort: 'max',
      disableField: 'enable_thinking',
    };
    expect(resolveReasoningCapabilities(target, legacy)).toEqual(legacy);
    expect(
      resolveReasoningCapabilities(target, { thinking: true }),
    ).toBeUndefined();
  });

  it.each([
    'kimi-k3',
    'kimi-k3.1-pro',
    'k3.1-pro',
    'k3.1-pro-highspeed',
    'k3.1-pro-high-speed',
    'kimi-k3-20261231',
    'moonshot/kimi-k3-1-pro-highspeed',
    'kimi-k3-256k',
    'k3-256k',
    'KIMI-K3-256K',
    'moonshot/kimi-k3-256k:latest',
    // 【補足】上は Kimi K3 系とみなすモデル名の綴り（接頭辞・日付・大文字・タグ違いを含む）。
    // プリセット未登録の独自 OpenAI 互換ルートでも、K3 の能力（段階 low/high/max、既定 max、無効化不可）を推定し、
    // 'xhigh' は 'max' に読み替えること。
  ])('infers Kimi K3 capabilities for custom OpenAI route %s', (modelId) => {
    const target = { ...route, model: modelId };
    const resolved = resolveReasoningCapabilities(target, undefined);
    expect(resolved).toMatchObject({
      profile: 'openai-effort',
      thinking: true,
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'max',
      canDisable: false,
      disableField: 'reasoning_effort',
    });
    expect(
      getEffectiveReasoning(
        { ...target, reasoning: { effort: 'xhigh' } },
        resolved,
      ),
    ).toEqual({ effort: 'max' });
  });

  it.each([
    { ...route, model: 'kimi-k2.7-code' },
    { ...route, model: 'k3x' },
    { ...route, model: 'kimi-k3x' },
    { ...route, model: 'k3-instruct-nothink' },
    { ...route, model: 'kimi-k3-highspeed' },
    { ...route, model: 'kimi-k3.1-pro-instruct-nothink' },
    { ...route, model: 'k3-256k-instruct-nothink' },
    { ...route, model: 'kimi-k3-20261231-instruct-nothink' },
    {
      ...route,
      model: 'kimi-k3.1-pro',
      authType: AuthType.USE_ANTHROPIC,
    },
    {
      ...route,
      model: 'kimi-k3.1-pro',
      authType: AuthType.USE_OPENAI_RESPONSES,
    },
    // 【補足】K3 と紛らわしい名前（k3x、K2 系）、思考しない派生（-instruct-nothink）、
    // 'kimi-k3-highspeed'（K3 規則の対象外【推測】）や、OpenAI Chat Completions 以外の認証方式では推定しないこと。
  ])('does not infer Kimi K3 capabilities for %j', (target) => {
    expect(resolveReasoningCapabilities(target, undefined)).toBeUndefined();
  });

  // 【補足】既定段階だけの部分的な宣言なら、残り（profile・段階・無効化不可）は K3 の組み込み能力を継承すること。
  it('inherits Kimi K3 wire behavior in a partial declaration', () => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'kimi-k3.1-pro' },
        { defaultEffort: 'high' },
      ),
    ).toMatchObject({
      profile: 'openai-effort',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      canDisable: false,
      disableField: 'reasoning_effort',
    });
  });

  it.each([
    ['medium', 'high'],
    ['xhigh', 'max'],
  ] as const)(
    // 【補足】宣言した既定段階が K3 の段階（low/high/max）に無ければ、近い段階へ丸めること（medium → high、xhigh → max）。
    'clamps a declared Kimi K3 default %s onto the inherited ladder as %s',
    (defaultEffort, expected) => {
      expect(
        resolveReasoningCapabilities(
          { ...route, model: 'kimi-k3.1-pro' },
          { defaultEffort },
        ),
      ).toMatchObject({
        profile: 'openai-effort',
        efforts: ['low', 'high', 'max'],
        defaultEffort: expected,
        canDisable: false,
      });
    },
  );

  // 【補足】一方 Kimi 以外（GPT）では、継承した段階に無い既定段階の宣言は丸めずに不正として undefined にすること。
  it('rejects a non-Kimi declared default outside the inherited ladder', () => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'gpt-5.4' },
        { defaultEffort: 'max' },
      ),
    ).toBeUndefined();
  });

  it.each([
    'https://openrouter.ai/api/v1',
    'https://openrouter.ai./api/v1',
    'https://llm.openrouter.ai./api/v1',
    // 【補足】OpenRouter のホスト（末尾ドット付きの完全修飾名やサブドメインを含む）経由なら、
    // ネストした reasoning オブジェクトで送る 'openai-reasoning' プロファイルを使うこと。
  ])('uses the OpenRouter reasoning profile for %s', (baseUrl) => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'moonshotai/kimi-k3', baseUrl },
        undefined,
      ),
    ).toMatchObject({
      profile: 'openai-reasoning',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'max',
    });
  });

  // 【補足】独自ルートで profile まで含む完全な宣言をした場合は宣言が絶対で、組み込みの「無効化不可」を
  // 継承しない（canDisable 未設定）ので、reasoning: false で無効化できること。
  it('keeps a complete custom Kimi K3 declaration authoritative', () => {
    const target = { ...route, model: 'kimi-k3.1-pro' };
    const resolved = resolveReasoningCapabilities(target, {
      profile: 'openai-effort',
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
    });
    expect(resolved).toMatchObject({ defaultEffort: 'high' });
    expect(resolved?.canDisable).toBeUndefined();
    expect(
      getEffectiveReasoning({ ...target, reasoning: false }, resolved),
    ).toBe(false);
  });

  // 【補足】profile 以外を完全に宣言した場合も profile だけは推定して補い、無効化は可能なままであること。
  it('derives the profile for a complete custom Kimi K3 opt-out', () => {
    const target = { ...route, model: 'kimi-k3.1-pro' };
    const resolved = resolveReasoningCapabilities(target, {
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'low',
    });
    expect(resolved).toMatchObject({
      profile: 'openai-effort',
      defaultEffort: 'low',
    });
    expect(resolved?.canDisable).toBeUndefined();
    expect(
      getEffectiveReasoning({ ...target, reasoning: false }, resolved),
    ).toBe(false);
  });

  // 【補足】思考必須（canDisable: false）を保つのは、出荷済みプリセットの Moonshot 公式ルート（api.moonshot.cn）だけで、
  // 独自ルートで完全に宣言した場合には適用しないこと。
  it('keeps mandatory thinking on the shipped Moonshot K3 route only', () => {
    const override = {
      profile: 'openai-effort' as const,
      efforts: ['low', 'high', 'max'] as const,
      defaultEffort: 'low' as const,
    };
    const shipped = resolveReasoningCapabilities(
      {
        ...route,
        model: 'kimi-k3',
        baseUrl: 'https://api.moonshot.cn/v1',
      },
      override,
    );
    const custom = resolveReasoningCapabilities(
      { ...route, model: 'kimi-k3' },
      override,
    );
    expect(shipped?.canDisable).toBe(false);
    expect(custom?.canDisable).toBeUndefined();
  });

  it.each(['dashscope-thinking', 'qwen-chat-template'] as const)(
    // 【補足】オン/オフのみのプロファイル（dashscope-thinking / qwen-chat-template）を宣言すれば toggleOnly になり、
    // 無効化も可能であること。
    'keeps a complete custom Kimi K3 %s declaration authoritative',
    (profile) => {
      const target = { ...route, model: 'kimi-k3.1-pro' };
      const resolved = resolveReasoningCapabilities(target, { profile });
      expect(resolved).toMatchObject({ profile, toggleOnly: true });
      expect(resolved?.canDisable).toBeUndefined();
      expect(
        getEffectiveReasoning({ ...target, reasoning: false }, resolved),
      ).toBe(false);
    },
  );

  it.each([
    ['https://api.deepseek.com/v1', 'deepseek-flash', 'low', 'low'],
    ['https://api.deepseek.com/v1', 'deepseek-flash', 'xhigh', 'high'],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'deepseek-v4.1-flash-1017',
      'xhigh',
      'high',
    ],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'deepseek-v4-flash',
      'low',
      'high',
    ],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'deepseek-v4-pro',
      'xhigh',
      'max',
    ],
  ] as const)(
    // 【補足】[baseUrl, モデル, 指定段階, 期待段階]。既知の DeepSeek ルートでは、汎用の丸め込みの前に
    // DeepSeek 固有の段階正規化（例: 公式 API の 'xhigh' → 'high'、DashScope の v4-pro では 'xhigh' → 'max'）を行うこと。
    // あわせて reasoning: false は無効、未指定は既定 'high' になることも確認する。
    'normalizes %s / %s / %s before generic clamping',
    (baseUrl, model, effort, expected) => {
      const target = { ...route, baseUrl, model, reasoning: { effort } };
      const resolved = resolveReasoningCapabilities(target, undefined);
      expect(getEffectiveReasoning(target, resolved)).toEqual({
        effort: expected,
      });
      expect(
        getEffectiveReasoning({ ...target, reasoning: false }, resolved),
      ).toBe(false);
      expect(
        getEffectiveReasoning({ ...target, reasoning: undefined }, resolved),
      ).toEqual({ effort: 'high' });
    },
  );

  // 【補足】ユーザーが deepseek-openai プロファイルを段階まで宣言していれば、組み込みの段階読み替えより宣言が優先され、
  // 宣言した 'xhigh' がそのまま使われること。旧形式の宣言でも宣言の段階（'max'）に丸められる。
  it('keeps a DeepSeek profile declaration ahead of native alias mapping', () => {
    const target = {
      ...route,
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      reasoning: { effort: 'xhigh' as const },
    };
    const resolved = resolveReasoningCapabilities(target, {
      profile: 'deepseek-openai',
      efforts: ['medium', 'xhigh'],
      defaultEffort: 'medium',
    });
    expect(getEffectiveReasoning(target, resolved)).toEqual({
      effort: 'xhigh',
    });
    expect(
      getEffectiveReasoning({ ...target, reasoning: undefined }, resolved),
    ).toEqual({ effort: 'medium' });
    const legacy = resolveReasoningCapabilities(target, {
      thinking: true,
      efforts: ['low', 'max'],
      defaultEffort: 'max',
      disableField: 'thinking',
    });
    expect(getEffectiveReasoning(target, legacy)).toEqual({ effort: 'max' });
  });

  // 【補足】既知モデルの既定段階だけを宣言で上書きできること。これはあくまで「既定値」であり、
  // ユーザーの選択（route.reasoning）としては保存されず、明示選択（high）や無効化（false）が優先される。
  it('overrides a known default without persisting a user choice', () => {
    const resolved = resolveReasoningCapabilities(
      {
        ...route,
        model: 'qwen3.8-max',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      },
      { defaultEffort: 'medium' },
    );
    expect(resolved).toMatchObject({
      profile: 'dashscope-effort',
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'medium',
    });
    expect(getEffectiveReasoning(route, resolved)).toEqual({
      effort: 'medium',
    });
    expect(route.reasoning).toBeUndefined();
    expect(
      getEffectiveReasoning({ reasoning: { effort: 'high' } }, resolved),
    ).toEqual({ effort: 'high' });
    expect(getEffectiveReasoning({ reasoning: false }, resolved)).toBe(false);
  });

  // 【補足】GPT-5 のように思考が必須の既知モデルでは、宣言で形式を変えても「無効化不可」を継承し、
  // reasoning: false を指定しても既定段階で有効のままになること。
  it('inherits mandatory thinking while changing a known model format', () => {
    const capability = resolveReasoningCapabilities(
      { ...route, model: 'gpt-5' },
      declaration,
    );
    expect(capability?.canDisable).toBe(false);
    expect(getEffectiveReasoning({ reasoning: false }, capability)).toEqual({
      effort: 'medium',
    });
  });

  // 【補足】既定で推論オフの既知モデル（gpt-5.2）は、段階だけを宣言しても既定はオフのままで、
  // defaultEffort を明示したときに初めて既定で有効になること。
  it('inherits default-off until an explicit default is supplied', () => {
    const known = { ...route, model: 'gpt-5.2' };
    const override = { efforts: ['low', 'medium', 'high'] };
    expect(
      getEffectiveReasoning({}, resolveReasoningCapabilities(known, override)),
    ).toBe(false);
    expect(
      getEffectiveReasoning(
        {},
        resolveReasoningCapabilities(known, {
          ...override,
          defaultEffort: 'medium',
        }),
      ),
    ).toEqual({ effort: 'medium' });
  });

  // 【補足】宣言も組み込み知識も無いルートでは undefined を返し、getEffectiveReasoning() は設定の reasoning を
  // そのまま（同じオブジェクト参照で）返すこと（旧来の budget_tokens 付き指定などを壊さない）。
  it('preserves undeclared and malformed legacy inputs', () => {
    expect(resolveReasoningCapabilities(route, undefined)).toBeUndefined();
    expect(
      resolveReasoningCapabilities(route, { thinking: true }),
    ).toBeUndefined();
    const reasoning = { effort: 'high' as const, budget_tokens: 5000 };
    expect(getEffectiveReasoning({ reasoning })).toBe(reasoning);
  });

  it.each([
    {},
    { defaultEffort: 'medium' },
    { ...declaration, profile: 'unknown' },
    { ...declaration, efforts: [] },
    { ...declaration, efforts: 'medium' },
    { ...declaration, defaultEffort: null },
    { ...declaration, efforts: ['low', 'low'] },
    { ...declaration, defaultEffort: 'max' },
    { ...declaration, profile: 'gemini' },
    { profile: 'dashscope-thinking', defaultEffort: 'medium' },
    // 【補足】上は不正な宣言の例（空・段階なし・未知の profile・空/文字列/重複の段階・null の既定・
    // 段階に無い既定・OpenAI ルートでの gemini profile・オン/オフ専用 profile に段階指定）。
    // 寛容版 resolveReasoningCapabilities() は undefined を返し、厳格版 validateReasoningCapabilities() は
    // 'capabilities.reasoning' を含むメッセージで例外を投げること（config.ts が設定読み込み時にユーザーへ警告する）。
  ])('rejects an invalid declaration %j', (value) => {
    expect(resolveReasoningCapabilities(route, value)).toBeUndefined();
    expect(() => validateReasoningCapabilities(route, value)).toThrow(
      'capabilities.reasoning',
    );
  });

  // 【補足】gemini プロファイルでは 'xhigh' までは受け付けるが 'max' は不正とすること（Gemini の思考設定に対応段階が無いため【推測】）。
  it('accepts xhigh but rejects max in an explicit gemini profile declaration', () => {
    const geminiRoute = {
      ...route,
      authType: AuthType.USE_GEMINI,
      model: 'company-gemini-alias',
    };
    expect(
      validateReasoningCapabilities(geminiRoute, {
        profile: 'gemini',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
      }),
    ).toMatchObject({
      profile: 'gemini',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      disableField: 'thinking',
    });
    expect(() =>
      validateReasoningCapabilities(geminiRoute, {
        profile: 'gemini',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      }),
    ).toThrow('capabilities.reasoning');
  });

  // 【補足】段階の一覧だけを置き換えた場合、継承した既定段階（medium）が新しい一覧に無ければ近い段階（high）へ丸めること。
  it('clamps an inherited default when replacing the tier set', () => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'gpt-5.5' },
        { efforts: ['low', 'high'] },
      ),
    ).toMatchObject({ defaultEffort: 'high' });
  });

  it.each([
    'claude-opus-4-6',
    'us.anthropic.claude-opus-4-6-v1:0',
    'anthropic.claude-opus-4.6',
    // 【補足】Bedrock / Vertex 形式の名前を含む Claude Opus 4.6 では、Anthropic のネイティブ段階
    // （anthropic-adaptive、low/medium/high/max）を継承すること。
  ])('inherits native Claude tiers for %s', (model) => {
    expect(
      resolveReasoningCapabilities(
        {
          ...route,
          model,
          authType: AuthType.USE_ANTHROPIC,
        },
        { defaultEffort: 'medium' },
      ),
    ).toMatchObject({
      profile: 'anthropic-adaptive',
      efforts: ['low', 'medium', 'high', 'max'],
      defaultEffort: 'medium',
    });
  });

  it.each([
    ['qwen3.5-plus', 'https://coding.dashscope.aliyuncs.com/v1'],
    ['qwen3-max-2026-01-23', 'https://coding.dashscope.aliyuncs.com/v1'],
    ['kimi-k2.5', 'https://coding.dashscope.aliyuncs.com/v1'],
    ['kimi-k2.6', 'https://api.moonshot.ai/v1'],
    [
      'qwen3.6-flash',
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    ],
    [
      'glm-5.2',
      'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    ],
    // 【補足】プロバイダープリセットでオン/オフのみ（toggleOnly）と登録されたモデルは、canDisable だけの宣言なら
    // プリセットの無効化フィールド（Moonshot は 'thinking'、DashScope 系は 'enable_thinking'）を継承し、
    // 段階を持たないので defaultEffort を宣言すると不正（undefined）になること。
  ])('inherits %s toggle capabilities from its provider', (model, baseUrl) => {
    const target = { ...route, model, baseUrl };
    expect(
      resolveReasoningCapabilities(target, { canDisable: false }),
    ).toMatchObject({
      disableField: baseUrl.includes('moonshot')
        ? 'thinking'
        : 'enable_thinking',
      toggleOnly: true,
      canDisable: false,
    });
    expect(
      resolveReasoningCapabilities(target, { defaultEffort: 'medium' }),
    ).toBeUndefined();
  });

  it('inherits the selected provider policy for the same model', () => {
    // kimi-k2.5 is a Token Plan preset model only; on the Standard endpoint
    // the same override has no provider declaration to extend.
    //
    // 日本語
    // kimi-k2.5 は Token Plan のプリセットにだけ存在するモデル。Standard エンドポイントでは、
    // 同じ上書きを指定しても拡張すべきプロバイダー側の宣言が無い。
    const target = { ...route, model: 'kimi-k2.5' };
    const input = { canDisable: false };
    expect(
      resolveReasoningCapabilities(
        {
          ...target,
          baseUrl:
            'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        },
        input,
      ),
    ).toMatchObject({ toggleOnly: true, canDisable: false });
    expect(
      resolveReasoningCapabilities(
        {
          ...target,
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        },
        input,
      ),
    ).toBeUndefined();
  });

  it.each(['openai/gpt-5.4', 'openai/gpt-5.4:batch'])(
    // 【補足】OpenRouter 経由の GPT（':batch' タグ付きを含む）では、ネストした reasoning 形式のプロファイルを推定すること。
    'infers nested reasoning for %s',
    (model) => {
      expect(
        resolveReasoningCapabilities(
          {
            ...route,
            model,
            baseUrl: 'https://openrouter.ai/api/v1',
          },
          { defaultEffort: 'medium' },
        ),
      ).toMatchObject({ profile: 'openai-reasoning', defaultEffort: 'medium' });
    },
  );

  // 【補足】パスに 'dashscope.aliyuncs.com' を含むだけの別ホスト（evil.example）を DashScope とみなさないこと。
  // URL を文字列検索ではなくホスト名で判定していることの確認（偽装ホストへの対策）。
  it('ignores misleading Qwen hosts during inference', () => {
    expect(
      resolveReasoningCapabilities(
        {
          ...route,
          model: 'qwen3.8-max',
          baseUrl: 'https://evil.example/dashscope.aliyuncs.com',
        },
        { defaultEffort: 'medium' },
      ),
    ).toBeUndefined();
  });

  it.each([
    [
      'maas.qianwenaiapi.com',
      'https://maas.qianwenaiapi.com/compatible-mode/v1',
    ],
    [
      'maas.qwencloudapi.com',
      'https://maas.qwencloudapi.com/compatible-mode/v1',
    ],
    [
      'token-plan.maas.qianwenaiapi.com',
      'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    ],
    [
      'token-plan.maas.qwencloudapi.com',
      'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    ],
  ])(
    'inherits DashScope capabilities for QwenCloud host %s',
    (_host, baseUrl) => {
      // The declaration must omit `thinking` and `profile`: either one returns
      // from validateReasoningDeclaration before `route.baseUrl` is parsed, so
      // the host regex is never reached. qwen3.8-max carries disableField
      // 'reasoning_effort' in both presets, leaving the host match as the only
      // thing selecting 'dashscope-effort' over 'qwen-chat-template'.
      //
      // 日本語
      // 宣言には `thinking` と `profile` を含めてはならない: どちらかがあると、`route.baseUrl` を解析する前に
      // validateReasoningDeclaration から戻ってしまい、ホストの正規表現に到達しない。qwen3.8-max は両方のプリセットで
      // disableField 'reasoning_effort' を持つので、'qwen-chat-template' ではなく 'dashscope-effort' を選ぶ
      // 決め手はホストの一致だけになる。
      const resolved = resolveReasoningCapabilities(
        { ...route, model: 'qwen3.8-max', baseUrl },
        { canDisable: false },
      );
      expect(resolved).toBeDefined();
      expect(resolved).toMatchObject({ profile: 'dashscope-effort' });
    },
  );

  // Same derived-from-the-leaf shape as the telemetry pin: the gate must keep
  // admitting every host the attribution leaf owns, including its
  // `token-plan.` form, without restating the literals here (#15107).
  //
  // 日本語
  // テレメトリ側の固定テストと同じく、定義元（leaf）から導出する形: この判定は、帰属判定の定義元が持つ
  // すべてのホスト（`token-plan.` 付きの形を含む）を、ここでリテラルを書き直すことなく受け入れ続けなければならない（#15107）。
  // 【補足】flatMap で各ホストとその 'token-plan.' 版を 1 つの配列に展開している。
  it.each(QWENCLOUD_MAAS_HOSTS.flatMap((host) => [host, `token-plan.${host}`]))(
    'admits QwenCloud host %s as a DashScope endpoint',
    (host) => {
      const resolved = resolveReasoningCapabilities(
        {
          ...route,
          model: 'qwen3.8-max',
          baseUrl: `https://${host}/compatible-mode/v1`,
        },
        { canDisable: false },
      );
      expect(resolved).toMatchObject({ profile: 'dashscope-effort' });
    },
  );

  // A lookalike host matches no preset, so resolution returns at the
  // `!inherited && !gpt && !claude && !input.profile` guard before parsing
  // `route.baseUrl`: these pin "unregistered host resolves to nothing", while
  // the positive cases above are what pin the anchored regex.
  //
  // 日本語
  // 似た名前の偽装ホストはどのプリセットにも一致しないので、解決処理は `route.baseUrl` を解析する前に
  // `!inherited && !gpt && !claude && !input.profile` のガードで戻る。つまりこれらが固定するのは
  // 「未登録のホストは何にも解決されない」ことであり、先頭・末尾を固定した（anchored）正規表現を固定しているのは上の肯定側のケースである。
  it.each([
    [
      'maas.qianwenaiapi.com.evil.com',
      'https://maas.qianwenaiapi.com.evil.com/compatible-mode/v1',
    ],
    [
      'maas.qwencloudapi.com.evil.com',
      'https://maas.qwencloudapi.com.evil.com/compatible-mode/v1',
    ],
    [
      'notmaas.qianwenaiapi.com',
      'https://notmaas.qianwenaiapi.com/compatible-mode/v1',
    ],
    [
      'notmaas.qwencloudapi.com',
      'https://notmaas.qwencloudapi.com/compatible-mode/v1',
    ],
  ])('rejects lookalike QwenCloud host %s', (_host, baseUrl) => {
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'qwen3.8-max', baseUrl },
        { defaultEffort: 'medium' },
      ),
    ).toBeUndefined();
  });
});

// 【補足】推論設定のスナップショット方式の検証。設定ファイルの変更（ホットリロード）は
// stageReasoningOverrides() で「次のスナップショット」として準備（ステージ）され、ユーザーの主プロンプトが
// 受け付けられたとき applyReasoningOverrides() で採用される。実行中のターンやサブエージェントが
// 途中で設定を変えられないよう、生成設定は採用時点のスナップショット（凍結済み）を持ち続ける。
describe('prompt reasoning snapshots', () => {
  // 【補足】1. 既定段階 high をステージ → 2. 不正なエントリ（null）を含む別のステージでも、対応する行が無いモデルは
  // 前回ステージした値を保持 → 3. 採用すると high。その後、能力を書かないエントリをステージして採用すると宣言は消えること。
  // `as unknown as Parameters<...>[0]` は、型として不正な値をあえて渡すための二重キャスト。
  it('retains staged reasoning across unmatched route edits and tolerates malformed entries', () => {
    const { config, generation } = snapshotConfig([model()]);
    config.stageReasoningOverrides({ openai: [model('alias', 'high')] });
    config.stageReasoningOverrides({ openai: [null] } as unknown as Parameters<
      Config['stageReasoningOverrides']
    >[0]);
    config.applyReasoningOverrides();
    expect(resolveReasoningForModel(config, generation)).toMatchObject({
      defaultEffort: 'high',
    });
    config.stageReasoningOverrides({
      openai: [{ id: 'alias', baseUrl: route.baseUrl }],
    });
    config.applyReasoningOverrides();
    expect(resolveReasoningForModel(config, generation)).toBeUndefined();
  });

  // 【補足】BaseLlmClient がモデル別にキャッシュする生成設定（サイドモデル用）について:
  // - 採用前に取得した設定（first）は古いスナップショット（low）を持ち続ける
  // - 採用後に取得した設定（second）は新しいスナップショット（high）を共有する
  // - 変化の無い再採用は false を返し、キャッシュ済みの生成器（contentGenerator）が再利用される
  it('refreshes cached side-model views only on adoption while existing views retain their table', async () => {
    const { config, generation } = snapshotConfig([
      model(),
      model('child', 'low'),
    ]);
    const client = new BaseLlmClient({} as ContentGenerator, config);
    Object.assign(config, { baseLlmClient: client });
    const first = await client.resolveForModel('child', { failClosed: true });
    config.stageReasoningOverrides({ openai: [model('child', 'high')] });
    config.applyReasoningOverrides();
    const second = await client.resolveForModel('child', { failClosed: true });
    expect(
      resolveReasoningForModel(config, first.contentGeneratorConfig),
    ).toMatchObject({ defaultEffort: 'low' });
    expect(second.contentGeneratorConfig.reasoningSnapshot).toBe(
      generation.reasoningSnapshot,
    );
    expect(
      resolveReasoningForModel(config, second.contentGeneratorConfig),
    ).toMatchObject({ defaultEffort: 'high' });
    expect(config.applyReasoningOverrides()).toBe(false);
    expect(
      (await client.resolveForModel('child', { failClosed: true }))
        .contentGenerator,
    ).toBe(second.contentGenerator);
  });

  it.each([
    [false, false, 'high'],
    [true, false, 'medium'],
    [false, true, 'medium'],
  ] as const)(
    // 【補足】[並行サイドクエリか, ターン開始が拒否されるか, 期待する既定段階]。
    // LlmClient.sendMessageStream() がステージ済みの設定を採用するのは「主たるユーザープロンプト」が受け付けられたときだけで、
    // 並行サイドクエリや、ターン開始が拒否された（assertCanStartTurn が例外）場合は採用しない（medium のまま）こと。
    // 採用判定より後の処理に進ませないため、goalSignal の getter でも例外を投げてストリームを中断させている【推測】。
    'owns promotion only for a primary user prompt (concurrent=%s)',
    async (isConcurrentSideQuery, refused, expected) => {
      const { config, generation } = snapshotConfig([model()]);
      config.stageReasoningOverrides({ openai: [model('alias', 'high')] });
      const cutoff = new Error('post-admission cutoff');
      Object.assign(config, {
        assertCanStartTurn: () => {
          if (refused) throw cutoff;
        },
        getTelemetryIncludeSensitiveSpanAttributes: () => false,
      });
      const client = Object.create(LlmClient.prototype) as LlmClient;
      Object.assign(client, { config });
      const stream = client.sendMessageStream(
        'probe',
        new AbortController().signal,
        'probe',
        {
          type: SendMessageType.UserQuery,
          isConcurrentSideQuery,
          get goalSignal(): never {
            throw cutoff;
          },
        },
      );
      await expect(stream.next()).rejects.toBe(cutoff);
      expect(resolveReasoningForModel(config, generation)).toMatchObject({
        defaultEffort: expected,
      });
    },
  );

  it.each([undefined, route.baseUrl])(
    // 【補足】主モデルが registryBaseUrl 未指定の暗黙ルート（目印 null）を使っている場合、
    // buildAgentContentGeneratorConfig()（サブエージェント用の生成設定作成）で作った子の設定も目印 null を引き継ぎ、
    // 同じ行（low）を参照すること。エンドポイントの指定が無い場合と同一の場合の両方で確認する。
    'preserves the inherited implicit route with endpoint %s',
    (baseUrl) => {
      const { config } = snapshotConfig(
        [
          { ...model('alias', 'low'), registryBaseUrl: undefined },
          model('alias', 'high'),
        ],
        null,
      );
      const child = buildAgentContentGeneratorConfig(config, undefined, {
        baseUrl,
        authType: AuthType.USE_OPENAI,
      });
      expect(child.reasoningRouteBaseUrl).toBeNull();
      expect(resolveReasoningForModel(config, child)).toMatchObject({
        defaultEffort: 'low',
      });
    },
  );

  // 【補足】起動時の設定に不正な宣言を持つモデルがあっても、そのモデルだけが宣言なし（undefined）になり、
  // 他の正常なモデルの宣言は失われないこと。
  it('degrades invalid initial declarations without losing healthy routes', () => {
    const invalid = model('invalid');
    invalid.capabilities = { reasoning: { ...declaration, efforts: ['low'] } };
    const config = Object.create(Config.prototype) as Config;
    Object.assign(config, { getAllConfiguredModels: () => [invalid, model()] });
    const generation = {
      ...route,
      reasoningSnapshot: config.getReasoningSnapshot(),
    };
    expect(
      resolveReasoningForModel(config, generation, 'invalid'),
    ).toBeUndefined();
    expect(resolveReasoningForModel(config, generation)).toMatchObject({
      defaultEffort: 'medium',
    });
  });

  // 【補足】extra_body に reasoning_effort を直接書いた上書きの検出（getReasoningEffortOverride）でも、
  // 採用済みスナップショットの能力を使い、現在のレジストリ（getResolvedModelConfig）は読まないこと。
  it('uses the captured capability for existing DashScope override controls', () => {
    const config = Object.create(Config.prototype) as Config;
    const generation = {
      ...route,
      model: 'qwen3.8-max',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      reasoningRouteBaseUrl: route.baseUrl,
      extra_body: { reasoning_effort: 'high' },
      reasoningSnapshot: captureReasoningSnapshot([model('qwen3.8-max')]),
    };
    Object.assign(config, {
      getContentGeneratorConfig: () => generation,
      getReasoningEffort: () => undefined,
      getResolvedModelConfig: () => {
        throw new Error('must not read live reasoning');
      },
    });
    expect(config.getReasoningEffortOverride()).toEqual({
      source: 'extra_body',
      field: 'reasoning_effort',
    });
  });

  // 【補足】スナップショットの性質を確認する:
  // - 取得後に元のモデル一覧を書き換えても影響を受けない（不変、Object.isFrozen で凍結を確認）
  // - baseUrl ごとに正確に行を選び、該当行の無いエンドポイントや子モデルでは undefined
  // - スナップショットがあればレジストリ（getResolvedModelConfig）へは決して問い合わせない
  it('is immutable, exact-route scoped, and never falls through to a changed registry', () => {
    const models = [
      model(),
      {
        ...model('alias', 'high'),
        baseUrl: 'https://two.example/v1',
        registryBaseUrl: 'https://two.example/v1',
      },
    ];
    const snapshot = captureReasoningSnapshot(models);
    expect(
      resolveReasoningForModel(
        undefined,
        {
          ...route,
          model: 'parent',
          thinkingMandatory: true,
          reasoningSnapshot: snapshot,
        },
        'alias',
      )?.canDisable,
    ).toBeUndefined();
    models[0]!.capabilities = {
      reasoning: { ...declaration, defaultEffort: 'low' },
    };
    const getResolvedModelConfig = vi.fn();
    const config = { getResolvedModelConfig };
    expect(
      resolveReasoningForModel(config, {
        ...route,
        reasoningSnapshot: snapshot,
      }),
    ).toMatchObject({ defaultEffort: 'medium' });
    expect(
      resolveReasoningForModel(config, {
        ...route,
        baseUrl: 'https://two.example/v1',
        reasoningSnapshot: snapshot,
      }),
    ).toMatchObject({ defaultEffort: 'high' });
    expect(
      resolveReasoningForModel(config, {
        ...route,
        baseUrl: 'https://third.example/v1',
        reasoningSnapshot: snapshot,
      }),
    ).toBeUndefined();
    expect(
      resolveReasoningForModel(
        config,
        { ...route, reasoningSnapshot: snapshot },
        'missing-child',
      ),
    ).toBeUndefined();
    expect(getResolvedModelConfig).not.toHaveBeenCalled();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot[0]!.reasoning!.efforts)).toBe(true);
  });

  // 【補足】同じエンドポイントを共有する「暗黙の行（registryBaseUrl 未指定）」と「明示の行」を、
  // 目印 reasoningRouteBaseUrl（null か URL か）で区別すること。
  it('distinguishes implicit and explicit entries sharing the default endpoint', () => {
    const snapshot = captureReasoningSnapshot([
      { ...model('alias', 'low'), registryBaseUrl: undefined },
      model('alias', 'high'),
    ]);
    expect(
      resolveReasoningForModel(undefined, {
        ...route,
        reasoningSnapshot: snapshot,
        reasoningRouteBaseUrl: null,
      }),
    ).toMatchObject({ defaultEffort: 'low' });
    expect(
      resolveReasoningForModel(undefined, {
        ...route,
        reasoningSnapshot: snapshot,
        reasoningRouteBaseUrl: route.baseUrl,
      }),
    ).toMatchObject({ defaultEffort: 'high' });
  });

  // 【補足】モデル一覧が何度変わっても、採用（applyReasoningOverrides）までは元のスナップショット（medium）のまま。
  // 採用時には最新の一覧（high）を取り込み、一方で以前に作った子の設定は自分のスナップショット（low）を保持すること。
  it('adopts the latest table only at admission and retains a child table', () => {
    let models = [model(), model('child', 'low')];
    const generation = {
      ...route,
      reasoningSnapshot: captureReasoningSnapshot(models),
    };
    const child = { ...generation, model: 'child' };
    const config = Object.create(Config.prototype) as Config;
    Object.assign(config, {
      reasoningSnapshot: generation.reasoningSnapshot,
      getAllConfiguredModels: () => models,
      getContentGeneratorConfig: () => generation,
      notifyModelChangeListeners: vi.fn(),
      debugLogger: { error: vi.fn() },
    });
    models = [model('alias', 'low'), model('child', 'medium')];
    models = [model('alias', 'high'), model('child', 'high')];
    expect(resolveReasoningForModel(config, generation)).toMatchObject({
      defaultEffort: 'medium',
    });
    expect(config.applyReasoningOverrides()).toBe(true);
    expect(resolveReasoningForModel(config, generation)).toMatchObject({
      defaultEffort: 'high',
    });
    expect(resolveReasoningForModel(config, child)).toMatchObject({
      defaultEffort: 'low',
    });
  });
  it.each([false, true, 'unknown'])(
    // 【補足】有効な更新（high）を観測した後に不正な設定が来た場合、不正な方は console.warn で警告して捨て、
    // 直前の有効な更新を保持すること。不正な宣言が「現在のモデル自身」にある場合と、使われていない暗黙ルートの
    // 子モデルにある場合（段階の矛盾・未知の形）の 3 通りで確認する。
    'retains a valid observed update after invalid input (inactive implicit route: %s)',
    (inactive) => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let models = [model('alias', 'low')];
      const generation = {
        ...route,
        reasoningSnapshot: captureReasoningSnapshot(models),
      };
      const config = Object.create(Config.prototype) as Config;
      Object.assign(config, {
        reasoningSnapshot: generation.reasoningSnapshot,
        getAllConfiguredModels: () => models,
        getContentGeneratorConfig: () => generation,
        modelsConfig: { reloadModelProvidersConfig: vi.fn() },
        notifyModelChangeListeners: vi.fn(),
        debugLogger: { error: vi.fn() },
      });
      models = [model('alias', 'high')];
      config.reloadModelProvidersConfig();
      if (inactive) {
        models.push({
          ...model('child'),
          registryBaseUrl: undefined,
          capabilities: {
            reasoning:
              inactive === 'unknown'
                ? { defaultEffort: 'medium' }
                : { efforts: ['low'], defaultEffort: 'high' },
          },
        });
      } else {
        models[0]!.capabilities = {
          reasoning: {
            ...declaration,
            efforts: ['low'],
            defaultEffort: 'high',
          },
        };
      }
      config.reloadModelProvidersConfig();
      expect(resolveReasoningForModel(config, generation)).toMatchObject({
        defaultEffort: 'low',
      });
      expect(config.applyReasoningOverrides()).toBe(true);
      expect(resolveReasoningForModel(config, generation)).toMatchObject({
        defaultEffort: 'high',
      });
      expect(
        config.getContentGeneratorConfig()?.reasoningSnapshot,
      ).toHaveLength(1);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('capabilities.reasoning'),
      );
      warning.mockRestore();
    },
  );
});

// 【補足】Qwen サブスクリプション認証のルートは宣言が無くても既定 medium・enable_thinking で無効化する能力を持ち
// （同じ設定でも OpenAI 認証なら undefined）、明示的な Chat Completions 用の宣言があればそれに従うこと。
it('defaults subscription routes to medium and honors explicit Chat declarations', () => {
  const subscriptionRoute = {
    model: 'future-served-model',
    authType: AuthType.QWEN_SUBSCRIPTION,
    baseUrl: 'https://api.qwen.ai/v1',
  };
  expect(
    resolveReasoningCapabilities(subscriptionRoute, undefined),
  ).toMatchObject({ defaultEffort: 'medium', disableField: 'enable_thinking' });
  expect(
    resolveReasoningCapabilities(
      { ...subscriptionRoute, authType: AuthType.USE_OPENAI },
      undefined,
    ),
  ).toBeUndefined();
  expect(
    resolveReasoningCapabilities(subscriptionRoute, declaration),
  ).toMatchObject({
    profile: 'openai-effort',
    defaultEffort: 'medium',
  });
});
