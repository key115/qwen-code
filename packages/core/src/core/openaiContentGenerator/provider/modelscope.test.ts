/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type OpenAI from 'openai';
import { ModelScopeOpenAICompatibleProvider } from './modelscope.js';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';

// 【補足】このファイルの役割: ./modelscope.ts（ModelScopeOpenAICompatibleProvider）のテスト。
// 1. isModelScopeProvider(): baseUrl のホスト名が modelscope.cn 系かの判定
//    （../index.ts の determineProvider() がプロバイダー選択に使う）
// 2. buildRequest(): ModelScope は非ストリーミング時の stream_options を受け付けないため、
//    stream が true でなければ stream_options を削除すること
// `vi.mock('openai')` は openai パッケージ全体を自動モックに置き換え、実際の HTTP クライアントを
// 生成しないようにしている（このテストでは API を呼ばないので安全策の意味合い）。
vi.mock('openai');

describe('ModelScopeOpenAICompatibleProvider', () => {
  let provider: ModelScopeOpenAICompatibleProvider;
  let mockContentGeneratorConfig: ContentGeneratorConfig;
  let mockCliConfig: Config;

  // 【補足】各テスト前にプロバイダーを新しく生成し、テスト間で状態が共有されないようにする
  // （JUnit の @BeforeEach に相当）。
  beforeEach(() => {
    mockContentGeneratorConfig = {
      apiKey: 'test-api-key',
      baseUrl: 'https://api.modelscope.cn/v1',
      model: 'qwen-max',
    } as ContentGeneratorConfig;

    mockCliConfig = {
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
    } as unknown as Config;

    provider = new ModelScopeOpenAICompatibleProvider(
      mockContentGeneratorConfig,
      mockCliConfig,
    );
  });

  describe('isModelScopeProvider', () => {
    // 【補足】modelscope.cn 本体とそのサブドメイン（api / api-inference）を ModelScope と判定する。
    it('should return true for ModelScope hostnames', () => {
      const configs = [
        { baseUrl: 'https://api-inference.modelscope.cn/v1' },
        { baseUrl: 'https://api.modelscope.cn/v1' },
        { baseUrl: 'https://modelscope.cn/v1' },
      ];

      configs.forEach((config) => {
        expect(
          ModelScopeOpenAICompatibleProvider.isModelScopeProvider(
            config as ContentGeneratorConfig,
          ),
        ).toBe(true);
      });
    });

    // 【補足】一致しないケース: 無関係なホスト、パスに modelscope を含むだけの URL、
    // modelscope.cn の後ろに別ドメインが続くなりすましホスト、URL として不正な文字列、baseUrl 未設定。
    // 文字列包含ではなくホスト名で判定していることを確認する。
    it('should return false for non-ModelScope hostnames', () => {
      const configs = [
        { baseUrl: 'https://api.openai.com/v1' },
        { baseUrl: 'https://example.com/modelscope/v1' },
        { baseUrl: 'https://modelscope.cn.evil.example/v1' },
        { baseUrl: 'not a url with modelscope' },
        { baseUrl: undefined },
      ];

      configs.forEach((config) => {
        expect(
          ModelScopeOpenAICompatibleProvider.isModelScopeProvider(
            config as ContentGeneratorConfig,
          ),
        ).toBe(false);
      });
    });
  });

  // 【補足】stream_options（ストリーミング時に usage を最後のチャンクで返させる等のオプション）の
  // 扱いを検証する。
  describe('buildRequest', () => {
    // 【補足】stream: false なら stream_options が削除される（ModelScope が非ストリーミング時の stream_options を受け付けないため）。
    it('should remove stream_options when stream is false', () => {
      const originalRequest: OpenAI.Chat.ChatCompletionCreateParams = {
        model: 'qwen-max',
        messages: [{ role: 'user', content: 'Hello!' }],
        stream: false,
        stream_options: { include_usage: true },
      };

      const result = provider.buildRequest(originalRequest, 'prompt-id');

      expect(result).not.toHaveProperty('stream_options');
    });

    // 【補足】stream: true ならトークン使用量の取得に必要な stream_options を残す。
    it('should keep stream_options when stream is true', () => {
      const originalRequest: OpenAI.Chat.ChatCompletionCreateParams = {
        model: 'qwen-max',
        messages: [{ role: 'user', content: 'Hello!' }],
        stream: true,
        stream_options: { include_usage: true },
      };

      const result = provider.buildRequest(originalRequest, 'prompt-id');

      expect(result).toHaveProperty('stream_options');
    });

    // 【補足】元から stream_options が無いリクエストでも例外にならず、プロパティも追加されない。
    it('should handle requests without stream_options', () => {
      const originalRequest: OpenAI.Chat.ChatCompletionCreateParams = {
        model: 'qwen-max',
        messages: [{ role: 'user', content: 'Hello!' }],
        stream: false,
      };

      const result = provider.buildRequest(originalRequest, 'prompt-id');

      expect(result).not.toHaveProperty('stream_options');
    });
  });
});
