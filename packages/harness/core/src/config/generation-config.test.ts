/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config/generation-config.ts のテスト。LLM の生成設定
// （temperature・topP・topK・maxTokens と、推論/思考 reasoning の設定）を扱う関数群を検証する。
// 用語:
//   - reasoning.enabled: 思考（thinking）の有効/無効
//   - reasoning.effort: 推論強度（none/low/medium/high/xhigh/max）。思考の有効化とは独立した設定
//   - reasoning.budgetTokens: 思考に使うトークン予算。内部では thinking: { type: 'enabled', budgetTokens } に正規化
//   - reasoning.preserve: 前ターンの思考内容を保持して送り返すか【推測】
//   - wire: API に実際に送る JSON のフィールド名（snake_case。例: top_p, enable_thinking）
// 設定は複数の層（既定 → ユーザー設定 → モデル別設定など）をマージして決まるため、マージ規則のテストが多い。

import { describe, it, expect } from 'vitest';
import {
  generationConfigFromLegacyFields,
  generationConfigFromWireParameters,
  mergeLlmGenerationConfigs,
  normalizeLlmGenerationConfig,
  normalizeReasoningConfig,
  resolveEffectiveReasoningEffort,
  toCustomProviderWireFields,
  toRemoteWireParameters,
  withReasoningEffortOverride,
} from './generation-config.js';

describe('normalizeReasoningConfig', () => {
  it('treats enabled:false and effort:none as synonymous (thinking off)', () => {
    expect(normalizeReasoningConfig({ enabled: false })).toEqual({
      enabled: false,
    });
    expect(normalizeReasoningConfig({ effort: 'none' })).toEqual({
      enabled: false,
    });
    // Disabling drops budget.
    // 思考を無効にすると予算（budgetTokens）は捨てられる。
    expect(
      normalizeReasoningConfig({ enabled: false, budgetTokens: 1000 }),
    ).toEqual({ enabled: false });
  });

  // 【補足】effort だけを指定しても thinking は自動では有効化されない（両者は独立）ことを確認。
  it('keeps an explicit effort independent from thinking', () => {
    expect(normalizeReasoningConfig({ effort: 'high' })).toEqual({
      effort: 'high',
    });
  });

  it('keeps budgetTokens when only a budget is provided', () => {
    expect(normalizeReasoningConfig({ budgetTokens: 2048 })).toEqual({
      thinking: { type: 'enabled', budgetTokens: 2048 },
    });
  });

  it('passes preserve through independently', () => {
    expect(normalizeReasoningConfig({ effort: 'low', preserve: true })).toEqual(
      { effort: 'low', preserve: true },
    );
  });

  it('normalizes disabled/off aliases to none → enabled:false', () => {
    expect(normalizeReasoningConfig({ effort: 'off' })).toEqual({
      enabled: false,
    });
  });

  it('normalizes explicit thinking modes', () => {
    expect(
      normalizeReasoningConfig({
        thinking: { type: 'enabled', budgetTokens: 4096 },
        effort: 'high',
      }),
    ).toEqual({
      thinking: { type: 'enabled', budgetTokens: 4096 },
      effort: 'high',
    });
    expect(
      normalizeReasoningConfig({ thinking: { type: 'adaptive' } }),
    ).toEqual({ thinking: { type: 'adaptive' } });
  });

  it('returns undefined for empty/invalid input', () => {
    expect(normalizeReasoningConfig(undefined)).toBeUndefined();
    expect(normalizeReasoningConfig({})).toBeUndefined();
  });
});

describe('resolveEffectiveReasoningEffort', () => {
  it('returns none when reasoning disabled', () => {
    expect(
      resolveEffectiveReasoningEffort({ reasoning: { enabled: false } }),
    ).toBe('none');
  });
  it('prefers explicit effort', () => {
    expect(
      resolveEffectiveReasoningEffort({ reasoning: { effort: 'high' } }),
    ).toBe('high');
  });
  // 【補足】予算だけが指定されている場合は、互換のため予算から effort を逆算する（2048 → 'medium'）。
  // 対応表は config/model-values.ts の reasoningEffortFromThinkingBudget()。
  it('derives a compatibility effort from a fixed token budget', () => {
    expect(
      resolveEffectiveReasoningEffort({ reasoning: { budgetTokens: 2048 } }),
    ).toBe('medium');
  });
  it('returns undefined without reasoning', () => {
    expect(resolveEffectiveReasoningEffort({ temperature: 1 })).toBeUndefined();
  });
});

