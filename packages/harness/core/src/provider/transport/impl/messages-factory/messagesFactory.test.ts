/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Anthropic Messages API（`/v1/messages`、Claude 系）向け変換ファクトリーのユニットテスト。
// - buildMessagesStreamReq()（request/messagesStreamReqFactory.ts）: 共通の ModelStreamRequest を
//   Messages API のボディ（system, messages, max_tokens, thinking, tool_choice 等）へ変換する。
// - buildMessagesStreamEvents()（response/messagesStreamRespFactory.ts）: Anthropic SDK のストリームイベント
//   （RawMessageStreamEvent）を共通ストリームイベントへ変換する。
// Messages API 固有の制約（system はメッセージ配列の外に置く、同じロールのメッセージは連続できない、
// ツール結果は user ロールで送る、思考ブロックは署名付きで送り返す 等）を守れているかを確認する。
// describe/it 名の一部は中国語の文字列リテラル（変更不可）なので、直前に日本語訳を付けている。
import { describe, expect, it } from 'vitest';
import type { RawMessageStreamEvent } from '@anthropic-ai/sdk/resources/messages/messages';
import type { Model, ModelConfig } from '../../../model/model.js';
import type {
  ModelPrompt,
  ModelStreamRequest,
} from '../../../modelStreamRequest.js';
import type { ModelStreamEvent } from '../../../event/modelStreamEvent.js';
import { DefaultModelStreamAggregator } from '../../../aggregate/defaultModelStreamAggregator.js';
import {
  convertMessages,
  normalizeMessagesForAPI,
} from '../../../../protocol/provider/request-converter.js';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../../../../protocol/transcript/conversions.js';
import { buildMessagesStreamReq } from './request/messagesStreamReqFactory.js';
import { buildMessagesStreamEvents } from './response/messagesStreamRespFactory.js';

// 【補足】テスト用モデル（Claude 想定）。effort は low/xhigh に対応、出力上限 maxOutputTokens は 32000。
const model: Model = {
  source: 'local',
  key: 'claude',
  displayName: 'Claude',
  capabilities: {
    tools: true,
    vision: true,
    reasoning: { supported: true, supportedEfforts: ['low', 'xhigh'] },
    contextWindows: [],
  },
  limits: { maxContextTokens: 200_000, maxOutputTokens: 32_000 },
};

// 【補足】プロンプトと設定から ModelStreamRequest を組み立てるヘルパー（モデルは上の固定モデル）。
function req(
  prompt: Partial<ModelPrompt>,
  config: ModelConfig = {},
): ModelStreamRequest {
  return { resolution: { model, config }, prompt: { messages: [], ...prompt } };
}

// 【補足】SDK のイベント列を非同期ジェネレーターで流し込み、変換後イベントを配列に集めるヘルパー。
async function collect(
  frames: readonly unknown[],
): Promise<ModelStreamEvent[]> {
  async function* source() {
    for (const frame of frames) yield frame as RawMessageStreamEvent;
  }
  const events: ModelStreamEvent[] = [];
  for await (const event of buildMessagesStreamEvents(source())) {
    events.push(event);
  }
  return events;
}

// 【補足】イベント列を本番と同じ集約器に通して、最終アシスタントメッセージを得るヘルパー。
function aggregate(events: readonly ModelStreamEvent[]) {
  const aggregator = new DefaultModelStreamAggregator();
  for (const event of events) aggregator.process(event);
  return aggregator.getResult();
}

