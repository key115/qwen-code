/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { determineProvider } from '../index.js';
import { MiMoOpenAICompatibleProvider } from './mimo.js';

// 【補足】このファイルの役割: ./mimo.ts（Xiaomi MiMo 向け MiMoOpenAICompatibleProvider）のテスト。
// 検証対象は次の 3 点:
// 1. ../index.ts の determineProvider() による選択（ホスト名 xiaomimimo.com 系、またはモデル名 'mimo-' 始まり）
// 2. getRequestContextOverrides() による splitToolMedia の既定値（true）と明示設定の尊重
//    （値は ../pipeline.ts 経由で ../converter.ts に渡り、ツール結果中の画像等を別メッセージに分ける）
// 3. buildRequest() が全アシスタントメッセージに reasoning_content（無ければ空文字）を補うこと
//    （MiMo の思考モード API は過去ターンの reasoning_content を要求するため）

// 【補足】Config の部分モック。プロバイダーのコンストラクターが呼ぶメソッドだけを用意する。
function createCliConfig(): Config {
  return {
    getCliVersion: vi.fn().mockReturnValue('1.0.0'),
    getProxy: vi.fn().mockReturnValue(undefined),
  } as unknown as Config;
}

// 【補足】MiMo の Token Plan 用ホスト（token-plan-cn.xiaomimimo.com）を既定値とした設定を作る。
// `overrides = {}` は既定引数（Java には無い構文）。
function createProviderConfig(
  overrides: Partial<ContentGeneratorConfig> = {},
): ContentGeneratorConfig {
  return {
    apiKey: 'test-api-key',
    baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    model: 'mimo-v2.5-pro',
    ...overrides,
  } as ContentGeneratorConfig;
}

describe('MiMoOpenAICompatibleProvider', () => {
  // 【補足】プロバイダー選択: xiaomimimo.com のサブドメイン → MiMo プロバイダー。
  it('is selected for Xiaomi MiMo hostnames', () => {
    const provider = determineProvider(
      createProviderConfig(),
      createCliConfig(),
    );

    expect(provider).toBeInstanceOf(MiMoOpenAICompatibleProvider);
  });

  // 【補足】公式 API ホストならモデル名が任意のエイリアスでも MiMo と判定される（ホスト名優先）。
  it('is selected for official API hostnames', () => {
    const provider = determineProvider(
      createProviderConfig({
        baseUrl: 'https://api.xiaomimimo.com/v1',
        model: 'custom-model-alias',
      }),
      createCliConfig(),
    );

    expect(provider).toBeInstanceOf(MiMoOpenAICompatibleProvider);
  });

  // 【補足】独自ゲートウェイでも、モデル名が 'mimo-' で始まれば（大文字小文字は無視）MiMo と判定される。
  it('is selected for MiMo model names behind custom gateways', () => {
    const provider = determineProvider(
      createProviderConfig({
        baseUrl: 'https://gateway.example.com/v1',
        model: 'MiMo-V2.5-Pro',
      }),
      createCliConfig(),
    );

    expect(provider).toBeInstanceOf(MiMoOpenAICompatibleProvider);
  });

  // 【補足】xiaomimimo.com を途中に含むだけのなりすましホストは MiMo 扱いしない。
  it('does not match hostile hostnames containing xiaomimimo.com', () => {
    const provider = determineProvider(
      createProviderConfig({
        baseUrl: 'https://api.xiaomimimo.com.evil.example/v1',
        model: 'gpt-4o',
      }),
      createCliConfig(),
    );

    expect(provider).not.toBeInstanceOf(MiMoOpenAICompatibleProvider);
  });

  // 【補足】splitToolMedia 未設定時は true が返る（MiMo の厳格な chat API 向けの互換対応）。
  // `getRequestContextOverrides?.()` はメソッドが無ければ呼ばずに undefined を返すオプショナル呼び出し
  // （インターフェース上でこのメソッドが任意実装のため）。
  it('splits tool-result media by default for strict MiMo chat requests', () => {
    const provider = determineProvider(
      createProviderConfig(),
      createCliConfig(),
    );

    expect(provider.getRequestContextOverrides?.()).toEqual({
      splitToolMedia: true,
    });
  });

  // 【補足】ユーザーが splitToolMedia: false を明示した場合はその値を尊重する。
  it('preserves an explicit splitToolMedia override', () => {
    const provider = determineProvider(
      createProviderConfig({ splitToolMedia: false }),
      createCliConfig(),
    );

    expect(provider.getRequestContextOverrides?.()).toEqual({
      splitToolMedia: false,
    });
  });

  // 【補足】ツール呼び出しを含むアシスタントメッセージに reasoning_content が無い場合、
  // 空文字 '' が補われることを検証する（【推測】フィールド欠落で API がリクエストを拒否するのを防ぐ）。
  it('injects empty reasoning_content on tool-calling assistant turns missing it', () => {
    const provider = determineProvider(
      createProviderConfig(),
      createCliConfig(),
    );
    const request: OpenAI.Chat.ChatCompletionCreateParams = {
      model: 'mimo-v2.5-pro',
      messages: [
        { role: 'user', content: 'list markdown files' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'glob', arguments: '{"pattern":"**/*.md"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'Found 2 files' },
      ],
    };

    const result = provider.buildRequest(request, 'prompt-123');
    const assistant = result.messages?.[1] as {
      reasoning_content?: string;
    };

    expect(assistant.reasoning_content).toBe('');
  });

  // 【補足】既に reasoning_content がある場合は空文字で上書きせず、そのまま送ることを検証する。
  it('preserves existing reasoning_content on tool-calling assistant turns', () => {
    const provider = determineProvider(
      createProviderConfig(),
      createCliConfig(),
    );
    const request = {
      model: 'mimo-v2.5-pro',
      messages: [
        { role: 'user' as const, content: 'list markdown files' },
        {
          role: 'assistant' as const,
          content: '',
          reasoning_content: 'I should search the repository.',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function' as const,
              function: { name: 'glob', arguments: '{"pattern":"**/*.md"}' },
            },
          ],
        },
      ],
    } as unknown as OpenAI.Chat.ChatCompletionCreateParams;

    const result = provider.buildRequest(request, 'prompt-123');
    const assistant = result.messages?.[1] as {
      reasoning_content?: string;
    };

    expect(assistant.reasoning_content).toBe('I should search the repository.');
  });

  // 【補足】ツール呼び出しを含まない通常のアシスタント応答にも空の reasoning_content が補われる
  // （ツール呼び出しの有無に関係なく全アシスタントメッセージが対象）。
  it('injects empty reasoning_content on assistant turns without tool calls', () => {
    const provider = determineProvider(
      createProviderConfig(),
      createCliConfig(),
    );
    const request: OpenAI.Chat.ChatCompletionCreateParams = {
      model: 'mimo-v2.5-pro',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
    };

    const result = provider.buildRequest(request, 'prompt-123');
    const assistant = result.messages?.[1] as {
      reasoning_content?: string;
    };

    expect(assistant.reasoning_content).toBe('');
  });
});
