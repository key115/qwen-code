/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./utils.ts の共有ヘルパーのテスト。
// - filterIsolatedModelOverrides: 単発試行（singleAttempt）時だけ、リクエストの中核を変える上書きキーを除外するか
// - stripReasoningContent: 送信境界で reasoning_content を除去し、推論だけの assistant メッセージを省くか
// 最後のケースでは実プロバイダー（Mistral / Cerebras）の buildRequest() 経由でも同じ挙動になることを確認する。
import { describe, expect, it } from 'vitest';
import type OpenAI from 'openai';
import type { Config } from '../../../config/config.js';
import { retryContext } from '../../../utils/retryContext.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import type { ExtendedChatCompletionAssistantMessageParam } from '../converter.js';
import { CerebrasOpenAICompatibleProvider } from './cerebras.js';
import { MistralOpenAICompatibleProvider } from './mistral.js';
import {
  filterIsolatedModelOverrides,
  stripReasoningContent,
} from './utils.js';

// 【補足】AssistantPayload は assistant メッセージから role を除いた全フィールドを任意化（Partial）し、
// 未知の拡張フィールド provider_payload を加えた型。「推論以外の中身があれば保持される」ケース表に使う。
type Message = OpenAI.Chat.ChatCompletionMessageParam;
type AssistantPayload = Partial<
  Omit<ExtendedChatCompletionAssistantMessageParam, 'role'>
> & { provider_payload?: { opaque: string } };

// 【補足】retryContext.run(...) の中（AsyncLocalStorage に singleAttempt: true を入れた状態）で呼ぶと
// models / plugins / background が除外され temperature だけ残ること、
// 外で呼ぶと同じオブジェクト（toBe＝参照の同一性）がそのまま返ることを検証する。
it('strips configured model fallback, hosted plugins, and background execution from isolated calls', () => {
  const overrides = {
    models: ['fallback-model'],
    plugins: [{ id: 'web' }],
    background: true,
    temperature: 0.2,
  };
  const isolated = retryContext.run(
    {
      attempt: 1,
      retryTotalDelayMs: 0,
      requestSetupMs: 0,
      singleAttempt: true,
    },
    () => filterIsolatedModelOverrides(overrides),
  );

  expect(isolated).toEqual({ temperature: 0.2 });
  expect(filterIsolatedModelOverrides(overrides)).toBe(overrides);
});

describe('stripReasoningContent', () => {
  // 【補足】content が「空」とみなされる 4 パターン（undefined / null / '' / []）では、推論しかない
  // assistant メッセージは丸ごと省かれる（[] を返す）。入力オブジェクトが変更されないことも確認する。
  // it.each は表駆動テスト（JUnit の @ParameterizedTest に相当）で、$content はタイトルへの値埋め込み。
  it.each([
    { content: undefined },
    { content: null },
    { content: '' },
    { content: [] },
  ])(
    'drops a reasoning-only assistant segment with $content',
    ({ content }) => {
      const message = {
        role: 'assistant',
        content,
        reasoning_content: 'Let me reconsider.',
      } as Message;
      const before = structuredClone(message);

      expect(stripReasoningContent(message)).toEqual([]);
      expect(message).toEqual(before);
    },
  );

  // 【補足】可視テキスト（空白 1 文字を含む）・tool_calls・function_call・audio・refusal・未知の拡張フィールドなど、
  // 推論以外の中身が 1 つでもあれば、メッセージは残して reasoning_content だけを除く。
  // %j は値を JSON としてテスト名に埋め込む書式指定子。
  it.each<AssistantPayload>([
    { content: 'Visible answer' },
    { content: ' ' },
    { content: [{ type: 'text', text: 'Visible answer' }] },
    {
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{}' },
        },
      ],
    },
    { function_call: { name: 'read_file', arguments: '{}' } },
    { audio: { id: 'audio_1' } },
    { refusal: 'I cannot help with that.' },
    { provider_payload: { opaque: 'keep' } },
  ])('preserves assistant payload %j', (payload) => {
    const message: ExtendedChatCompletionAssistantMessageParam = {
      role: 'assistant',
      content: null,
      ...payload,
      reasoning_content: 'Reasoning to remove.',
    };
    const before = structuredClone(message);

    expect(stripReasoningContent(message)).toEqual([
      { role: 'assistant', content: null, ...payload },
    ]);
    expect(message).toEqual(before);
  });

  // 【補足】履歴に flatMap で適用したとき、推論専用メッセージ（name や空 tool_calls しか持たないものも含む）
  // だけが抜け、残りの順序が保たれることを検証する。
  it('removes only reasoning-only segments from ordered history', () => {
    const messages = [
      { role: 'user', content: 'Check the file.' },
      {
        role: 'assistant',
        content: '',
        name: 'agent',
        tool_calls: [],
        reasoning_content: 'First thought.',
      },
      { role: 'assistant', content: 'I will check it.' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Second thought.',
      },
      { role: 'assistant', content: 'Here is the result.' },
    ] as Message[];
    const before = structuredClone(messages);

    expect(messages.flatMap(stripReasoningContent)).toEqual([
      messages[0],
      messages[2],
      messages[4],
    ]);
    expect(messages).toEqual(before);
  });

  // 【補足】推論テキストが無い・空・null の場合は「推論専用」と判定しない。元から空の assistant
  // メッセージは消さず、reasoning_content キーだけ取り除く（キーが無ければそのまま）。
  it.each([{}, { reasoning_content: '' }, { reasoning_content: null }])(
    'keeps a pre-existing empty assistant without populated reasoning: %j',
    (reasoning) => {
      const message = {
        role: 'assistant',
        content: '',
        ...reasoning,
      } as Message;

      expect(stripReasoningContent(message)).toEqual([
        { role: 'assistant', content: '' },
      ]);
    },
  );

  // 【補足】assistant 以外（ここでは user）は、内容が空でも消さずにフィールド除去だけ行う。
  it('does not drop other roles when stripping an unexpected reasoning field', () => {
    const message = {
      role: 'user',
      content: '',
      reasoning_content: 'Unexpected extension.',
    } as Message;

    expect(stripReasoningContent(message)).toEqual([
      { role: 'user', content: '' },
    ]);
  });

  // 【補足】実際に stripReasoningContent を使う Mistral / Cerebras プロバイダーの buildRequest() で、
  // 推論専用メッセージが送信リクエストから消え、入力履歴は書き換えられないことを確認する。
  it.each([
    { Provider: MistralOpenAICompatibleProvider, host: 'api.mistral.ai' },
    { Provider: CerebrasOpenAICompatibleProvider, host: 'api.cerebras.ai' },
  ])(
    'omits empty reasoning segments at the $host boundary',
    ({ Provider, host }) => {
      const provider = new Provider(
        {
          apiKey: 'test-key',
          baseUrl: `https://${host}/v1`,
          model: 'strict-chat',
        } as ContentGeneratorConfig,
        { getCliVersion: () => 'test' } as Config,
      );
      const messages = [
        { role: 'user', content: 'Check the file.' },
        { role: 'assistant', content: '', reasoning_content: 'Thinking.' },
        { role: 'assistant', content: 'I will check it.' },
      ] as Message[];
      const before = structuredClone(messages);

      const result = provider.buildRequest(
        { model: 'strict-chat', messages },
        'test-prompt',
      );

      expect(result.messages).toEqual([messages[0], messages[2]]);
      expect(messages).toEqual(before);
    },
  );
});