describe('buildMessagesStreamReq', () => {
  // 【補足】Messages API は max_tokens が必須パラメーター。リクエスト側の指定もモデルの出力上限も無い場合、
  // 既定値 8192 を使うことを確認（未指定で送ると API が 400 エラーを返すため）。
  it('keeps the 8192 fallback when neither a request value nor a model limit exists', () => {
    const request = req({});
    const body = buildMessagesStreamReq({
      ...request,
      resolution: {
        model: { ...model, limits: { maxContextTokens: 200_000 } },
        config: {},
      },
    });
    expect(body.max_tokens).toBe(8192);
  });

  // 【補足】訳: 「思考の再送・ツール呼び出し・ツール結果・画像を変換し、同じロールのメッセージを結合する」。確認点:
  // 1. 複数の system メッセージは body.system 配列にまとめる。ttl '1h' のキャッシュ指定は保持する。
  // 2. max_tokens はモデル上限の 32000 が使われる。
  // 3. 署名の無い思考ブロックには signature: '' を補い、redacted_thinking はそのまま送り返す。空テキストブロックは除去する
  //    （Messages API は空のテキストブロックを拒否するため）。
  // 4. ツール呼び出しは tool_use ブロック、ツール結果は user ロールの tool_result（is_error 付き）に変換。
  // 5. ツール結果の直後の user 画像メッセージは、同じ user ロールなので 1 つのメッセージに結合される。
  //    画像の cache_control の ttl '10m' は既定値なので省略され { type: 'ephemeral' } だけになる。
  it('投影思考回放、工具调用、工具结果与图片，并合并同角色消息', () => {
    const body = buildMessagesStreamReq(
      req({
        messages: [
          {
            role: 'system',
            content: [
              {
                type: 'text',
                text: 'sys',
                cacheControl: { type: 'ephemeral', ttl: '1h' },
              },
            ],
          },
          { role: 'system', content: 'leading' },
          { role: 'user', content: 'q' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'hmm' },
              { type: 'redacted_thinking', data: 'opaque' },
              { type: 'text', text: '' },
              { type: 'text', text: 'a' },
            ],
            toolCalls: [{ id: 'c1', name: 'read', arguments: '{"p":1}' }],
          },
          { role: 'tool', toolCallId: 'c1', content: 'bad', isError: true },
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', mediaType: 'image/png', data: 'AAA' },
                cacheControl: { type: 'ephemeral', ttl: '10m' },
              },
            ],
          },
        ],
      }),
    );
    expect(body.max_tokens).toBe(32_000);
    expect(body.system).toEqual([
      {
        type: 'text',
        text: 'sys',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
      { type: 'text', text: 'leading' },
    ]);
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'q' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: '' },
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'text', text: 'a' },
          { type: 'tool_use', id: 'c1', name: 'read', input: { p: 1 } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'c1',
            content: 'bad',
            is_error: true,
          },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAA' },
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ]);
  });

  // 【補足】訳: 「完全な変換経路でツール本文の形（文字列／ブロック配列）を保ち、断点は外側（tool_result ブロック）に置く: %j」。
  // 本番と同じ convertMessages → normalizeMessagesForAPI を通し、最後のツール結果に cache_control が付くこと、
  // その際に本文の形を変えないこと（文字列は文字列のまま）を確認。形が変わるとプロンプトキャッシュの先頭一致が崩れる。
  it.each([
    'file contents',
    [
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ],
  ] as const)('完整投影链路保留工具正文形态并在外层放置断点：%j', (content) => {
    const assistant = createAssistantMessage({
      messageId: 'read',
      model: 'claude',
      blocks: [{ type: 'tool_use', id: 'read', name: 'Read', input: {} }],
    });
    const history = [
      createUserMessage('read'),
      assistant,
      createToolResultMessage(
        [
          {
            type: 'tool_result',
            tool_use_id: 'read',
            content,
            is_error: false,
          },
        ],
        assistant.uuid,
      ),
    ];
    const body = buildMessagesStreamReq(
      req({
        messages: convertMessages(normalizeMessagesForAPI(history)),
      }),
    );
    expect(body.messages[2].content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'read',
        content,
        cache_control: { type: 'ephemeral' },
      },
    ]);
  });

  // 【補足】訳: 「preserveThinking が false のときは思考ブロックを捨てる」。
  // 過去ターンの思考を送り返さない設定（トークン節約用）で、テキストだけが残ることを確認。
  it('preserveThinking 为 false 时丢弃思考块', () => {
    const body = buildMessagesStreamReq(
      req(
        {
          messages: [
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'hmm', signature: 's' },
                { type: 'text', text: 'a' },
              ],
            },
          ],
        },
        { reasoning: { preserve: false } },
      ),
    );
    expect(body.messages).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
    ]);
  });

  // 【補足】訳: 「生成パラメーター、tool_choice、思考設定の変換」。
  // - toolChoice 'required' → { type: 'any' }（何らかのツールを必ず呼ぶ）、特定ツール指定 → { type: 'tool', name }。
  // - thinking: adaptive はそのまま、enabled は budget_tokens（思考トークン予算）付きで送る。
  // - effort は output_config.effort に入る。effort 'none' では thinking: disabled とし、output_config 自体を出さない。
  it('生成参数、tool_choice 与思考配置', () => {
    const body = buildMessagesStreamReq(
      req(
        {
          tools: [{ name: 'read' }],
          toolChoice: 'required',
        },
        {
          context: { maxOutputTokens: 4096 },
          sampling: { topP: 0.8, topK: 10 },
          reasoning: { effort: 'xhigh', thinking: { type: 'adaptive' } },
        },
      ),
    );
    expect(body).toMatchObject({
      tool_choice: { type: 'any' },
      max_tokens: 4096,
      top_p: 0.8,
      top_k: 10,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'xhigh' },
    });
    expect(
      buildMessagesStreamReq(
        req({ tools: [{ name: 'read' }], toolChoice: { name: 'read' } }),
      ).tool_choice,
    ).toEqual({ type: 'tool', name: 'read' });
    expect(
      buildMessagesStreamReq(
        req(
          {},
          { reasoning: { thinking: { type: 'enabled', budgetTokens: 2048 } } },
        ),
      ).thinking,
    ).toEqual({ type: 'enabled', budget_tokens: 2048 });
    const disabled = buildMessagesStreamReq(
      req({}, { reasoning: { effort: 'none' } }),
    );
    expect(disabled.thinking).toEqual({ type: 'disabled' });
    expect(disabled).not.toHaveProperty('output_config');
  });
});

