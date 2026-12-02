/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ContentGeneratorConfig } from './contentGenerator.js';
import {
  applyDeepSeekReasoningEffort,
  getBuiltinDeepSeekReasoning,
  getDeepSeekReasoningState,
  isDeepSeekEstablishedHost,
  normalizeDeepSeekReasoningEffort,
} from './deepseek-reasoning.js';
import { getEffectiveReasoning } from './reasoning-overrides.js';
import { AuthType } from '../utils/auth-type.js';

// 【補足】このファイルの役割: deepseek-reasoning.ts（DeepSeek V4 系モデルの推論 thinking / reasoning effort の
// 組み込みルール）のユニットテスト。接続先（DeepSeek 公式 / Alibaba Cloud MaaS・DashScope / サードパーティ
// ゲートウェイ）ごとに、受け付ける effort の段階・thinking 無効化フィールド名・effort の写像が
// 正しく決まること、そしてホスト名偽装で誤判定しないことを検証する。
// 本体の主な呼び出し元: reasoning-overrides.ts、openaiContentGenerator/provider/default.ts・deepseek.ts、
// openaiContentGenerator/pipeline.ts、config/config.ts。

// 【補足】共通フィクスチャ: official=DeepSeek 公式、maas=Alibaba Cloud MaaS のエンドポイント。
// config は OpenAI 互換認証 + 新しい Flash モデル + 公式 URL の基準設定で、各テストでスプレッド構文
// `{ ...config, baseUrl }` により一部だけ上書きして使う（Java の Builder で一部の値だけ変えるイメージ）。

const official = 'https://api.deepseek.com/v1';
const maas =
  'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
const config: ContentGeneratorConfig = {
  model: 'deepseek-v4.1-flash-1017',
  authType: AuthType.USE_OPENAI,
  baseUrl: official,
};

