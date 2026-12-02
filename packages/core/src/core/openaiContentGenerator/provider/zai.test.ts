/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./zai.ts（ZaiOpenAICompatibleProvider, Z.ai / Zhipu GLM 向け）のテスト。
// 検証観点:
// - reasoning effort の上限（GLM-5.2 以上の Z.ai ホストだけ max を許し、それ以外は xhigh に抑える）
// - isZaiHostname（送信形式を組み替えるホスト名ゲート）と isZaiProvider（モデル名も含むルーティング判定）
// - openaiContentGenerator/index.ts の determineProvider() が GLM 設定をこのプロバイダーへ振り分けるか
// - buildRequest が入れ子の reasoning.effort をフラットな reasoning_effort へ変換するか
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type OpenAI from 'openai';
import { ZaiOpenAICompatibleProvider } from './zai.js';
import { determineProvider } from '../index.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import type { Config } from '../../../config/config.js';

// 【補足】openai SDK のコンストラクタをモック化し、実クライアントやネットワークを作らないようにする。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より前に適用される。
vi.mock('openai', () => ({
  default: vi.fn().mockImplementation((config) => ({ config })),
}));

const userPromptId = 'prompt-123';

// 【補足】既定値（Z.ai ホスト + glm-5.2）に overrides を重ねた設定でプロバイダーを作るテスト用ファクトリ。
function makeProvider(
  overrides: Partial<ContentGeneratorConfig> = {},
): ZaiOpenAICompatibleProvider {
  const contentGeneratorConfig = {
    apiKey: 'test-api-key',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    model: 'glm-5.2',
    ...overrides,
  } as ContentGeneratorConfig;
  const cliConfig = {
    getCliVersion: vi.fn().mockReturnValue('1.0.0'),
  } as unknown as Config;
  return new ZaiOpenAICompatibleProvider(contentGeneratorConfig, cliConfig);
}

