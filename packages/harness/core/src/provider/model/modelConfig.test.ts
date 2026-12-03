/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelConfig.ts の 2 関数を検証するユニットテスト。
// - resolveSelectedModelConfig(): ユーザー/エージェントの希望設定（推論の強さ effort、コンテキスト窓 contextWindow、
//   出力上限 maxOutputTokens など）を「選んだモデルが実際に対応している値」へ補正し、未指定項目に既定値を埋める。
// - mergeModelConfig(): 複数階層の設定（例: 既定 → ユーザー設定 → エージェント個別設定）を後勝ちで合成する。
// 本番では provider/impl/modelProviderManager.ts、agents/agentModelConfig.ts、config/config.ts などから使われ、
// ここで決まった値が LLM API リクエストのパラメータ（thinking 設定や max_tokens 等）になる。
// 不正な値がそのまま API に送られると 400 エラーになるため、「補正・フォールバック」の境界条件を重点的に確認している。
import { describe, expect, it } from 'vitest';
import type { Model } from './model.js';
import { mergeModelConfig, resolveSelectedModelConfig } from './modelConfig.js';

// 【補足】テスト共通のモデル定義（フィクスチャ）。推論（reasoning）は none/low/medium/high に対応し、
// コンテキスト窓は 128000 と 256000 の 2 段階（tier）から選べる、という想定のモデル。
// `const model: Model = {...}` は Java でいう「型注釈付きの定数」で、オブジェクトリテラルが Model 型に合うかコンパイル時に検査される。
const model: Model = {
  key: 'auto',
  source: 'qwen-provider',
  displayName: 'Auto',
  capabilities: {
    tools: true,
    vision: true,
    reasoning: {
      supported: true,
      supportedEfforts: ['none', 'low', 'medium', 'high'],
    },
    contextWindows: [{ tokens: 128000 }, { tokens: 256000 }],
  },
  limits: { maxContextTokens: 256000 },
};

