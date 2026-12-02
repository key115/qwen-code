/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type OpenAI from 'openai';
import { AuthType, type ContentGeneratorConfig } from '../contentGenerator.js';
import {
  applyOfficialOpenAIPromptCaching,
  isOfficialOpenAIEndpoint,
  supportsExplicitOpenAIPromptCaching,
  supportsOpenAIPrefixCaching,
} from './prefix-caching.js';

// 【補足】このファイルの役割: ./prefix-caching.ts のユニットテスト。
// OpenAI 互換 API のプレフィックスキャッシュ（prefix caching: 前回と同じ先頭部分を再計算せず
// 安く・速く処理する仕組み）に関する以下の関数を検証する。
// - supportsOpenAIPrefixCaching: packages/core/src/services/chatCompressionService.ts が
//   キャッシュ共有前提の圧縮を使ってよいか判定するのに使う
// - isOfficialOpenAIEndpoint / supportsExplicitOpenAIPromptCaching /
//   applyOfficialOpenAIPromptCaching: ./pipeline.ts がリクエスト送信直前に
//   prompt_cache_key と明示ブレークポイント（prompt_cache_breakpoint）を付けるのに使う
// 外部 API は呼ばず、純粋関数の入出力だけを比較するのでモックは不要。

// 【補足】テスト用の最小限の ContentGeneratorConfig を作るヘルパー。
// `baseUrl?: string` は省略可能引数（Java のオーバーロードの代わりに `?` で表現する）。
function config(authType: AuthType, baseUrl?: string): ContentGeneratorConfig {
  return { model: 'test-model', authType, baseUrl };
}

// 【補足】認証方式（AuthType）だけでプレフィックスキャッシュ対象かを判定することを検証する。
// baseUrl の中身（OpenAI 公式・DeepSeek・任意のプロキシ）には依存しない点が重要。
describe('supportsOpenAIPrefixCaching', () => {
  // 【補足】`it.each([...])` は配列の各要素でテストを 1 回ずつ実行するパラメータ化テスト
  // （JUnit の @ParameterizedTest に相当）。テスト名の `%s` に要素が埋め込まれる。
  it.each([
    'https://api.openai.com/v1',
    'https://api.deepseek.com/v1',
    'https://proxy.example/v1',
  ])('accepts OpenAI-compatible endpoint %s', (baseUrl) => {
    expect(
      supportsOpenAIPrefixCaching(config(AuthType.USE_OPENAI, baseUrl)),
    ).toBe(true);
  });

  // 【補足】Gemini など OpenAI 互換でない認証方式は対象外のままであること。
  it('keeps non-OpenAI providers excluded', () => {
    expect(supportsOpenAIPrefixCaching(config(AuthType.USE_GEMINI))).toBe(
      false,
    );
  });

  // 【補足】Qwen OAuth は DashScope 側のキャッシュ経路を使うため、baseUrl が DashScope でも
  // プロキシでも true になる（既存の挙動を壊していないことの回帰テスト）。
  it('keeps Qwen OAuth on its existing DashScope path', () => {
    expect(
      supportsOpenAIPrefixCaching(
        config(
          AuthType.QWEN_OAUTH,
          'https://dashscope.aliyuncs.com/compatible-mode/v1',
        ),
      ),
    ).toBe(true);
    expect(
      supportsOpenAIPrefixCaching(
        config(AuthType.QWEN_OAUTH, 'https://proxy.example/v1'),
      ),
    ).toBe(true);
  });
});

