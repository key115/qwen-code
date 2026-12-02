/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { determineProvider } from '../index.js';
import { DefaultOpenAICompatibleProvider } from './default.js';

// 【補足】このファイルの役割: xAI（Grok）のエンドポイント/モデルに対して
// ../index.ts の determineProvider() が既定プロバイダー（./default.ts の
// DefaultOpenAICompatibleProvider）を選ぶことを保証する回帰テスト。
// Grok 専用のプロバイダーファイルは存在しない（意図的）。

// 【補足】determineProvider() / プロバイダーのコンストラクターが参照する最小限のメソッドだけを
// 持つ Config のモック。`as unknown as Config` は一度 unknown を経由して任意の型に見せかける
// 二段キャストで、TypeScript では部分的なモックを作る際の定番パターン。
function createCliConfig(): Config {
  return {
    getCliVersion: vi.fn().mockReturnValue('1.0.0'),
    getProxy: vi.fn().mockReturnValue(undefined),
  } as unknown as Config;
}

// 【補足】xAI 向けの既定設定を作り、overrides で一部だけ上書きする。
// `Partial<T>` は T の全プロパティを省略可能にしたユーティリティ型。
function createProviderConfig(
  overrides: Partial<ContentGeneratorConfig>,
): ContentGeneratorConfig {
  return {
    apiKey: 'xai-test-key',
    baseUrl: 'https://api.x.ai/v1',
    model: 'grok-4.5',
    ...overrides,
  } as ContentGeneratorConfig;
}

describe('Grok provider selection', () => {
  // xAI's API is standard OpenAI-compatible, so Grok intentionally has no
  // bespoke handler. These tests guard against a future name/host matcher
  // accidentally capturing Grok and mutating its otherwise-standard requests.
  //
  // 日本語
  // xAI の API は標準的な OpenAI 互換なので、Grok には意図的に専用ハンドラーを用意していない。
  // これらのテストは、将来追加されるモデル名/ホスト名の判定が誤って Grok を捕まえ、
  // 本来標準どおりのリクエストを書き換えてしまうことを防ぐためのもの。
  // 【補足】1 つ目: 既定設定（api.x.ai + grok-4.5）で既定プロバイダーが選ばれること。
  it('resolves the xAI endpoint to the default OpenAI-compatible provider', () => {
    const provider = determineProvider(
      createProviderConfig({}),
      createCliConfig(),
    );
    expect(provider).toBeInstanceOf(DefaultOpenAICompatibleProvider);
  });

  // 【補足】reasoning / non-reasoning / multi-agent など様々な Grok モデル名でも、
  // モデル名の部分一致判定（./mistral.ts のモデル名マーカー判定のような仕組み）で
  // 他プロバイダーに誤ルーティングされないこと。
  it.each([
    'grok-4.5',
    'grok-4.3',
    'grok-4.20-0309-reasoning',
    'grok-4.20-0309-non-reasoning',
    'grok-4.20-multi-agent-0309',
    'grok-build-0.1',
  ])('uses the default provider for %s', (model) => {
    const provider = determineProvider(
      createProviderConfig({ model }),
      createCliConfig(),
    );
    expect(provider).toBeInstanceOf(DefaultOpenAICompatibleProvider);
  });

  // 【補足】buildRequest() が送信リクエストを一切書き換えない（toEqual で入力と同一）ことを確認する。
  it('leaves outgoing requests unchanged (no provider-specific rewriting)', () => {
    const provider = determineProvider(
      createProviderConfig({}),
      createCliConfig(),
    );
    const request = {
      model: 'grok-4.5',
      messages: [{ role: 'user' as const, content: 'Say OK' }],
      max_tokens: 100,
    };
    const result = provider.buildRequest(request, 'prompt-123');
    expect(result).toEqual(request);
  });
});