describe('normalizeLlmGenerationConfig', () => {
  // 【補足】未知のフィールド（topKBad）や不正値を捨て、正しいフィールドだけを残すことを確認。
  // 有効なフィールドが 1 つも残らなければ undefined を返す。
  it('validates and drops invalid fields', () => {
    expect(
      normalizeLlmGenerationConfig({
        temperature: 0.7,
        topP: 0.95,
        topK: 20,
        maxTokens: 1000,
        topKBad: -1,
      }),
    ).toEqual({ temperature: 0.7, topP: 0.95, topK: 20, maxTokens: 1000 });
  });
  it('drops non-positive integers', () => {
    expect(
      normalizeLlmGenerationConfig({ topK: 0, maxTokens: -5 }),
    ).toBeUndefined();
  });

  it('rejects fractional values for integer-only fields', () => {
    expect(
      normalizeLlmGenerationConfig({
        topK: 0.1,
        maxTokens: 0.9,
        reasoning: { budgetTokens: 0.5 },
      }),
    ).toBeUndefined();
  });

  it('rejects topP outside the probability range', () => {
    expect(normalizeLlmGenerationConfig({ topP: 1.01 })).toBeUndefined();
    expect(normalizeLlmGenerationConfig({ topP: 1 })).toEqual({ topP: 1 });
  });
});

describe('mergeLlmGenerationConfigs', () => {
  // 【補足】引数は優先度の低い層 → 高い層の順。temperature などは後勝ち（last-writer-wins）、
  // reasoning はフィールド単位で深くマージ（deep-merge）される。
  it('uses last-writer-wins for sampling and deep-merges reasoning', () => {
    expect(
      mergeLlmGenerationConfigs(
        {
          temperature: 0.2,
          topK: 20,
          reasoning: { enabled: true, effort: 'high', budgetTokens: 8192 },
        },
        { temperature: 1, reasoning: { preserve: false } },
      ),
    ).toEqual({
      temperature: 1,
      topK: 20,
      reasoning: {
        thinking: { type: 'enabled', budgetTokens: 8192 },
        effort: 'high',
        preserve: false,
      },
    });
  });

  // 【補足】上位層で思考を無効化すると予算は消えるが、effort と preserve は残る。
  it('keeps effort independent when a higher-priority layer disables thinking', () => {
    expect(
      mergeLlmGenerationConfigs(
        { reasoning: { effort: 'high', budgetTokens: 8192, preserve: true } },
        { reasoning: { enabled: false } },
      ),
    ).toEqual({
      reasoning: {
        enabled: false,
        effort: 'high',
        preserve: true,
      },
    });
  });

  // 【補足】下位層で無効化されていても、上位層が予算を指定すれば思考は再び有効になる。
  it('lets a higher-priority budget re-enable inherited disabled reasoning', () => {
    expect(
      mergeLlmGenerationConfigs(
        { reasoning: { enabled: false, preserve: true } },
        { reasoning: { budgetTokens: 8192 } },
      ),
    ).toEqual({
      reasoning: {
        thinking: { type: 'enabled', budgetTokens: 8192 },
        preserve: true,
      },
    });
  });

  // 【補足】一方、preserve だけの上書きでは思考は有効にならない（意図しない有効化を防ぐ）。
  it('does not let a preserve-only override re-enable reasoning', () => {
    expect(
      mergeLlmGenerationConfigs(
        { reasoning: { enabled: false } },
        { reasoning: { preserve: false } },
      ),
    ).toEqual({
      reasoning: { enabled: false, preserve: false },
    });
  });
});