// 【補足】ここからはレスポンス側（SDK ストリームイベント → 共通イベント）の変換テスト。
describe('buildMessagesStreamEvents', () => {
  // 【補足】訳: 「サーバー側ツールのブロック（server_tool_use: Anthropic 側で実行される web_search 等）は無視し、
  // 残りのブロックのインデックスを連番に詰め直す。message_start と message_delta の usage を合成する」。
  // クライアントが実行すべきでないサーバーツールを tool_use として扱うと、存在しないツールを実行しようとして失敗するため除外する。
  // usage は入力・キャッシュ系を message_start から、出力トークン数を message_delta から取って 1 つにまとめる。
  it('忽略服务端工具块并重排为连续索引，合并 start 与 delta 的 usage', async () => {
    const events = await collect([
      {
        type: 'message_start',
        message: {
          id: 'msg',
          model: 'claude',
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 4,
          },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'server_tool_use',
          id: 's',
          name: 'web_search',
          input: {},
        },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{}' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'thinking', thinking: 'pre', signature: '' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'thinking_delta', thinking: '-fix' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'signature_delta', signature: 'sig' },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'c1', name: 'read', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"a":1}' },
      },
      { type: 'content_block_stop', index: 2 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 7 },
      },
      { type: 'message_stop' },
    ]);
    expect(
      events
        .filter((e) => e.type === 'content_block_start')
        .map((e) => e.index),
    ).toEqual([0, 1]);
    const message = aggregate(events);
    expect(message.blocks).toEqual([
      { type: 'thinking', thinking: 'pre-fix', signature: 'sig' },
      { type: 'tool_use', id: 'c1', name: 'read', input: { a: 1 } },
    ]);
    expect(message.stopReason).toBe('tool_use');
    expect(message.usage).toEqual({
      inputTokens: 10,
      outputTokens: 7,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 4,
    });
  });

  // 【補足】訳: 「model_context_window_exceeded は max_tokens にマップする」。コンテキスト窓超過による停止も
  // 「上限で打ち切られた」として扱い、上位（エージェントループ）が続きの処理を判断できるようにする。
  it('model_context_window_exceeded 映射为 max_tokens', async () => {
    const events = await collect([
      { type: 'message_start', message: { id: 'm', model: 'x', usage: {} } },
      {
        type: 'message_delta',
        delta: { stop_reason: 'model_context_window_exceeded' },
      },
      { type: 'message_stop' },
    ]);
    expect(aggregate(events).stopReason).toBe('max_tokens');
  });

  // 【補足】訳: 「error イベントはイテレーターの失敗として例外を投げる」。メッセージは「<エラー種別>: <本文>」形式になる。
  it('error 事件按迭代器失败抛出', async () => {
    await expect(
      collect([
        { type: 'error', error: { type: 'overloaded_error', message: 'busy' } },
      ]),
    ).rejects.toThrow(/overloaded_error: busy/);
  });
});