describe('built-in DeepSeek reasoning', () => {
  // 【補足】Flash モデルの推論能力（low/high/max、既定 high）が各種エンドポイントで得られることと、
  // thinking 無効化フィールドが公式（api.deepseek.com とサブドメイン）では 'thinking'、それ以外
  // （MaaS / DashScope / 内部プロキシ / PAI-EAS / 任意の vLLM）では 'enable_thinking' になることを確認する。
  it.each([
    [official, 'thinking'],
    ['https://us.api.deepseek.com/v1', 'thinking'],
    [maas, 'enable_thinking'],
    [
      'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
      'enable_thinking',
    ],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'enable_thinking'],
    [
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      'enable_thinking',
    ],
    ['https://dashscope-us.aliyuncs.com/compatible-mode/v1', 'enable_thinking'],
    ['https://model-proxy.alibaba-inc.com/v1', 'enable_thinking'],
    ['https://model-proxy.aliyun-inc.com/v1', 'enable_thinking'],
    ['https://model-proxy.alicloudapi.com/v1', 'enable_thinking'],
    [
      'https://gateway.cn-shanghai.pai-eas.aliyuncs.com/api/predict/demo/v1',
      'enable_thinking',
    ],
    ['https://my-vllm.example.com:8000/v1', 'enable_thinking'],
    [
      'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1',
      'enable_thinking',
    ],
  ])('uses the Flash contract on %s', (baseUrl, disableField) => {
    expect(getBuiltinDeepSeekReasoning({ ...config, baseUrl })).toEqual({
      profile: 'deepseek-openai',
      thinking: true,
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      disableField,
    });
  });

  // 【補足】baseUrl が無い・解析できない場合は送信形式を推測できないので undefined（能力なし）になる。
  it.each([undefined, 'invalid-url'])(
    'does not infer a wire contract without a parseable baseUrl (%s)',
    (baseUrl) => {
      expect(
        getBuiltinDeepSeekReasoning({ ...config, baseUrl }),
      ).toBeUndefined();
    },
  );

  // 【補足】モデル ID が V4 プレフィックスでない 'deepseek-flash' の場合は、ホスト名ホワイトリストでのみ
  // 認識される。そのため、サフィックス偽装（*.evil.example）・類似ドメイン・未登録の DashScope サブドメイン・
  // パスにホスト名を含む URL などでは能力を推測しないことを確認する（なりすましホストへの誤適用防止）。
  it.each([
    'https://api.deepseek.com.evil.example/v1',
    'https://maas.aliyuncs.com.evil.example/v1',
    'https://notmaas.aliyuncs.com/v1',
    'https://vllm.example.com/v1',
    'https://coding.dashscope.aliyuncs.com/v1',
    'https://coding-intl.dashscope.aliyuncs.com/v1',
    'https://unknown.dashscope.aliyuncs.com/compatible-mode/v1',
    'https://model-proxy.alibaba-inc.com.evil.example/v1',
    'https://model-proxy.aliyun-inc.com.evil.example/v1',
    'https://model-proxy.alicloudapi.com.evil.example/v1',
    'https://notalibaba-inc.com/v1',
    'https://evil.example/model-proxy.alibaba-inc.com/v1',
  ])('does not infer a host-gated contract on %s', (baseUrl) => {
    expect(
      getBuiltinDeepSeekReasoning({
        ...config,
        model: 'deepseek-flash',
        baseUrl,
      }),
    ).toBeUndefined();
  });

  // 【補足】V4 系モデルはどのホストでも MaaS 方式として認識されるが、公式に似せたホスト名でも
  // 「公式」の取り決め（disableField='thinking'）は与えず 'enable_thinking' になることを確認する。
  it('does not grant the official contract to lookalike DeepSeek hostnames', () => {
    expect(
      getBuiltinDeepSeekReasoning({
        ...config,
        baseUrl: 'https://api.deepseek.com.evil.example/v1',
      }),
    ).toMatchObject({ disableField: 'enable_thinking' });
  });

  // 【補足】既知の Flash 別名がすべて認識されること。
  it.each(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4.1-flash'])(
    'recognizes Flash alias %s',
    (model) => {
      expect(getBuiltinDeepSeekReasoning({ ...config, model })).toBeDefined();
    },
  );

  // 【補足】サードパーティのゲートウェイ（gateway.example.com）では、モデル ID が `deepseek-v4` で
  // 始まる（大文字小文字は無視）ものだけを DeepSeek として扱うことを確認する。
  // 'company-deepseek-v4.1-flash' のように途中に含むだけのものや、旧 'deepseek-flash' / 'deepseek-r1' は対象外。
  it.each([
    ['deepseek-v4.1-flash', true],
    ['deepseek-v4.1-flash-1017', true],
    ['DEEPSEEK-V4.1-FLASH', true],
    ['DeepSeek-V4-Pro', true],
    ['deepseek-v4-pro', true],
    ['deepseek-v4-pro-0813', true],
    ['deepseek-v4-flash', true],
    ['deepseek-v4-flash-0731', true],
    ['deepseek-v4.1-flash-custom', true],
    ['deepseek-flash', false],
    ['deepseek-r1', false],
    ['company-deepseek-v4.1-flash', false],
  ])(
    'limits third-party inference to the DeepSeek-V4 prefix: %s',
    (model, supported) => {
      expect(
        getBuiltinDeepSeekReasoning({
          ...config,
          model,
          baseUrl: 'https://gateway.example.com/v1',
        }) !== undefined,
      ).toBe(supported);
    },
  );

  // 【補足】廃止済みの vision 別名も V4 プレフィックスなので全エンドポイントで認識され、
  // 公式では 'thinking'、MaaS では 'enable_thinking' が無効化フィールドになることを確認する。
  it('recognizes the retired vision alias on every endpoint', () => {
    const model = 'deepseek-v4-flash-vision-exp';
    expect(getBuiltinDeepSeekReasoning({ ...config, model })).toMatchObject({
      efforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
      disableField: 'thinking',
    });
    expect(
      getBuiltinDeepSeekReasoning({ ...config, model, baseUrl: maas }),
    ).toMatchObject({ disableField: 'enable_thinking' });
  });

  // 【補足】未知のモデル（公式エンドポイント上でも）には能力を推測しない。
  it.each(['deepseek-r1', 'company-deepseek-v4.1-flash', 'qwen3.8-max'])(
    'does not infer a contract for unknown model %s',
    (model) => {
      expect(getBuiltinDeepSeekReasoning({ ...config, model })).toBeUndefined();
    },
  );

  // 【補足】Anthropic 互換認証では対象外（undefined）になること、thinkingMandatory（thinking 必須）設定のときは
  // canDisable: false（無効化不可）が付くことを確認する。
  it('requires the OpenAI protocol and carries mandatory thinking', () => {
    expect(
      getBuiltinDeepSeekReasoning({
        ...config,
        authType: AuthType.USE_ANTHROPIC,
      }),
    ).toBeUndefined();
    expect(
      getBuiltinDeepSeekReasoning({ ...config, thinkingMandatory: true }),
    ).toMatchObject({ canDisable: false });
  });

  // 【補足】effort の段階（tiers）がモデル/ホストで異なることを確認する。MaaS 上の旧 ID
  // 'deepseek-v4-pro' / 'deepseek-v4-flash' は high/max のみ、日付付きスナップショット（-0813 / -0731）や
  // 公式・新しい Flash は low/high/max。ゲートウェイ上の 'DeepSeek-V4-Pro' は小文字化されて high/max になる。
  it.each([
    [official, 'deepseek-v4-pro', ['low', 'high', 'max']],
    [maas, 'deepseek-v4-pro', ['high', 'max']],
    [maas, 'deepseek-v4-flash', ['high', 'max']],
    [maas, 'deepseek-v4-pro-0813', ['low', 'high', 'max']],
    [maas, 'deepseek-v4-flash-0731', ['low', 'high', 'max']],
    ['https://gateway.example.com/v1', 'DeepSeek-V4-Pro', ['high', 'max']],
    [
      'https://gateway.example.com/v1',
      'deepseek-v4.1-flash-1017',
      ['low', 'high', 'max'],
    ],
    [
      'https://gateway.example.com/v1',
      'deepseek-v4-pro-0813',
      ['low', 'high', 'max'],
    ],
  ])('recognizes the distinct tiers on %s / %s', (baseUrl, model, efforts) => {
    expect(
      getBuiltinDeepSeekReasoning({ ...config, baseUrl, model }),
    ).toMatchObject({
      efforts,
    });
  });

  it.each([
    [official, 'deepseek-flash', 'low', 'low'],
    [official, 'deepseek-v4-pro', 'xhigh', 'high'],
    [official, 'deepseek-v4-flash-vision-exp', 'low', 'low'],
    [official, 'deepseek-v4-flash-vision-exp', 'xhigh', 'high'],
    [maas, 'deepseek-v4.1-flash-1017', 'xhigh', 'high'],
    [maas, 'deepseek-v4-pro', 'low', 'high'],
    [maas, 'deepseek-v4-pro', 'xhigh', 'max'],
    [maas, 'deepseek-v4-flash', 'low', 'high'],
    [maas, 'deepseek-v4-flash', 'xhigh', 'max'],
    [maas, 'deepseek-v4-pro-0813', 'low', 'low'],
    [maas, 'deepseek-v4-pro-0813', 'xhigh', 'max'],
    [maas, 'deepseek-v4-flash-0731', 'xhigh', 'max'],
    [
      'https://gateway.example.com/v1',
      'deepseek-v4.1-flash-custom',
      'xhigh',
      'high',
    ],
    ['https://gateway.example.com/v1', 'DeepSeek-V4-Pro', 'low', 'high'],
    [
      'https://gateway.example.com/v1',
      'deepseek-v4.1-flash-1017',
      'xhigh',
      'high',
    ],
    [official, 'deepseek-reasoner', 'low', 'high'],
    [official, 'deepseek-reasoner', 'xhigh', 'max'],
    [official, 'deepseek-flash', 'medium', 'high'],
    [official, 'deepseek-flash', 'max', 'max'],
  ])('maps %s / %s / %s to %s', (baseUrl, model, effort, expected) => {
    // 【補足】汎用の effort（low/medium/high/xhigh/max）→ DeepSeek が受け付ける値への写像表。
    // 要点: low は low 非対応なら high へ、medium は常に high、xhigh は公式または新しい Flash 別名なら high、
    // MaaS の旧モデル（pro / v4-flash）なら max へ写像される。
    expect(normalizeDeepSeekReasoningEffort(effort, model, baseUrl)).toBe(
      expected,
    );
  });

  // 【補足】ゲートウェイ上の新しい Flash 別名（接尾辞付き・大文字含む）が安定版 Flash ID と同じく
  // xhigh→high に正規化されることを、3 つの経路（normalizeDeepSeekReasoningEffort /
  // reasoning-overrides.ts の getEffectiveReasoning / 送信本文を書き換える applyDeepSeekReasoningEffort）で
  // 一貫して確認する。対照として、旧 'deepseek-v4-flash' と 'deepseek-v4-pro' は xhigh→max のまま。
  it('normalizes gateway Flash aliases identically to the stable Flash id', () => {
    const gateway = 'https://gateway.example.com/v1';
    for (const model of [
      'deepseek-v4.1-flash-1017',
      'deepseek-v4.1-flash-custom',
      'DEEPSEEK-V4.1-FLASH-ALIAS',
    ]) {
      expect(normalizeDeepSeekReasoningEffort('xhigh', model, gateway)).toBe(
        'high',
      );
      const generation: ContentGeneratorConfig = {
        model,
        authType: AuthType.USE_OPENAI,
        baseUrl: gateway,
        reasoning: { effort: 'xhigh' },
      };
      expect(
        getEffectiveReasoning(
          generation,
          getBuiltinDeepSeekReasoning(generation),
        ),
      ).toEqual({ effort: 'high' });
      expect(
        applyDeepSeekReasoningEffort(
          { model, reasoning: { effort: 'xhigh' } },
          gateway,
        ),
      ).toEqual({ model, reasoning_effort: 'high' });
    }
    expect(
      normalizeDeepSeekReasoningEffort('xhigh', 'deepseek-v4-flash', gateway),
    ).toBe('max');
    expect(
      normalizeDeepSeekReasoningEffort('xhigh', 'deepseek-v4-pro', gateway),
    ).toBe('max');
  });

  // 【補足】isDeepSeekEstablishedHost は「サードパーティのプレフィックス認識を導入する前から認識していた
  // モデル/ホストの組み合わせ」だけ true を返す（後方互換で従来挙動を維持する対象）。
  // 既知 ID × 公式/MaaS、vision 別名 × 公式のみ、内部プロキシ × V4.1 Flash の正確な ID のみが true。
  it('limits the established-route exemption to pre-PR model/host pairs', () => {
    expect(isDeepSeekEstablishedHost(maas, 'deepseek-v4.1-flash-1017')).toBe(
      true,
    );
    expect(isDeepSeekEstablishedHost(maas, 'DEEPSEEK-V4.1-FLASH-1017')).toBe(
      true,
    );
    expect(isDeepSeekEstablishedHost(maas, 'deepseek-v4-pro')).toBe(true);
    expect(isDeepSeekEstablishedHost(maas, 'deepseek-v4.1-flash-custom')).toBe(
      false,
    );
    expect(
      isDeepSeekEstablishedHost(official, 'deepseek-v4.1-flash-custom'),
    ).toBe(false);
    expect(
      isDeepSeekEstablishedHost(official, 'deepseek-v4-flash-vision-exp'),
    ).toBe(true);
    expect(
      isDeepSeekEstablishedHost(maas, 'deepseek-v4-flash-vision-exp'),
    ).toBe(false);
    expect(
      isDeepSeekEstablishedHost(
        'https://model-proxy.alibaba-inc.com/v1',
        'deepseek-v4.1-flash-1017',
      ),
    ).toBe(true);
    expect(
      isDeepSeekEstablishedHost(
        'https://model-proxy.alibaba-inc.com/v1',
        'deepseek-v4.1-flash-custom',
      ),
    ).toBe(false);
    expect(
      isDeepSeekEstablishedHost(
        'https://gateway.example.com/v1',
        'deepseek-v4.1-flash-1017',
      ),
    ).toBe(false);
  });

  // 【補足】ユーザーが profile なしで推論能力を明示宣言（declaration）した場合、新たに認識された
  // ゲートウェイ経路では組み込みの状態算出（getDeepSeekReasoningState）が手を引き undefined を返すこと、
  // 一方 profile: 'deepseek-openai' 付きの宣言や、従来から認識していた MaaS / 公式経路では
  // 状態が算出されることを確認する。宣言側の送信意味（wire semantics）を組み込み規則で上書きしないため。
  it('stands the state normalizer down for a declared third-party route', () => {
    const declaration = {
      thinking: true,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      disableField: 'reasoning_effort',
    } as const;
    const gatewayGeneration: ContentGeneratorConfig = {
      model: 'deepseek-v4-pro',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://gateway.example.com/v1',
    };
    expect(
      getDeepSeekReasoningState(gatewayGeneration, declaration),
    ).toBeUndefined();
    expect(
      getDeepSeekReasoningState(gatewayGeneration, {
        ...declaration,
        profile: 'deepseek-openai',
      }),
    ).toBeDefined();
    expect(
      getDeepSeekReasoningState(
        { ...gatewayGeneration, baseUrl: maas },
        declaration,
      ),
    ).toBeDefined();
    expect(
      getDeepSeekReasoningState(
        { ...gatewayGeneration, baseUrl: official },
        declaration,
      ),
    ).toMatchObject({ enabled: true, effort: 'medium' });
  });

  // 【補足】送信本文の書き換え（applyDeepSeekReasoningEffort）の確認:
  // 1. トップレベル reasoning_effort が既にあれば優先し、入れ子 reasoning.effort は取り除くが
  //    兄弟キー（budget_tokens）は残す。
  // 2. 入れ子だけなら reasoning_effort へ平坦化し、空になった reasoning は削除する。
  // 3. DeepSeek 対象外（旧 'deepseek-flash' × 不明プロキシ）なら入力オブジェクトをそのまま（同一参照で）返す。
  it('flattens static nested effort while preserving flat overrides and siblings', () => {
    expect(
      applyDeepSeekReasoningEffort(
        {
          model: config.model,
          reasoning_effort: 'low',
          reasoning: { effort: 'max', budget_tokens: 1234 },
        },
        maas,
      ),
    ).toEqual({
      model: config.model,
      reasoning_effort: 'low',
      reasoning: { budget_tokens: 1234 },
    });
    expect(
      applyDeepSeekReasoningEffort(
        { model: config.model, reasoning: { effort: 'max' } },
        'https://proxy.example/v1',
      ),
    ).toEqual({ model: config.model, reasoning_effort: 'max' });
    const legacy = { model: 'deepseek-flash', reasoning: { effort: 'max' } };
    expect(
      applyDeepSeekReasoningEffort(legacy, 'https://proxy.example/v1'),
    ).toBe(legacy);
  });
});

