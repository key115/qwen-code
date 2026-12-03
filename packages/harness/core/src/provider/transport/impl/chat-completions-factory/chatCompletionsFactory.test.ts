/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Chat Completions 形式（`/chat/completions`）向けの変換ファクトリーを検証するユニットテスト。
// - buildChatCompletionsStreamReq()（request/chatCompletionsStreamReqFactory.ts）:
//   プロバイダー共通のリクエスト型 ModelStreamRequest を、Chat Completions の JSON ボディ（messages, tools, max_tokens 等）へ変換する。
// - buildChatCompletionsStreamEvents()（response/chatCompletionsStreamRespFactory.ts）:
//   ストリーミング応答のチャンク（ChatCompletionChunk）列を、共通のストリームイベント（content_block_start/stop, message_delta 等）へ変換する。
// 特に重要なのがプロンプトキャッシュ（prompt caching）: プロバイダーは「前回と先頭が一致するプロンプト」を
// キャッシュから再利用して料金と待ち時間を減らす。そのため、会話が進んでキャッシュ断点（cache_control を付ける位置）が
// 後ろへ移動しても、過去のメッセージ本文が 1 バイトも変わらない（文字列 ⇔ 配列の形も変わらない）ことが必須になる。
// describe/it 名は中国語の文字列リテラル（変更不可）なので、各テストの直前に日本語訳を付けている。
import { describe, expect, it } from 'vitest';
import type { ChatCompletionChunk } from 'openai/resources/chat/completions';
import type { Model, ModelConfig } from '../../../model/model.js';
import type {
  ModelPrompt,
  ModelStreamRequest,
} from '../../../modelStreamRequest.js';
import type { ModelStreamEvent } from '../../../event/modelStreamEvent.js';
import { DefaultModelStreamAggregator } from '../../../aggregate/defaultModelStreamAggregator.js';
import { applyPromptCachePolicy } from '../../../impl/customPromptCache.js';
import {
  convertMessages,
  normalizeMessagesForAPI,
} from '../../../../protocol/provider/request-converter.js';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../../../../protocol/transcript/conversions.js';
import { buildChatCompletionsStreamReq } from './request/chatCompletionsStreamReqFactory.js';
import { buildChatCompletionsStreamEvents } from './response/chatCompletionsStreamRespFactory.js';

// 【補足】テスト用モデル: ツール・画像（vision）・推論（effort は low/high）に対応し、コンテキスト上限 200k トークン。
const model: Model = {
  source: 'local',
  key: 'example',
  displayName: 'Example',
  capabilities: {
    tools: true,
    vision: true,
    reasoning: { supported: true, supportedEfforts: ['low', 'high'] },
    contextWindows: [],
  },
  limits: { maxContextTokens: 200_000 },
};

// 【補足】プロンプトと設定から ModelStreamRequest を組み立てるヘルパー。resolution は「選ばれたモデルと補正済み設定」の組。
function req(
  prompt: Partial<ModelPrompt>,
  config: ModelConfig = {},
  selectedModel = model,
): ModelStreamRequest {
  return {
    resolution: { model: selectedModel, config },
    prompt: { messages: [], ...prompt },
  };
}

// 【補足】チャンク配列を非同期ジェネレーター（async function*）で 1 つずつ流し込み、変換後のイベントを配列に集める。
// 実際の SDK ストリームも AsyncIterable なので、それを模している。`for await` は非同期イテレーターを順に待ちながら回す構文。
async function collect(
  chunks: ReadonlyArray<Partial<ChatCompletionChunk>>,
): Promise<ModelStreamEvent[]> {
  async function* frames() {
    for (const chunk of chunks) yield chunk as ChatCompletionChunk;
  }
  const events: ModelStreamEvent[] = [];
  for await (const event of buildChatCompletionsStreamEvents(frames())) {
    events.push(event);
  }
  return events;
}

// 【補足】イベント列を本番と同じ集約器（DefaultModelStreamAggregator）に通し、最終的なアシスタントメッセージを得る。
function aggregate(events: readonly ModelStreamEvent[]) {
  const aggregator = new DefaultModelStreamAggregator();
  for (const event of events) aggregator.process(event);
  return aggregator.getResult();
}

// 【補足】JSON.stringify の replacer で cache_control キーを全て取り除いたコピーを作る。
// 「キャッシュ断点の印を除けば中身が同一か」を比較するために使う。
function withoutCacheControl(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, entry) =>
      key === 'cache_control' ? undefined : entry,
    ),
  );
}