describe('ZaiOpenAICompatibleProvider', () => {
  // 【補足】reasoning: { effort: 'max' } を要求したときの上限（ceiling）処理のテスト群。
  // Z.ai ホストではフラットな reasoning_effort に、非 Z.ai ホストでは入れ子の reasoning のまま出力される。
  describe('reasoning effort ceiling', () => {
    const build = (baseUrl: string, model: string) => {
      const provider = makeProvider({ baseUrl, model });
      return provider.buildRequest(
        {
          model,
          messages: [{ role: 'user', content: 'hi' }],
          reasoning: { effort: 'max' },
        } as unknown as OpenAI.Chat.ChatCompletionCreateParams,
        userPromptId,
      ) as unknown as Record<string, unknown>;
    };

    it('keeps max for GLM-5.2+ on a Z.ai host', () => {
      expect(
        build('https://api.z.ai/api/paas/v4', 'glm-5.2')['reasoning_effort'],
      ).toBe('max');
    });

    it('caps max for an older GLM on a Z.ai host', () => {
      expect(
        build('https://api.z.ai/api/paas/v4', 'glm-4.6')['reasoning_effort'],
      ).toBe('xhigh');
    });

    it('answers for the request model, not the configured one', () => {
      // pipeline resolves `request.model || config.model`, so a capability
      // answered off the configured model would ship max to a model that
      // does not take it.
      //
      // 日本語
      // パイプラインは `request.model || config.model` で送信モデルを決める。そのため、能力判定を
      // 設定上のモデルで行ってしまうと、max を受け付けないモデルへ max を送ってしまう。
      // 【補足】設定は glm-5.2（max 可）だがリクエストは glm-4.6 なので、xhigh に抑えられるべき。
      const provider = makeProvider({
        baseUrl: 'https://api.z.ai/api/paas/v4',
        model: 'glm-5.2',
      });
      const result = provider.buildRequest(
        {
          model: 'glm-4.6',
          messages: [{ role: 'user', content: 'hi' }],
          reasoning: { effort: 'max' },
        } as unknown as OpenAI.Chat.ChatCompletionCreateParams,
        userPromptId,
      ) as unknown as Record<string, unknown>;

      expect(result['reasoning_effort']).toBe('xhigh');
    });

    // 【補足】モデル名だけで GLM と判定された未検証ホストでは、フラット化はせず
    // 入れ子の reasoning のまま、安全側の xhigh に抑える。
    it('caps max for a glm-named model on an unverified host', () => {
      expect(
        build('https://llm.example.com/v1', 'glm-5.2')['reasoning'],
      ).toEqual({ effort: 'xhigh' });
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】ホスト名判定（z.ai / bigmodel.cn）と、glm-* モデル名も含む広いルーティング判定の違いを検証する。
  describe('isZaiProvider / isZaiHostname', () => {
    it('detects z.ai and bigmodel.cn hostnames', () => {
      expect(
        ZaiOpenAICompatibleProvider.isZaiHostname({
          baseUrl: 'https://api.z.ai/api/paas/v4',
        } as ContentGeneratorConfig),
      ).toBe(true);
      expect(
        ZaiOpenAICompatibleProvider.isZaiHostname({
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        } as ContentGeneratorConfig),
      ).toBe(true);
    });

    it('matches glm-* models by name for routing, but not the hostname gate', () => {
      const config = {
        baseUrl: 'https://my-vllm.example.com/v1',
        model: 'glm-4.6',
      } as ContentGeneratorConfig;
      expect(ZaiOpenAICompatibleProvider.isZaiProvider(config)).toBe(true);
      expect(ZaiOpenAICompatibleProvider.isZaiHostname(config)).toBe(false);
    });

    it('returns false for unrelated providers', () => {
      const config = {
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o',
      } as ContentGeneratorConfig;
      expect(ZaiOpenAICompatibleProvider.isZaiProvider(config)).toBe(false);
    });
  });

  // Guards the dispatch chain in determineProvider(): a future reordering of the
  // provider checks (or an anchored hostname test) could silently misroute GLM
  // requests through the DefaultOpenAICompatibleProvider, dropping the z.ai
  // reasoning_effort reshape with no test failure.
  //
  // 日本語
  // determineProvider() の振り分けチェーンを守るテスト。将来プロバイダー判定の順序を入れ替えたり
  // （あるいはホスト名判定を厳密一致にしたり）すると、GLM のリクエストが知らないうちに
  // DefaultOpenAICompatibleProvider へ誤って振り分けられ、z.ai 向けの reasoning_effort 組み替えが
  // テストの失敗なしに消えてしまう恐れがある。
  describe('determineProvider routing', () => {
    const cliConfig = {
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      getProxy: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;

    it('routes api.z.ai base URLs to the Zai provider', () => {
      const provider = determineProvider(
        {
          apiKey: 'k',
          baseUrl: 'https://api.z.ai/api/paas/v4',
          model: 'glm-5.2',
        } as ContentGeneratorConfig,
        cliConfig,
      );
      expect(provider).toBeInstanceOf(ZaiOpenAICompatibleProvider);
    });

    it('routes open.bigmodel.cn base URLs to the Zai provider', () => {
      const provider = determineProvider(
        {
          apiKey: 'k',
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          model: 'glm-4.6',
        } as ContentGeneratorConfig,
        cliConfig,
      );
      expect(provider).toBeInstanceOf(ZaiOpenAICompatibleProvider);
    });

    it('routes glm-* models on a non-Zai hostname to the Zai provider', () => {
      const provider = determineProvider(
        {
          apiKey: 'k',
          baseUrl: 'https://my-vllm.example.com/v1',
          model: 'glm-4.6',
        } as ContentGeneratorConfig,
        cliConfig,
      );
      expect(provider).toBeInstanceOf(ZaiOpenAICompatibleProvider);
    });
  });

  // 【補足】Z.ai ホスト上での buildRequest の変換規則: effort 値はそのまま（再マッピングなし）フラット化し、
  // ユーザーが明示した reasoning_effort は上書きせず、非 GLM ホストや reasoning 無しのリクエストは変えない。
  describe('buildRequest', () => {
    it('flattens nested reasoning.effort to a verbatim reasoning_effort (no remap)', () => {
      const provider = makeProvider();
      const request = {
        model: 'glm-5.2',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: { effort: 'xhigh' },
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;

      const result = provider.buildRequest(
        request,
        userPromptId,
      ) as unknown as Record<string, unknown>;
      // Unlike DeepSeek (which remaps xhigh -> max), GLM keeps the raw tier.
      // DeepSeek（xhigh を max に読み替える）とは異なり、GLM は元の段階をそのまま使う。
      expect(result['reasoning_effort']).toBe('xhigh');
      expect(result['reasoning']).toBeUndefined();
    });

    it('keeps medium verbatim rather than collapsing to high', () => {
      const provider = makeProvider();
      const request = {
        model: 'glm-5.2',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: { effort: 'medium' },
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;

      const result = provider.buildRequest(
        request,
        userPromptId,
      ) as unknown as Record<string, unknown>;
      expect(result['reasoning_effort']).toBe('medium');
    });

    it('does not clobber a user-set top-level reasoning_effort', () => {
      const provider = makeProvider();
      const request = {
        model: 'glm-5.2',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: { effort: 'low' },
        reasoning_effort: 'max',
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;

      const result = provider.buildRequest(
        request,
        userPromptId,
      ) as unknown as Record<string, unknown>;
      expect(result['reasoning_effort']).toBe('max');
    });

    it('does not reshape when the hostname is not a GLM endpoint', () => {
      const provider = makeProvider({
        baseUrl: 'https://my-vllm.example.com/v1',
        model: 'glm-4.6',
      });
      const request = {
        model: 'glm-4.6',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: { effort: 'high' },
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;

      const result = provider.buildRequest(
        request,
        userPromptId,
      ) as unknown as Record<string, unknown>;
      expect(result['reasoning_effort']).toBeUndefined();
      expect(result['reasoning']).toEqual({ effort: 'high' });
    });

    it('leaves requests without reasoning untouched', () => {
      const provider = makeProvider();
      const request = {
        model: 'glm-5.2',
        messages: [{ role: 'user', content: 'hi' }],
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;

      const result = provider.buildRequest(
        request,
        userPromptId,
      ) as unknown as Record<string, unknown>;
      expect(result['reasoning_effort']).toBeUndefined();
    });
  });
});
