/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType } from '../utils/auth-type.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';
import {
  getBuiltinGeminiReasoning,
  supportsGeminiXhigh,
} from './gemini-reasoning.js';
import {
  getEffectiveReasoning,
  resolveReasoningCapabilities,
} from './reasoning-overrides.js';

// 【補足】このファイルの役割: gemini-reasoning.ts（Gemini 4 系の組み込み推論 thinking 能力）と、
// それを既定値として使う reasoning-overrides.ts（resolveReasoningCapabilities / getEffectiveReasoning）の
// 組み合わせを検証するテスト。xhigh 対応バリアント（neon / hydrogen）の判定、ユーザー宣言（部分宣言・
// より狭い段階の宣言・不正な max）との合成、thinking 必須設定の保持を確認する。

// 【補足】共通フィクスチャ: route は xhigh 対応の neon モデル、argonRoute は xhigh 非対応の argon モデル。
// baseUrl はダミーのプロキシ（Gemini の判定はホストではなく authType とモデル名で行われる）。

const route: ContentGeneratorConfig = {
  model: 'gemini-4-neon',
  authType: AuthType.USE_GEMINI,
  baseUrl: 'https://proxy.example.test',
};

const argonRoute: ContentGeneratorConfig = {
  ...route,
  model: 'gemini-4-argon',
};