describe('buildChatCompletionsStreamReq', () => {
  // 【補足】訳: 「連続リクエスト、provider キャッシュ有効=%s」。キャッシュ方針の有効/無効の両方で同じ検証を行う。
  describe.each([true, false])('连续请求，provider 缓存开启=%s', (enabled) => {
    // 【補足】ツール結果の content のバリエーション（訳: 文字列 / 空文字列 / 単一テキストブロック / 複数テキストブロック / 画像混在 / 空配列）。
    it.each([
      { name: '字符串', content: 'read output' },
      { name: '空字符串', content: '' },
      { name: '单个文本块', content: [{ type: 'text', text: 'one' }] },
      {
        name: '多个文本块',
        content: [
          { type: 'text', text: 'one' },
          { type: 'text', text: 'two' },
        ],
      },
      {
        name: '图文块',
        content: [
          { type: 'text', text: 'before image' },
          {
            type: 'image',
            source: { type: 'base64', mediaType: 'image/png', data: 'AAA' },
          },
          { type: 'text', text: 'after image' },
        ],
      },
      { name: '空数组', content: [] },
    // 【補足】訳: 「断点が移動した後も、履歴中の user とツールの本文を保つ: $name」。手順:
    // 1. 会話履歴を 3 段階で伸ばす（first: user のみ → second: +ツール呼び出しと結果 → third: +2 回目のツール呼び出しと結果）。
    // 2. 各段階で本番と同じ経路（convertMessages → applyPromptCachePolicy → buildChatCompletionsStreamReq）でボディを作る。
    // 3. 後のボディの先頭部分が、前のボディと cache_control 以外で完全一致すること（＝プレフィックスキャッシュが効くこと）を確認。
    // 4. キャッシュ有効時は、system の末尾ブロックと最新の user/ツール結果の末尾ブロックに cache_control が付くことを確認。
    // 5. 入力の履歴配列が変更されていないこと（structuredClone で取った退避コピーと比較）を確認。
    ] as const)('断点移走后保持历史 user 和工具正文：$name', ({ content }) => {
      const firstCall = createAssistantMessage({
        messageId: 'first',
        model: 'example',
        blocks: [{ type: 'tool_use', id: 'first', name: 'Read', input: {} }],
      });
      const secondCall = createAssistantMessage({
        messageId: 'second',
        model: 'example',
        blocks: [{ type: 'tool_use', id: 'second', name: 'Read', input: {} }],
      });
      const first = [createUserMessage('read two files in order')];
      const second = [
        ...first,
        firstCall,
        createToolResultMessage(
          [
            {
              type: 'tool_result',
              tool_use_id: 'first',
              content,
              is_error: false,
            },
          ],
          firstCall.uuid,
        ),
      ];
      const third = [
        ...second,
        secondCall,
        createToolResultMessage(
          [
            {
              type: 'tool_result',
              tool_use_id: 'second',
              content: 'next output',
              is_error: false,
            },
          ],
          secondCall.uuid,
        ),
      ];
      const histories = [first, second, third];
      const saved = structuredClone(histories);
      const bodies = histories.map((history) => {
        const messages = convertMessages([
          {
            role: 'system',
            content: [
              { type: 'text', text: 'stable rules' },
              { type: 'text', text: 'environment' },
            ],
          },
          ...normalizeMessagesForAPI(history),
        ]);
        const prompt = applyPromptCachePolicy(
          { messages },
          enabled ? { type: 'ephemeral' } : undefined,
        );
        return buildChatCompletionsStreamReq(req(prompt));
      });

      // 【補足】second の先頭 2 件（system, user）は first と、third の先頭 4 件は second と、cache_control を除いて一致すること。
      expect(withoutCacheControl(bodies[1].messages.slice(0, 2))).toEqual(
        withoutCacheControl(bodies[0].messages),
      );
      expect(withoutCacheControl(bodies[2].messages.slice(0, 4))).toEqual(
        withoutCacheControl(bodies[1].messages),
      );
      expect(bodies[0].messages[0].content).toEqual([
        { type: 'text', text: 'stable rules' },
        {
          type: 'text',
          text: 'environment',
          ...(enabled ? { cache_control: { type: 'ephemeral' } } : {}),
        },
      ]);
      expect(withoutCacheControl(bodies[0].messages[1].content)).toEqual([
        { type: 'text', text: 'read two files in order' },
      ]);
      // 【補足】ツール結果は断点が無くなっても配列形式のまま（文字列に畳まない）。空配列だけは空文字列になる。
      // 形が変わると先頭一致が崩れ、キャッシュが効かなくなる。
      for (const body of bodies.slice(1)) {
        const result = body.messages[3];
        expect(result).toMatchObject({ role: 'tool', tool_call_id: 'first' });
        expect(result).not.toHaveProperty('cache_control');
        if (Array.isArray(content) && content.length === 0) {
          expect(result.content).toBe('');
        } else {
          expect(Array.isArray(result.content)).toBe(true);
        }
      }
      expect(bodies[2].messages[3]).toEqual(
        withoutCacheControl(bodies[1].messages[3]),
      );
      // 【補足】キャッシュ有効時: 断点は最新メッセージの末尾テキストブロックに付き、それより前のブロックには付かない。
      if (enabled) {
        expect(bodies[0].messages[1].content).toEqual([
          {
            type: 'text',
            text: 'read two files in order',
            cache_control: { type: 'ephemeral' },
          },
        ]);
        const firstResult = bodies[1].messages[3].content;
        if (Array.isArray(firstResult)) {
          expect(firstResult.at(-1)).toHaveProperty('cache_control', {
            type: 'ephemeral',
          });
          expect(firstResult.slice(0, -1)).toEqual(
            withoutCacheControl(firstResult.slice(0, -1)),
          );
        }
        expect(bodies[2].messages[5].content).toEqual([
          {
            type: 'text',
            text: 'next output',
            cache_control: { type: 'ephemeral' },
          },
        ]);
      } else {
        expect(bodies).toEqual(withoutCacheControl(bodies));
      }
      expect(histories).toEqual(saved);
    });
  });

  // 【補足】訳: 「system と user のネイティブな文字列はそのまま保つ」。末尾の改行や先頭空白もトリムしないことを確認。
  it('system 和 user 的原生字符串保持原样', () => {
    const messages = [
      { role: 'system', content: 'rules\n\n' },
      { role: 'user', content: ' question\n' },
    ] as const;
    expect(buildChatCompletionsStreamReq(req({ messages })).messages).toEqual(
      messages,
    );
  });

  // 【補足】訳: 「system のキャッシュ断点が移動しても、元のテキストブロックとその境界を保つ」。
  // 断点付きで送った前回と、断点が外れた今回とで、system の分割（ブロック境界）が変わらないことを確認。
  it('system 缓存断点移走时保留原文本块及边界', () => {
    const marked = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'first' },
              {
                type: 'text',
                text: 'second',
                cacheControl: { type: 'ephemeral' },
              },
            ],
          },
        ],
      }),
    );
    const next = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'first' },
              { type: 'text', text: 'second' },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'q', cacheControl: { type: 'ephemeral' } },
            ],
          },
        ],
      }),
    );
    expect(next.messages[0]).toEqual(withoutCacheControl(marked.messages[0]));
  });

  // 【補足】訳: 「ツールメッセージ全体に付いた断点は、Chat Completions のテキスト分片拡張（content 配列＋cache_control）で表す」。
  // ttl: '1h' は Chat Completions 形式では表現できないため落とされ、{ type: 'ephemeral' } だけが残る。
  it('工具整体缓存断点沿用 Chat Completions 的文本分片扩展', () => {
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'tool',
            toolCallId: 'read',
            content: 'result',
            cacheControl: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      }),
    );
    expect(body.messages[0]).toEqual({
      role: 'tool',
      tool_call_id: 'read',
      content: [
        { type: 'text', text: 'result', cache_control: { type: 'ephemeral' } },
      ],
    });
  });

  // 【補足】訳: 「キャッシュ断点を分片に投影: system は分片を保ち、単一テキストやツール結果も文字列に畳まない」。
  it('缓存断点投影到分片：system 保留分片，单文本与工具结果不收敛为字符串', () => {
    const cacheControl = { type: 'ephemeral', ttl: '1h' } as const;
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'stable' },
              { type: 'text', text: 'dynamic', cacheControl },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'text', text: 'q', cacheControl }],
          },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }],
          },
          {
            role: 'tool',
            toolCallId: 'c1',
            content: [{ type: 'text', text: 'ok', cacheControl }],
          },
        ],
      }),
    );
    const ephemeral = { type: 'ephemeral' };
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: [
        { type: 'text', text: 'stable' },
        { type: 'text', text: 'dynamic', cache_control: ephemeral },
      ],
    });
    expect(body.messages[1]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'q', cache_control: ephemeral }],
    });
    expect(body.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: [{ type: 'text', text: 'ok', cache_control: ephemeral }],
    });
  });

  // 【補足】訳: 「画像・ツール呼び出し・思考の再送（replay）・ツール結果の変換」。
  // - 画像は data: URL 形式の image_url に変換。
  // - assistant の思考（thinking）は reasoning_content に入れる（redacted_thinking は Chat Completions に対応するフィールドが無いので落とす）。
  // - 複数のテキストブロックは改行で連結した文字列になる。ツール呼び出しは tool_calls（type: 'function'）に変換。
  // - isError のツール結果も、Chat Completions にはエラー印が無いので通常の結果として送る。
  it('投影图片、工具调用、思考回放与工具结果', () => {
    const body = buildChatCompletionsStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'sys' },
              { type: 'text', text: 'dyn' },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              {
                type: 'image',
                source: { type: 'base64', mediaType: 'image/png', data: 'AAA' },
              },
            ],
          },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'hmm' },
              { type: 'redacted_thinking', data: 'opaque' },
              { type: 'text', text: 'a' },
              { type: 'text', text: 'b' },
            ],
            toolCalls: [{ id: 'c1', name: 'read', arguments: '{"p":1}' }],
          },
          { role: 'tool', toolCallId: 'c1', content: 'ok', isError: true },
        ],
      }),
    );
    expect(body.messages).toEqual([
      {
        role: 'system',
        content: [
          { type: 'text', text: 'sys' },
          { type: 'text', text: 'dyn' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,AAA' },
          },
        ],
      },
      {
        role: 'assistant',
        content: 'a\nb',
        reasoning_content: 'hmm',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'read', arguments: '{"p":1}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: [{ type: 'text', text: 'ok' }],
      },
    ]);
  });

  // 【補足】訳: 「非 vision モデルでは画像をプレースホルダー文字列に置き換え、配列の境界は保つ」。
  // 画像非対応モデルに画像を送ると API エラーになるため、「画像入力に非対応」という説明文に差し替える。
  it('非视觉模型的图片降级为占位文本，保留数组边界', () => {
    const body = buildChatCompletionsStreamReq(
      req(
        {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: { type: 'url', url: 'https://x/a.png' },
                },
              ],
            },
          ],
        },
        {},
        { ...model, capabilities: { ...model.capabilities, vision: false } },
      ),
    );
    expect(body.messages[0]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: expect.stringContaining('does not support image input'),
        },
      ],
    });
  });

  // 【補足】訳: 「生成パラメーター、tool_choice、思考設定の変換」。
  // 共通設定が Chat Completions の各キー（top_p, top_k, max_tokens, reasoning_effort, enable_thinking,
  // thinking_budget, preserve_thinking）へ写されることを確認。enable_thinking 等は Qwen（DashScope）互換 API の拡張パラメーター。
  it('生成参数、tool_choice 与思考配置', () => {
    const body = buildChatCompletionsStreamReq(
      req(
        {
          tools: [{ name: 'read' }],
          toolChoice: { name: 'read' },
        },
        {
          context: { maxOutputTokens: 4096 },
          sampling: { topP: 0.9, topK: 20 },
          reasoning: {
            effort: 'high',
            thinking: { type: 'enabled', budgetTokens: 4096 },
            preserve: false,
          },
        },
      ),
    );
    expect(body).toMatchObject({
      tool_choice: { type: 'function', function: { name: 'read' } },
      top_p: 0.9,
      top_k: 20,
      max_tokens: 4096,
      reasoning_effort: 'high',
      enable_thinking: true,
      thinking_budget: 4096,
      preserve_thinking: false,
    });
  });

  // 【補足】訳: 「思考を明示的に無効化／ツールが無ければ tool_choice を出さない／思考非対応モデルでは思考系キーを出さない」。
  // ツール定義が無いのに tool_choice を送ると API がエラーを返すため出力しない。
  it('显式关闭思考；无工具时不落 tool_choice；不支持思考的模型不落思考键', () => {
    const disabled = buildChatCompletionsStreamReq(
      req(
        { toolChoice: 'required' },
        { reasoning: { thinking: { type: 'disabled' } } },
      ),
    );
    expect(disabled).toMatchObject({
      reasoning_effort: 'none',
      enable_thinking: false,
    });
    expect(disabled).not.toHaveProperty('tool_choice');

    const plain = buildChatCompletionsStreamReq(
      req(
        {},
        { reasoning: { effort: 'high' } },
        {
          ...model,
          capabilities: {
            ...model.capabilities,
            reasoning: { supported: false, supportedEfforts: [] },
          },
        },
      ),
    );
    expect(plain).not.toHaveProperty('reasoning_effort');
  });
});