// 【補足】公式 OpenAI API 向けのプロンプトキャッシュ処理（エンドポイント判定・モデル判定・
// リクエスト書き換え）をまとめて検証する。
describe('official OpenAI prompt caching', () => {
  // 【補足】公式エンドポイント判定の境界ケース:
  // - baseUrl 未設定 → false（未設定時は DashScope に振り分けられるため）
  // - api.openai.com → true
  // - api.openai.com.evil.test → false（前方一致ではなくホスト名の完全一致で判定していることの確認。
  //   なりすましドメインに公式向けフィールドを送らないためのセキュリティ上の検証）
  // - 認証方式が QWEN_OAUTH → URL が公式でも false
  it('recognizes only the official OpenAI API origin', () => {
    expect(isOfficialOpenAIEndpoint(config(AuthType.USE_OPENAI))).toBe(false);
    expect(
      isOfficialOpenAIEndpoint(
        config(AuthType.USE_OPENAI, 'https://api.openai.com/v1'),
      ),
    ).toBe(true);
    expect(
      isOfficialOpenAIEndpoint(
        config(AuthType.USE_OPENAI, 'https://api.openai.com.evil.test/v1'),
      ),
    ).toBe(false);
    expect(
      isOfficialOpenAIEndpoint(
        config(AuthType.QWEN_OAUTH, 'https://api.openai.com/v1'),
      ),
    ).toBe(false);
  });

  // 【補足】明示キャッシュ（explicit mode）対応モデルの判定。gpt-5.6 以上（日付サフィックスや
  // パッチ番号付きを含む）と gpt-6 は true、gpt-5 / gpt-5.5 / o4-mini は false。
  it.each([
    ['gpt-5', false],
    ['gpt-5.5', false],
    ['gpt-5.6', true],
    ['gpt-5.6.1', true],
    ['gpt-5.6-2026-08-01', true],
    ['gpt-6', true],
    ['o4-mini', false],
  ])('classifies explicit caching support for %s', (model, expected) => {
    expect(supportsExplicitOpenAIPromptCaching(model)).toBe(expected);
  });

  // 【補足】GPT-5.6 + cacheSharing=true（圧縮リクエスト）の典型ケース。
  // - prompt_cache_key が `qwen-code:<sessionId>` になる
  // - prompt_cache_options.mode が 'explicit' になる
  // - 末尾の圧縮指示を除いた user/tool メッセージ（index 1 と 3）の content が
  //   文字列から text パート配列に変換され、prompt_cache_breakpoint が付く
  // - 末尾の圧縮指示（compression directive）は文字列のまま変更されない
  // `as OpenAI.Chat.ChatCompletionCreateParams` は型アサーション（Java のキャストに近いが、
  // 実行時チェックは行わない）。テスト用のリテラルを SDK の型に合わせるために使っている。
  it('adds a stable key and marks reusable boundaries for GPT-5.6 compression', () => {
    const request = {
      model: 'gpt-5.6',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'main request' },
        { role: 'assistant', content: 'calling a tool' },
        { role: 'tool', tool_call_id: 'call-1', content: 'tool result' },
        { role: 'assistant', content: 'main response' },
        { role: 'user', content: 'compression directive' },
      ],
    } as OpenAI.Chat.ChatCompletionCreateParams;

    const result = applyOfficialOpenAIPromptCaching(
      request,
      'session-123',
      true,
    ) as OpenAI.Chat.ChatCompletionCreateParams & {
      prompt_cache_options?: { mode?: string };
    };

    expect(result.prompt_cache_key).toBe('qwen-code:session-123');
    expect(result.prompt_cache_options).toEqual({ mode: 'explicit' });
    expect(result.messages[1]?.content).toEqual([
      {
        type: 'text',
        text: 'main request',
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
    ]);
    expect(result.messages[3]?.content).toEqual([
      {
        type: 'text',
        text: 'tool result',
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
    ]);
    expect(result.messages.at(-1)?.content).toBe('compression directive');
  });

  // 【補足】明示キャッシュ非対応モデル（gpt-5.5）では prompt_cache_key だけ付け、
  // 未対応フィールド（prompt_cache_options / prompt_cache_breakpoint）は送らない。
  // 未対応フィールドを送ると API エラーになりうるため、自動キャッシュに任せることを確認する。
  it('uses automatic caching without unsupported fields on older models', () => {
    const request = {
      model: 'gpt-5.5',
      messages: [
        { role: 'user', content: 'main request' },
        { role: 'assistant', content: 'main response' },
        { role: 'user', content: 'compression directive' },
      ],
    } as OpenAI.Chat.ChatCompletionCreateParams;

    const result = applyOfficialOpenAIPromptCaching(
      request,
      'session-123',
      true,
    ) as OpenAI.Chat.ChatCompletionCreateParams & {
      prompt_cache_options?: unknown;
    };

    expect(result.prompt_cache_key).toBe('qwen-code:session-123');
    expect(result.prompt_cache_options).toBeUndefined();
    expect(result.messages).toEqual(request.messages);
  });

  // 【補足】末尾の圧縮指示より前に user/tool メッセージが無い（system のみ）場合、
  // ブレークポイントを 1 つも置けないので explicit モードにもしないことを検証する。
  it('does not enable explicit mode without a reusable boundary', () => {
    const request = {
      model: 'gpt-5.6',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'compression directive' },
      ],
    } as OpenAI.Chat.ChatCompletionCreateParams;

    const result = applyOfficialOpenAIPromptCaching(
      request,
      'session-123',
      true,
    ) as OpenAI.Chat.ChatCompletionCreateParams & {
      prompt_cache_options?: unknown;
    };

    expect(result.prompt_cache_key).toBe('qwen-code:session-123');
    expect(result.prompt_cache_options).toBeUndefined();
    expect(result.messages).toEqual(request.messages);
  });

  // 【補足】第 4 引数 cacheKeyPartition（サブエージェント ID）を渡すと、キャッシュキーが
  // `qwen-code:<sessionId>:<agentId>` になる。メインエージェントとサブエージェントは
  // プロンプトの先頭が異なるため、キャッシュ空間を分けてヒット率の低下を防ぐ意図。
  it('partitions a session cache key by subagent identity', () => {
    const request = {
      model: 'gpt-5.6',
      messages: [{ role: 'user', content: 'subagent request' }],
    } as OpenAI.Chat.ChatCompletionCreateParams;

    const result = applyOfficialOpenAIPromptCaching(
      request,
      'session-123',
      false,
      'Explore-a1b2c3d4',
    );

    expect(result.prompt_cache_key).toBe(
      'qwen-code:session-123:Explore-a1b2c3d4',
    );
  });

  // 【補足】対応モデルでも cacheSharing=false（圧縮ではない通常リクエスト）なら
  // キャッシュキーだけ付け、メッセージは書き換えない。
  it('does not rewrite regular GPT-5.6 requests', () => {
    const request = {
      model: 'gpt-5.6',
      messages: [
        { role: 'user', content: 'main request' },
        { role: 'assistant', content: 'main response' },
        { role: 'user', content: 'next request' },
      ],
    } as OpenAI.Chat.ChatCompletionCreateParams;

    const result = applyOfficialOpenAIPromptCaching(
      request,
      'session-123',
      false,
    ) as OpenAI.Chat.ChatCompletionCreateParams & {
      prompt_cache_options?: unknown;
    };

    expect(result.prompt_cache_key).toBe('qwen-code:session-123');
    expect(result.prompt_cache_options).toBeUndefined();
    expect(result.messages).toEqual(request.messages);
  });

  // 【補足】リクエストに既に prompt_cache_key があれば、それを上書きしないことを検証する。
  // 【推測】ユーザー設定のカスタムリクエストパラメータ等で指定したキーを尊重するため。
  it('preserves an existing prompt cache key', () => {
    const request = {
      model: 'gpt-5.6',
      messages: [{ role: 'user', content: 'main request' }],
      prompt_cache_key: 'custom-cache-key',
    } as OpenAI.Chat.ChatCompletionCreateParams & {
      prompt_cache_key: string;
    };

    const result = applyOfficialOpenAIPromptCaching(
      request,
      'session-123',
      false,
    );

    expect(result.prompt_cache_key).toBe('custom-cache-key');
  });

  // 【補足】ブレークポイントは末尾側から最大 2 か所（EXPLICIT_BREAKPOINT_COUNT）だけ。
  // 古い user/tool（index 1, 3）は文字列のまま、新しい側（index 5, 7）にだけ付くことを確認する。
  it('marks only the two most recent reusable boundaries', () => {
    const request = {
      model: 'gpt-5.6',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'old request' },
        { role: 'assistant', content: 'old tool call' },
        { role: 'tool', tool_call_id: 'call-1', content: 'old tool result' },
        { role: 'assistant', content: 'middle response' },
        { role: 'user', content: 'recent request' },
        { role: 'assistant', content: 'recent tool call' },
        {
          role: 'tool',
          tool_call_id: 'call-2',
          content: 'recent tool result',
        },
        { role: 'user', content: 'compression directive' },
      ],
    } as OpenAI.Chat.ChatCompletionCreateParams;

    const result = applyOfficialOpenAIPromptCaching(
      request,
      'session-123',
      true,
    );

    expect(result.messages[1]?.content).toBe('old request');
    expect(result.messages[3]?.content).toBe('old tool result');
    expect(result.messages[5]?.content).toEqual([
      {
        type: 'text',
        text: 'recent request',
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
    ]);
    expect(result.messages[7]?.content).toEqual([
      {
        type: 'text',
        text: 'recent tool result',
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
    ]);
  });

  // 【補足】content がすでにパート配列の場合は、最後のパートにだけマーカーを付け、
  // それ以前のパートは変更しないことを検証する。
  it('marks the last part of array content at a reusable boundary', () => {
    const request = {
      model: 'gpt-5.6',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'first part' },
            { type: 'text', text: 'last part' },
          ],
        },
        { role: 'assistant', content: 'main response' },
        { role: 'user', content: 'compression directive' },
      ],
    } as OpenAI.Chat.ChatCompletionCreateParams;

    const result = applyOfficialOpenAIPromptCaching(
      request,
      'session-123',
      true,
    );

    expect(result.messages[0]?.content).toEqual([
      { type: 'text', text: 'first part' },
      {
        type: 'text',
        text: 'last part',
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
    ]);
  });
});
