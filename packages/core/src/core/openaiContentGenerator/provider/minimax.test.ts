/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { determineProvider } from '../index.js';
import { MiniMaxOpenAICompatibleProvider } from './minimax.js';

// 【補足】このファイルの役割: ./minimax.ts（MiniMaxOpenAICompatibleProvider）のテスト。
// 検証対象:
// 1. isMiniMaxProvider(): 既知ホスト（api.minimaxi.com / api.minimax.io）の完全一致と、
//    .minimaxi.com / .minimax.io のサフィックス一致によるホスト名判定
// 2. getResponseParsingOptions(): content 中の <think>…</think> 形式の思考タグを解析する設定
//    （../converter.ts が参照）
// 3. ../index.ts の determineProvider() でこのプロバイダーが選ばれること
// 4. buildRequest(): 引数なしツールに空のオブジェクトスキーマを注入すること（#11834 対策）

describe('MiniMaxOpenAICompatibleProvider', () => {
  // 【補足】Config の部分モック（コンストラクターが参照する getCliVersion / getProxy だけ用意）。
  const mockCliConfig = {
    getCliVersion: vi.fn().mockReturnValue('1.0.0'),
    getProxy: vi.fn().mockReturnValue(undefined),
  } as unknown as Config;

  // 【補足】baseUrl が渡されたときだけ baseUrl プロパティを含めた設定を作る。
  // `...(cond ? { baseUrl } : {})` は条件付きでプロパティを足すスプレッドの定番イディオム。
  function createConfig(baseUrl?: string): ContentGeneratorConfig {
    return {
      model: 'MiniMax-M2.7',
      apiKey: 'test-api-key',
      ...(baseUrl ? { baseUrl } : {}),
    } as ContentGeneratorConfig;
  }

  // 【補足】ホスト名による MiniMax 判定のテスト群。
  describe('isMiniMaxProvider', () => {
    // 【補足】中国向け公式ホスト api.minimaxi.com を認識する。
    it('matches the official OpenAI-compatible MiniMax API host', () => {
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://api.minimaxi.com/v1'),
        ),
      ).toBe(true);
    });

    // 【補足】国際版の公式ホスト api.minimax.io を認識する。
    it('matches the official international OpenAI-compatible MiniMax API host', () => {
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://api.minimax.io/v1'),
        ),
      ).toBe(true);
    });

    it('matches known hosts via exact match (api.minimaxi.com)', () => {
      // Exact match on the well-known host, not suffix-based
      // 既知ホストに対する完全一致での判定（サフィックス一致ではない）
      // 【補足】URL にパス（/chat/completions）が付いていてもホスト名だけで判定されることも確認している。
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://api.minimaxi.com/v1/chat/completions'),
        ),
      ).toBe(true);
    });

    it('matches known hosts via exact match (api.minimax.io)', () => {
      // Exact match on the well-known host, not suffix-based
      // 既知ホストに対する完全一致での判定（サフィックス一致ではない）
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://api.minimax.io/v1/chat/completions'),
        ),
      ).toBe(true);
    });

    // 【補足】gateway.minimaxi.com や custom.api.minimax.io のようなサブドメインも
    // サフィックス一致（*.minimaxi.com / *.minimax.io）で MiniMax と判定される。
    it('matches MiniMax subdomain hosts via wildcard suffix', () => {
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://gateway.minimaxi.com/v1'),
        ),
      ).toBe(true);
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://api.minimaxi.com/v1/chat/completions'),
        ),
      ).toBe(true);
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://custom.api.minimax.io/v1'),
        ),
      ).toBe(true);
    });

    it('matches custom proxy subdomains via suffix fallback', () => {
      // Suffix matching intentionally matches any subdomain under
      // minimaxi.com / minimax.io to support custom MiniMax deployments.
      //
      // 日本語
      // サフィックス一致は、カスタムの MiniMax デプロイを支えるため、意図的に
      // minimaxi.com / minimax.io 配下の任意のサブドメインに一致させている。
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://my-proxy.minimaxi.com/v1'),
        ),
      ).toBe(true);
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://custom-gateway.minimax.io/v1'),
        ),
      ).toBe(true);
    });

    // 【補足】一致しないケース: 無関係なホスト、サブドメインの無い裸ドメイン
    // （minimaxi.com / minimax.io。既知ホストでもなく `.minimaxi.com` サフィックスにも一致しない）、
    // URL として不正な文字列、baseUrl 未設定。
    it('does not match unrelated or invalid URLs', () => {
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://api.openai.com/v1'),
        ),
      ).toBe(false);
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://minimaxi.com/v1'),
        ),
      ).toBe(false);
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('https://minimax.io/v1'),
        ),
      ).toBe(false);
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(
          createConfig('not a url'),
        ),
      ).toBe(false);
      expect(
        MiniMaxOpenAICompatibleProvider.isMiniMaxProvider(createConfig()),
      ).toBe(false);
    });
  });

  // 【補足】MiniMax は思考テキストを content 中の <think>…</think> タグで返すため、
  // タグ形式の思考解析（taggedThinkingTags）を有効にすることを検証する。
  it('enables tagged thinking response parsing', () => {
    const provider = new MiniMaxOpenAICompatibleProvider(
      createConfig('https://api.minimaxi.com/v1'),
      mockCliConfig,
    );

    expect(provider.getResponseParsingOptions()).toEqual({
      taggedThinkingTags: true,
    });
  });

  // 【補足】ファクトリー関数 determineProvider() が MiniMax のホストでこのクラスを返すこと。
  it('is selected by the OpenAI-compatible provider factory', () => {
    const provider = determineProvider(
      createConfig('https://api.minimax.io/v1'),
      mockCliConfig,
    );

    expect(provider).toBeInstanceOf(MiniMaxOpenAICompatibleProvider);
  });

  // 【補足】ツール定義のスキーマ補正のテスト群。MiniMax は parameters の無い function ツールを
  // `400 invalid params, function parameters is empty (2013)` で拒否する（#11834）。
  describe('buildRequest', () => {
    // 【補足】指定したツール一覧だけを持つ最小のリクエストを buildRequest() に通すヘルパー。
    function buildWithTools(
      tools: OpenAI.Chat.ChatCompletionTool[],
    ): OpenAI.Chat.ChatCompletionCreateParams {
      const provider = new MiniMaxOpenAICompatibleProvider(
        createConfig('https://api.minimaxi.com/v1'),
        mockCliConfig,
      );
      return provider.buildRequest(
        {
          model: 'MiniMax-M3',
          messages: [{ role: 'user', content: 'Hello' }],
          tools,
        },
        'prompt-id',
      );
    }

    // 【補足】parameters キー自体が無いツールに `{ type: 'object', properties: {} }` が補われる。
    it('injects an empty schema on zero-argument tools', () => {
      const result = buildWithTools([
        {
          type: 'function',
          function: { name: 'cron_list', description: 'desc' },
        },
      ]);

      expect(result.tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'cron_list',
            description: 'desc',
            parameters: { type: 'object', properties: {} },
          },
        },
      ]);
    });

    it('injects the schema when the converter left parameters present-but-undefined', () => {
      // converter.ts emits parameterless tools with `parameters: undefined`
      // (key present); the injection predicate must test the value, not key
      // presence, or the production shape stops receiving the fix.
      //
      // 日本語
      // converter.ts は引数なしツールを `parameters: undefined`（キーは存在する）で出力する。
      // 注入の判定条件はキーの有無ではなく値を調べなければならない。そうしないと
      // 本番で実際に出力される形に修正が適用されなくなる。
      // 【補足】JS では `'parameters' in obj` は true だが値は undefined、という状態がありうる
      // （Java の Map に null 値を put した状態に近い）。
      const result = buildWithTools([
        {
          type: 'function',
          function: {
            name: 'cron_status',
            description: 'desc',
            parameters: undefined,
          },
        },
      ]);

      expect(result.tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'cron_status',
            description: 'desc',
            parameters: { type: 'object', properties: {} },
          },
        },
      ]);
    });

    // 【補足】スキーマを宣言済みのツールは変更せずそのまま送ることを検証する（過剰な書き換えの防止）。
    it('passes a tool with a declared schema through unchanged', () => {
      const schema = {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      };

      const result = buildWithTools([
        {
          type: 'function',
          function: { name: 'read_file', description: 'd', parameters: schema },
        },
      ]);

      expect(result.tools).toEqual([
        {
          type: 'function',
          function: { name: 'read_file', description: 'd', parameters: schema },
        },
      ]);
    });
  });
});