// 【補足】ここからはレスポンス側（ストリームチャンク → 共通イベント）の変換テスト。
describe('buildChatCompletionsStreamEvents', () => {
  // 【補足】訳: 「finish_reason の後に来る末尾フレームの usage を message_delta に入れ、終了処理は 1 回だけ行う」。
  // OpenAI 互換 API は stream_options.include_usage 指定時、finish_reason のチャンクの後に choices が空で usage だけのチャンクを送る。
  // それを待ってから stopReason と usage を 1 つの message_delta にまとめ、message_stop を最後に 1 回だけ出すことを確認。
  it('finish_reason 之后的尾帧 usage 进入 message_delta，收尾只发一次', async () => {
    const events = await collect([
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      },
    ]);
    expect(events.filter((e) => e.type === 'message_delta')).toEqual([
      {
        type: 'message_delta',
        delta: { stopReason: 'end_turn' },
        usage: { inputTokens: 3, outputTokens: 2 },
      },
    ]);
    expect(events.filter((e) => e.type === 'message_stop')).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: 'message_stop' });
  });

  // 【補足】訳: 「ツールブロックを開く前にテキストブロックを閉じ、テキストとツール呼び出しを集約する」。
  // ツール引数の JSON は複数チャンクに分割されて届く（'{"a":' と '1}'）ので、連結後にパースされることも確認。
  it('工具块开启前先关闭文本块，聚合出文本与工具调用', async () => {
    const events = await collect([
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'c1',
                  function: { name: 'read', arguments: '{"a":' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '1}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
    ]);
    const stopOfText = events.findIndex(
      (e) => e.type === 'content_block_stop' && e.index === 0,
    );
    const startOfTool = events.findIndex(
      (e) => e.type === 'content_block_start' && e.index === 1,
    );
    expect(stopOfText).toBeLessThan(startOfTool);
    const message = aggregate(events);
    expect(message.stopReason).toBe('tool_use');
    expect(message.blocks).toEqual([
      { type: 'text', text: 'x' },
      { type: 'tool_use', id: 'c1', name: 'read', input: { a: 1 } },
    ]);
  });

  // 【補足】訳: 「finish_reason=length（出力上限到達）では未完了のツールブロックを閉じず、テキストは保持し、abandonedToolCalls として報告する」。
  // 途中で切れた引数 JSON のツールを実行すると壊れた内容でファイルを書くなどの事故になるため、実行対象にせず「放棄された呼び出し」として上位に伝える。
  it('finish_reason=length 时不关闭未完成工具块，保留文本并透出 abandonedToolCalls', async () => {
    const events = await collect([
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'c1',
                  function: { name: 'write_file', arguments: '{"content":"unclosed' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'r1',
        model: 'm',
        choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
      },
    ]);
    expect(
      events.some((e) => e.type === 'content_block_stop' && e.index === 0),
    ).toBe(true);
    expect(
      events.some((e) => e.type === 'content_block_stop' && e.index === 1),
    ).toBe(false);
    const message = aggregate(events);
    expect(message.stopReason).toBe('max_tokens');
    expect(message.blocks).toEqual([{ type: 'text', text: 'partial' }]);
    expect(message.abandonedToolCalls).toEqual([
      { index: 1, id: 'c1', name: 'write_file' },
    ]);
  });

  // 【補足】訳: 「フレーム内の error オブジェクトは、イテレーターの失敗として例外を投げる」。
  it('帧内 error 对象按迭代器失败抛出', async () => {
    await expect(
      collect([{ error: { message: 'boom' } } as Partial<ChatCompletionChunk>]),
    ).rejects.toThrow(/boom/);
  });
});