describe('built-in Gemini 4 reasoning', () => {
  // 【補足】Gemini API 認証の neon / hydrogen は low〜xhigh、Vertex AI 認証で `vertex_ai/` 接頭辞と
  // 日付接尾辞付きの pro モデルは正規化されて gemini-4 系と認識され、low〜high になることを確認する。
  it('recognizes Gemini and Vertex routes with normalized Gemini 4 ids', () => {
    expect(getBuiltinGeminiReasoning(route)).toMatchObject({
      profile: 'gemini',
      thinking: true,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      disableField: 'thinking',
    });
    expect(
      getBuiltinGeminiReasoning({
        ...route,
        model: 'gemini-4-hydrogen',
      }),
    ).toMatchObject({
      profile: 'gemini',
      thinking: true,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
      disableField: 'thinking',
    });
    expect(
      getBuiltinGeminiReasoning({
        ...route,
        authType: AuthType.USE_VERTEX_AI,
        model: 'vertex_ai/gemini-4-pro-preview-20261121',
      }),
    ).toMatchObject({
      profile: 'gemini',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
  });

  // 【補足】xhigh 対応と判定されるモデル名（接尾辞付き・vertex_ai 接頭辞付きを含む）。
  it.each([
    'gemini-4-neon',
    'gemini-4-neon-xhigh',
    'vertex_ai/gemini-4-neon-preview-20261121',
    'gemini-4-hydrogen',
    'gemini-4-hydrogen-xhigh',
    'vertex_ai/gemini-4-hydrogen-preview-20261121',
  ])('includes xhigh for %s', (model) => {
    expect(supportsGeminiXhigh(model)).toBe(true);
    expect(getBuiltinGeminiReasoning({ ...route, model })).toMatchObject({
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
  });

  // 【補足】xhigh 非対応のモデル名。'gemini-4-neonlight' は neon の後に `-` か末尾が来ないので
  // 前方一致の誤判定にならないこと（正規表現 `(?:-|$)` の境界チェック）も確認している。
  it.each([
    'gemini-4-argon',
    'gemini-4-argon-high',
    'gemini-4-carbon-high',
    'gemini-4-pro-preview-20261121',
    'gemini-4-neonlight',
  ])('caps built-in ladder at high for %s', (model) => {
    expect(supportsGeminiXhigh(model)).toBe(false);
    expect(getBuiltinGeminiReasoning({ ...route, model })).toMatchObject({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
  });

  it.each([
    { ...route, authType: AuthType.USE_OPENAI },
    { ...route, model: 'gemini-3-pro' },
  ])('does not infer Gemini 4 capabilities for %j', (candidate) => {
    // 【補足】OpenAI 互換認証や Gemini 3 系では組み込み能力も解決結果も undefined になる。
    expect(getBuiltinGeminiReasoning(candidate)).toBeUndefined();
    expect(resolveReasoningCapabilities(candidate, undefined)).toBeUndefined();
  });

  // 【補足】ユーザー宣言が無いとき組み込みの段階（ladder）がそのまま採用され、実効 effort は
  // 未設定なら既定 high、xhigh はそのまま、max は上限の xhigh に切り詰め（clamp）、reasoning=false なら false。
  // また呼び出しで元の route オブジェクトが変更されない（reasoning が undefined のまま）ことも確認する。
  // xhigh 非対応の argon では xhigh 指定が high に切り詰められる。
  it('resolves the built-in ladder when no capability is declared', () => {
    const resolved = resolveReasoningCapabilities(route, undefined);
    expect(resolved).toMatchObject({
      profile: 'gemini',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    expect(getEffectiveReasoning(route, resolved)).toEqual({ effort: 'high' });
    expect(
      getEffectiveReasoning(
        { ...route, reasoning: { effort: 'xhigh' } },
        resolved,
      ),
    ).toEqual({ effort: 'xhigh' });
    expect(
      getEffectiveReasoning(
        { ...route, reasoning: { effort: 'max' } },
        resolved,
      ),
    ).toEqual({ effort: 'xhigh' });
    expect(
      getEffectiveReasoning({ ...route, reasoning: false }, resolved),
    ).toBe(false);
    expect(route.reasoning).toBeUndefined();

    const argonResolved = resolveReasoningCapabilities(argonRoute, undefined);
    expect(argonResolved).toMatchObject({
      profile: 'gemini',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
    expect(
      getEffectiveReasoning(
        { ...argonRoute, reasoning: { effort: 'xhigh' } },
        argonResolved,
      ),
    ).toEqual({ effort: 'high' });
  });

  // 【補足】defaultEffort だけの部分宣言では、profile・段階・無効化フィールドを組み込み能力から継承する。
  // ただし xhigh 非対応モデル（argon）で既定を xhigh と宣言すると不正として undefined になる。
  it('inherits the native format and ladder in a partial declaration', () => {
    expect(
      resolveReasoningCapabilities(route, { defaultEffort: 'medium' }),
    ).toMatchObject({
      profile: 'gemini',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      disableField: 'thinking',
    });
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'gemini-4-hydrogen' },
        { defaultEffort: 'xhigh' },
      ),
    ).toMatchObject({
      profile: 'gemini',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'xhigh',
      disableField: 'thinking',
    });
    expect(
      resolveReasoningCapabilities(argonRoute, { defaultEffort: 'xhigh' }),
    ).toBeUndefined();
  });

  // 【補足】段階だけを狭く宣言（low/medium）した場合、継承される既定 high は宣言範囲内の medium に切り詰められる。
  it('clamps an inherited default into a declared narrower ladder', () => {
    const resolved = resolveReasoningCapabilities(route, {
      efforts: ['low', 'medium'],
    });
    expect(resolved).toMatchObject({
      profile: 'gemini',
      efforts: ['low', 'medium'],
      defaultEffort: 'medium',
    });
    expect(getEffectiveReasoning(route, resolved)).toEqual({
      effort: 'medium',
    });
  });

  // 【補足】profile: 'gemini' の明示宣言はそのまま尊重され（組み込み能力の無い別名モデルでも有効）、
  // Gemini が受け付けない 'max' を段階に含む宣言は不正として退けられる（undefined）。
  it('keeps an explicit narrower declaration and rejects max', () => {
    expect(
      resolveReasoningCapabilities(route, {
        profile: 'gemini',
        efforts: ['low'],
        defaultEffort: 'low',
      }),
    ).toMatchObject({ efforts: ['low'], defaultEffort: 'low' });
    expect(
      resolveReasoningCapabilities(
        { ...route, model: 'company-alias' },
        {
          profile: 'gemini',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
      ),
    ).toMatchObject({
      profile: 'gemini',
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'high',
    });
    expect(
      resolveReasoningCapabilities(route, {
        profile: 'gemini',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'high',
      }),
    ).toBeUndefined();
  });

  // 【補足】thinkingMandatory: true の場合は canDisable: false となり、reasoning=false を指定しても
  // thinking は無効化されず既定 effort（high）で送られることを確認する。
  it('preserves mandatory thinking', () => {
    const mandatory = {
      ...route,
      thinkingMandatory: true,
    };
    const resolved = resolveReasoningCapabilities(mandatory, undefined);
    expect(resolved?.canDisable).toBe(false);
    expect(
      getEffectiveReasoning({ ...mandatory, reasoning: false }, resolved),
    ).toEqual({ effort: 'high' });
  });
});