// 【補足】wire projection: 内部の camelCase の設定を、送信先ごとの API パラメータ名へ変換（投影）する。
//   - toRemoteWireParameters(): リモート API 向け（reasoning_effort, enable_thinking, reasoning_budget_tokens 等）
//   - toCustomProviderWireFields(): Custom Provider 向け（予算は thinking_budget という名前）
//   - generationConfigFromWireParameters(): 逆変換（API パラメータ → 内部形式）
describe('wire projection', () => {
  it('projects a fixed budget for remote and custom provider transports', () => {
    expect(
      toRemoteWireParameters({ reasoning: { budgetTokens: 63_000 } }),
    ).toEqual({
      reasoning_effort: 'max',
      enable_thinking: true,
      reasoning_budget_tokens: 63_000,
    });
    expect(
      toCustomProviderWireFields({ reasoning: { budgetTokens: 63_000 } }),
    ).toEqual({ enable_thinking: true, thinking_budget: 63_000 });
  });

  it('projects remote wire parameter names', () => {
    expect(
      toRemoteWireParameters({
        temperature: 0.5,
        topP: 0.9,
        topK: 40,
        maxTokens: 2000,
        reasoning: {
          enabled: true,
          effort: 'high',
          budgetTokens: 6000,
          preserve: true,
        },
      }),
    ).toEqual({
      temperature: 0.5,
      top_p: 0.9,
      top_k: 40,
      max_tokens: 2000,
      reasoning_effort: 'high',
      enable_thinking: true,
      reasoning_budget_tokens: 6000,
      preserve_thinking: true,
    });
  });

  it('projects custom provider wire names (thinking_budget)', () => {
    expect(
      toCustomProviderWireFields({
        topK: 40,
        reasoning: { enabled: true, effort: 'low', budgetTokens: 1000 },
      }),
    ).toEqual({
      top_k: 40,
      enable_thinking: true,
      thinking_budget: 1000,
      reasoning_effort: 'low',
    });
  });

  // 【補足】内部形式 → wire → 内部形式 と往復しても元に戻る（情報が失われない）ことを確認。
  it('round-trips through wire parameters', () => {
    const gen = {
      temperature: 0.7,
      topP: 0.9,
      topK: 20,
      maxTokens: 500,
      reasoning: { enabled: true, effort: 'high' as const },
    };
    const wire = toRemoteWireParameters(gen);
    expect(generationConfigFromWireParameters(wire)).toEqual(gen);
  });

  it('omits undefined fields', () => {
    expect(toRemoteWireParameters({ temperature: 1 })).toEqual({
      temperature: 1,
    });
    expect(toRemoteWireParameters(undefined)).toEqual({});
  });
});

// 【補足】withReasoningEffortOverride(): ユーザーが一時的に推論強度を指定した場合（例: コマンドで effort を切り替え）に、
// 保存済み設定へ上書きを適用する。'none' なら思考を無効化、それ以外なら有効化し、継承した予算は捨てる。
describe('withReasoningEffortOverride', () => {
  it('overrides effort and enables thinking', () => {
    expect(withReasoningEffortOverride({ temperature: 1 }, 'high')).toEqual({
      temperature: 1,
      reasoning: { enabled: true, effort: 'high' },
    });
  });
  it('none override disables thinking', () => {
    expect(withReasoningEffortOverride({ temperature: 1 }, 'none')).toEqual({
      temperature: 1,
      reasoning: { enabled: false },
    });
  });
  it('non-none override re-enables a disabled persisted config', () => {
    expect(
      withReasoningEffortOverride(
        { temperature: 1, reasoning: { enabled: false, preserve: false } },
        'high',
      ),
    ).toEqual({
      temperature: 1,
      reasoning: {
        enabled: true,
        effort: 'high',
        preserve: false,
      },
    });
  });
  it('drops an inherited budget when an explicit effort overrides it', () => {
    expect(
      withReasoningEffortOverride(
        { reasoning: { budgetTokens: 8192, preserve: true } },
        'low',
      ),
    ).toEqual({
      reasoning: { enabled: true, effort: 'low', preserve: true },
    });
  });
  // 【補足】上書きなしなら同じオブジェクト（toBe は参照の同一性）をそのまま返し、無駄なコピーをしない。
  it('undefined effort leaves config unchanged', () => {
    const gen = { temperature: 1 };
    expect(withReasoningEffortOverride(gen, undefined)).toBe(gen);
  });
});

// 【補足】旧形式の設定フィールド（reasoningEffort）を新しい generation.reasoning 形式へ移す互換処理のテスト。
describe('generationConfigFromLegacyFields', () => {
  it('maps a legacy reasoning effort into generation.reasoning', () => {
    expect(
      generationConfigFromLegacyFields({ reasoningEffort: 'high' }),
    ).toEqual({ reasoning: { effort: 'high' } });
  });
  it('returns undefined for missing/invalid effort', () => {
    expect(generationConfigFromLegacyFields({})).toBeUndefined();
    expect(
      generationConfigFromLegacyFields({ reasoningEffort: 'bogus' }),
    ).toBeUndefined();
  });
});