describe('resolveSelectedModelConfig', () => {
  // 【補足】希望設定を何も渡さない場合、effort は汎用既定の 'medium'、コンテキスト窓は対応 tier の最大値（256000）になることを確認。
  it('uses model defaults when there are no preferences', () => {
    expect(resolveSelectedModelConfig(model)).toEqual({
      reasoning: { effort: 'medium' },
      context: { contextWindow: 256000 },
    });
  });

  // 【補足】effort 'none'（思考を明示的に無効化）と、最大ではない小さい tier（128000）の指定が、勝手に上書きされず尊重されることを確認。
  it('preserves an explicitly disabled thinking preference and a smaller tier', () => {
    expect(
      resolveSelectedModelConfig(model, {
        reasoning: { effort: 'none' },
        context: { contextWindow: 128000 },
      }),
    ).toEqual({ reasoning: { effort: 'none' }, context: { contextWindow: 128000 } });
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す仕組み（JUnit の @ParameterizedTest に相当）。%s に各値が埋め込まれる。
  // 0・負数・tier にない値（192000）・NaN・Infinity はいずれも不正なので、既定 tier（最大の 256000）にフォールバックすることを確認。
  it.each([0, -1, 192000, NaN, Infinity])(
    'rejects an unsupported window %s and falls back to the model tier',
    (contextWindow) => {
      expect(
        resolveSelectedModelConfig(model, { context: { contextWindow } }).context?.contextWindow,
      ).toBe(256000);
    },
  );

  // 【補足】low/high しか対応しないモデルに 'max' を要求した場合、汎用既定の 'medium' も対応外なので effort を設定しない（空の reasoning）ことを確認。
  // 対応していない値を「でっち上げて」API に送らないための検証。
  it('does not invent a medium effort when the model only supports low/high', () => {
    const limited: Model = {
      ...model,
      capabilities: {
        ...model.capabilities,
        reasoning: { supported: true, supportedEfforts: ['low', 'high'] },
      },
    };
    expect(
      resolveSelectedModelConfig(limited, { reasoning: { effort: 'max' } }),
    ).toMatchObject({ reasoning: {} });
  });

  // 【補足】モデルカタログ側の既定値（defaultModelConfig）が対応範囲内なら、汎用フォールバック（'medium'／最大 tier）より優先されることを確認。
  it('uses supported catalog defaults before generic fallbacks', () => {
    expect(
      resolveSelectedModelConfig({
        ...model,
        defaultModelConfig: { reasoning: { effort: 'high' }, context: { contextWindow: 128000 } },
      }),
    ).toEqual({ reasoning: { effort: 'high' }, context: { contextWindow: 128000 } });
  });

  // 【補足】supportedEfforts が空（推論の強さを選べない＝固定）のモデルでは effort を未指定のままにする。
  it('leaves fixed reasoning effort unspecified instead of sending an unsupported level', () => {
    expect(
      resolveSelectedModelConfig({
        ...model,
        capabilities: {
          ...model.capabilities,
          reasoning: { supported: true, supportedEfforts: [] },
        },
      }).reasoning?.effort,
    ).toBeUndefined();
  });

  // 【補足】mergeModelConfig は後の引数が前を上書きするが、reasoning/context/sampling はサブフィールド単位でマージされる。
  // 値が undefined のフィールドは「指定なし」と扱い、下位層の値（effort: 'high'、contextWindow: 128000）を消さないことを確認。
  // false や 0 は有効な値なので上書きされる（preserve: false、temperature: 0）点にも注意。
  it('merges grouped fields without erasing inherited values with undefined', () => {
    expect(mergeModelConfig(
      { reasoning: { effort: 'high', thinking: { type: 'adaptive' }, preserve: true }, context: { contextWindow: 128000, maxOutputTokens: 8192 }, sampling: { temperature: 0.4, topP: 0.9 } },
      { reasoning: { effort: undefined, preserve: false }, context: { contextWindow: undefined, maxOutputTokens: 4096 }, sampling: { temperature: 0 } },
    )).toEqual({
      reasoning: { effort: 'high', thinking: { type: 'adaptive' }, preserve: false },
      context: { contextWindow: 128000, maxOutputTokens: 4096 },
      sampling: { temperature: 0, topP: 0.9 },
    });
  });

  // 【補足】次の 3 点をまとめて確認する:
  // 1. maxOutputTokens はモデルの上限（limits.maxOutputTokens=1024）で頭打ちになる。
  // 2. 推論非対応モデルでは thinking 設定が捨てられ、effort は 'none' になる（preserve は透過）。
  // 3. sampling（temperature, stop 等）は能力メタデータが無いのでそのまま渡される。
  it('caps output budget and preserves sampling while dropping unsupported thinking', () => {
    expect(resolveSelectedModelConfig({
      ...model,
      limits: { ...model.limits, maxOutputTokens: 1024 },
      capabilities: { ...model.capabilities, reasoning: { supported: false, supportedEfforts: [] } },
    }, {
      context: { maxOutputTokens: 4096 },
      reasoning: { effort: 'high', thinking: { type: 'enabled', budgetTokens: 8192 }, preserve: false },
      sampling: { temperature: 0.2, stop: ['END'] },
    })).toEqual({
      reasoning: { effort: 'none', preserve: false },
      context: { contextWindow: 256000, maxOutputTokens: 1024 },
      sampling: { temperature: 0.2, stop: ['END'] },
    });
  });

  // 【補足】推論非対応なら effort は 'none' に強制。contextWindows（tier）が空のモデルでは、
  // maxContextTokens（256000）以下の任意の窓サイズ（ここでは 64000）を受け付けることを確認。
  it('disables thinking for models without reasoning and accepts a bounded untiered window', () => {
    expect(
      resolveSelectedModelConfig(
        {
          ...model,
          capabilities: {
            ...model.capabilities,
            reasoning: { supported: false, supportedEfforts: [] },
            contextWindows: [],
          },
        },
        { reasoning: { effort: 'high' }, context: { contextWindow: 64000 } },
      ),
    ).toEqual({ reasoning: { effort: 'none' }, context: { contextWindow: 64000 } });
  });
});