// 【補足】getDeepSeekReasoningState（UI 表示用の「thinking 有効か」「実効 effort」）のテスト。
// `it.each<{...}>` はジェネリクスでテーブル行の型を指定しており、タイトルの `$settings` / `$expected` は
// 各行オブジェクトのプロパティ値に置換される。
describe('DeepSeek effective reasoning state', () => {
  // 【補足】宣言された能力に defaultEffort が無い場合、未設定なら effort は undefined のまま
  // （旧来のデフォルト値をでっち上げない）であることを確認する。
  it.each<{
    settings: Partial<ContentGeneratorConfig>;
    expected: { enabled: boolean; effort?: string };
  }>([
    { settings: {}, expected: { enabled: true, effort: undefined } },
    {
      settings: { reasoning: { effort: 'low' } },
      expected: { enabled: true, effort: 'low' },
    },
    {
      settings: { extra_body: { reasoning: { effort: 'max' } } },
      expected: { enabled: true, effort: 'max' },
    },
    {
      settings: { reasoning: false },
      expected: { enabled: false, effort: undefined },
    },
  ])(
    'does not synthesize a legacy default for $settings',
    ({ settings, expected }) => {
      expect(
        getDeepSeekReasoningState(
          { ...config, ...settings },
          {
            thinking: true,
            efforts: ['low', 'max'],
            disableField: 'thinking',
          },
        ),
      ).toEqual(expected);
    },
  );

  // 【補足】組み込み能力（既定 high）での状態算出の優先順位と無効化判定を確認する。
  // - effort の優先度: extra_body > samplingParams > reasoning 設定（実際に送信される本文から読み取るため）。
  //   ただし extra_body の入れ子 reasoning.effort より samplingParams のトップレベル reasoning_effort が勝つ。
  // - xhigh は公式では high に写像される。
  // - 無効化: reasoning=false、thinking.type='disabled'、reasoning_effort='none'、MaaS での enable_thinking=false。
  //   無効時の effort は既定（high）を表示する。thinkingMandatory なら reasoning=false でも有効のまま。
  it.each<{
    settings: Partial<ContentGeneratorConfig>;
    expected: { enabled: boolean; effort: string };
  }>([
    { settings: {}, expected: { enabled: true, effort: 'high' } },
    {
      settings: {
        reasoning: { effort: 'low' },
        samplingParams: { max_tokens: 64 },
      },
      expected: { enabled: true, effort: 'low' },
    },
    {
      settings: { reasoning: { effort: 'xhigh' } },
      expected: { enabled: true, effort: 'high' },
    },
    {
      settings: {
        reasoning: { effort: 'low' },
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: 'max' },
      },
      expected: { enabled: true, effort: 'max' },
    },
    {
      settings: {
        reasoning: { effort: 'low' },
        extra_body: { reasoning: { effort: 'max' } },
      },
      expected: { enabled: true, effort: 'max' },
    },
    {
      settings: {
        samplingParams: { reasoning_effort: 'low' },
        extra_body: { reasoning: { effort: 'max' } },
      },
      expected: { enabled: true, effort: 'low' },
    },
    {
      settings: { reasoning: false, extra_body: { reasoning_effort: 'max' } },
      expected: { enabled: false, effort: 'high' },
    },
    {
      settings: { extra_body: { thinking: { type: 'disabled' } } },
      expected: { enabled: false, effort: 'high' },
    },
    {
      settings: { extra_body: { reasoning_effort: 'none' } },
      expected: { enabled: false, effort: 'high' },
    },
    {
      settings: { baseUrl: maas, extra_body: { enable_thinking: false } },
      expected: { enabled: false, effort: 'high' },
    },
    {
      settings: { reasoning: false, thinkingMandatory: true },
      expected: { enabled: true, effort: 'high' },
    },
  ])('resolves $settings to $expected', ({ settings, expected }) => {
    const generation = { ...config, ...settings };
    expect(
      getDeepSeekReasoningState(
        generation,
        getBuiltinDeepSeekReasoning(generation),
      ),
    ).toEqual(expected);
  });

  // 【補足】明示された能力の profile 別の扱い: 'deepseek-openai' または profile なし（公式＝従来経路）なら
  // 宣言自身の段階と既定（medium）を尊重し、別 profile（'openai-effort'）や能力未解決（undefined）なら
  // DeepSeek の状態算出は行わない（undefined）。
  it('respects an explicit profile and its own tiers and default', () => {
    const capability = {
      profile: 'deepseek-openai' as const,
      thinking: true as const,
      efforts: ['medium', 'max'] as const,
      defaultEffort: 'medium' as const,
      disableField: 'thinking' as const,
    };
    expect(getDeepSeekReasoningState(config, capability)).toEqual({
      enabled: true,
      effort: 'medium',
    });
    expect(
      getDeepSeekReasoningState(config, {
        ...capability,
        profile: 'openai-effort',
      }),
    ).toBeUndefined();
    expect(
      getDeepSeekReasoningState(config, { ...capability, profile: undefined }),
    ).toEqual({ enabled: true, effort: 'medium' });
    expect(getDeepSeekReasoningState(config, undefined)).toBeUndefined();
  });
});
