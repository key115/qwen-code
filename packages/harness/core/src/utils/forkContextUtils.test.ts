/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  buildForkContextMessages,
  buildForkContextMessagesFromPrefix,
  completeForkContextMessages,
} from './forkContextUtils.js';
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  UserMessage,
} from '../protocol/transcript/message.js';
import type { ModelStreamMessage } from '../provider/modelStreamRequest.js';

// 【補足】このファイルの役割: forkContextUtils.ts の単体テスト。
// 「フォーク（fork）」とは、親エージェントの会話履歴をそのまま引き継いだ子エージェント（サブエージェント、
// コンテキスト圧縮、メモリ抽出など）を起動すること。forkContextUtils は実行時の会話履歴（Message[]、
// 1 コンテンツブロック = 1 メッセージで保存されている）を、LLM API に送れる形（ModelStreamMessage[]）へ
// 変換する。呼び出し元は agents/fork-subagent.ts、compression-v2/fork-compact.ts、
// services/autoMemoryExtractionService.ts など。
// 重要な設計意図は「親の実際の API リクエストとバイト単位で同じ先頭部分（prefix）を作ること」で、
// これによりプロンプトキャッシュ（prompt cache）がヒットし、コストと遅延が大きく下がる。
// もう 1 つは、結果（tool_result）のない tool_use が末尾に残ると API がエラーにするため、
// プレースホルダーの tool_result を補うこと。

// 【補足】以下 3 つはテストデータを作るヘルパー。userMsg はテキストのユーザー発話、
// assistantToolUseMsg は Agent ツールを 1 つ呼び出すアシスタント応答（stop_reason: 'tool_use'）、
// toolResultMsg はその呼び出しに対応するツール結果（ユーザー側メッセージとして記録される）を作る。
function userMsg(text: string): UserMessage {
  return {
    type: 'user',
    uuid: `user-${text}`,
    timestamp: '2026-01-01T00:00:00Z',
    message: { role: 'user', content: text },
  };
}

function assistantToolUseMsg(id: string): AssistantMessage {
  return {
    type: 'assistant',
    uuid: `assistant-${id}`,
    timestamp: '2026-01-01T00:00:00Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: 'response-parallel-tools',

      model: 'test-model',
      stop_reason: 'tool_use',

      content: [
        {
          type: 'tool_use',
          id,
          name: 'Agent',
          input: { prompt: id },
        },
      ],
    },
  };
}

function toolResultMsg(id: string): UserMessage {
  return {
    type: 'user',
    uuid: `result-${id}`,
    timestamp: '2026-01-01T00:00:01Z',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: `completed ${id}`,
        },
      ],
    },
  };
}

describe('buildForkContextMessages', () => {
  // 【補足】「利用可能なエージェント種別が増えた」ことをモデルに知らせるリマインダー添付
  // （agent_listing_delta）を作るヘルパー。API 送信時には <system-reminder> 付きのテキストに展開される。
  function listingAttachment(): AttachmentMessage {
    return {
      type: 'attachment',
      attachment: {
        type: 'agent_listing_delta',
        addedTypes: ['Explore'],
        addedLines: ['- Explore: explores the codebase'],
        removedTypes: [],
        isInitial: true,
        showConcurrencyNote: false,
      },
      uuid: 'uuid-listing',
      timestamp: '2026-01-01T00:00:00Z',
    };
  }

  it('preserves reinjected reminder attachments for byte alignment', () => {
    const msgs = [userMsg('hello'), listingAttachment(), userMsg('world')];
    const out = buildForkContextMessages(msgs);
    // Reminders are kept so the fork's prefix matches the parent's actual
    // API request — every fork (memory, session-memory, run-agent, even
    // compaction) benefits from the prompt cache hit.
    //
    // 日本語
    // リマインダーは削除せず残す。そうすればフォークの先頭部分が親の実際の API リクエストと一致し、
    // すべてのフォーク（memory、session-memory、run-agent、さらには compaction も）が
    // プロンプトキャッシュのヒットの恩恵を受けられる。
    const text = JSON.stringify(out);
    expect(text).toContain('Available agent types');
  });

  // 【補足】画像ブロックも落とさずに変換されること。変換後は内部形式（mediaType、キャメルケース）になり、
  // 元の入力（media_type、スネークケース）は書き換えられない（非破壊）ことも確認する。
  // if 文の throw は型の絞り込み（msgs[0] が UserMessage であると TS に分からせる型ガード）のため。
  it('preserves inline images so fork prefixes stay cache-aligned', () => {
    const msgs: Message[] = [
      {
        type: 'user',
        uuid: 'user-image',
        timestamp: '2026-01-01T00:00:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'inspect this' },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'abc123',
              },
            },
          ],
        },
      },
    ];

    const out = buildForkContextMessages(msgs);

    if (msgs[0].type !== 'user') {
      throw new Error('应保留用户图片消息');
    }
    expect(out[0]?.content).toEqual([
      { type: 'text', text: 'inspect this' },
      {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'abc123' },
      },
    ]);
    expect(msgs[0].message.content).toMatchObject([
      { type: 'text', text: 'inspect this' },
      { type: 'image', source: { media_type: 'image/png' } },
    ]);
  });

  it('prepends the startup memory user message when context is provided', () => {
    const msgs = [userMsg('hello')];
    const out = buildForkContextMessages(msgs, {
      agentsMd: 'global memory body',
      currentDate: "Today's date is 2026-05-06.",
    });
    // Startup memory is prepended before normalization, so it merges with the
    // following user turn just like the main request path.
    //
    // 日本語
    // 起動時メモリ（AGENTS.md の内容や現在日付など）は正規化（normalize）の前に先頭へ追加されるので、
    // メインのリクエスト経路と同じく、直後のユーザーターンと 1 つのメッセージに統合される（だから長さは 1）。
    expect(out.length).toBe(1);
    const first = JSON.stringify(out[0]);
    expect(first).toContain('# agentsMd');
    expect(first).toContain('# currentDate');
    expect(first).toContain('hello');
  });

  // 【補足】空オブジェクト {} を渡した場合は、引数省略時と同じく何も先頭に追加しないこと。
  it('skips the prepend when startup memory context is empty', () => {
    const msgs = [userMsg('hello')];
    const before = buildForkContextMessages(msgs);
    const after = buildForkContextMessages(msgs, {});
    expect(after).toEqual(before);
  });

  // 【補足】buildForkContextMessagesFromPrefix は「親リクエストで実際に使った先頭メッセージ」と履歴を
  // まとめて正規化する。隣接するユーザーメッセージが親と同じように 1 つに結合されること
  // （＝連結してから buildForkContextMessages した結果と同一）を確認する。
  it('normalizes an exact request prefix together with the fork history', () => {
    const prefix = [userMsg('exact startup prefix')];
    const history = [userMsg('parent request')];

    const projected = buildForkContextMessagesFromPrefix(history, prefix);
    const expected = buildForkContextMessages([...prefix, ...history]);

    expect(projected).toEqual(expected);
    expect(projected).toHaveLength(1);
    expect(JSON.stringify(projected[0])).toContain('exact startup prefix');
    expect(JSON.stringify(projected[0])).toContain('parent request');
  });

  // 【補足】フォーク先が別モデル（targetModel）でも、思考ブロック（thinking / redacted_thinking、
  // いわゆる推論過程）を削除せずそのまま渡すこと。
  it('preserves reasoning when a fork targets a different server model', () => {
    const source: AssistantMessage = {
      type: 'assistant',
      uuid: 'assistant-reasoning',
      timestamp: '2026-01-01T00:00:00Z',
      message: {
        type: 'message',
        role: 'assistant',
        stop_sequence: null,
        container: null,
        context_management: null,
        id: 'response-reasoning',

        model: 'source-model',
        stop_reason: 'end_turn',

        content: [
          {
            type: 'thinking',
            thinking: 'Visible reasoning.',
            signature: 'provider-signature',
          },
          { type: 'redacted_thinking', data: 'encrypted-reasoning' },
          { type: 'text', text: 'Visible answer.' },
        ],
      },
    };

    const out = buildForkContextMessages(
      [source, userMsg('continue')],
      undefined,
      { targetModel: 'target-model' },
    );

    expect(out[0]).toEqual({
      role: 'assistant',
      content: source.message.content,
    });
  });

  // 【補足】並列ツール呼び出しは実行時には tool_use ごとに別メッセージで保存されるが、API 形式へ変換すると
  // 1 つのアシスタントメッセージ（toolCalls に 2 件）に統合される。結果がまだない両方の呼び出しに対し、
  // role: 'tool' のプレースホルダー結果が 1 件ずつ追加されること（計 4 メッセージ）を確認する。
  it('adds placeholders for every tool use in a split assistant turn', () => {
    const out = buildForkContextMessages([
      userMsg('run in parallel'),
      assistantToolUseMsg('tool-1'),
      assistantToolUseMsg('tool-2'),
    ]);

    expect(out).toHaveLength(4);
    expect(out[1]).toMatchObject({
      role: 'assistant',
      content: [],
      toolCalls: [
        { id: 'tool-1', name: 'Agent', arguments: '{"prompt":"tool-1"}' },
        { id: 'tool-2', name: 'Agent', arguments: '{"prompt":"tool-2"}' },
      ],
    });
    expect(out[2]).toMatchObject({ role: 'tool', toolCallId: 'tool-1' });
    expect(out[3]).toMatchObject({ role: 'tool', toolCallId: 'tool-2' });
  });

  // 【補足】既に本物の tool_result がある呼び出しにはプレースホルダーを重複追加しないこと
  // （同じ toolCallId の結果が 2 つあると API エラーになる）。
  it('does not duplicate a placeholder for an existing tool result', () => {
    const out = buildForkContextMessages([
      userMsg('run a task'),
      assistantToolUseMsg('tool-1'),
      toolResultMsg('tool-1'),
    ]);

    const toolResults = out.filter((message) => message.role === 'tool');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({
      role: 'tool',
      toolCallId: 'tool-1',
      content: [{ type: 'text', text: 'completed tool-1' }],
    });
  });

  // 【補足】並列呼び出しのうち一部だけ完了している場合、未完了の tool-2 にだけプレースホルダーを追加すること。
  it('adds placeholders only for unfinished parallel tool uses', () => {
    const out = buildForkContextMessages([
      userMsg('run in parallel'),
      assistantToolUseMsg('tool-1'),
      assistantToolUseMsg('tool-2'),
      toolResultMsg('tool-1'),
    ]);

    const toolResults = out.filter((message) => message.role === 'tool');
    expect(toolResults).toHaveLength(2);
    expect(toolResults.map((message) => message.toolCallId)).toEqual([
      'tool-1',
      'tool-2',
    ]);
  });
});

// 【補足】completeForkContextMessages は「既に API 形式へ変換済みのスナップショット」に、末尾の
// 未対応 tool_use 用プレースホルダーを補う。親モデルが Agent ツールを呼んだ直後（結果が履歴に入る前）に
// 撮ったスナップショットをフォークに使うケースを想定している。
describe('completeForkContextMessages', () => {
  // 【補足】Object.freeze で入力を凍結し、関数が入力配列・要素を書き換えない（新しい配列を返す）ことを保証する。
  // 既存要素は同一参照のまま（toBe）で、末尾にプレースホルダー結果が 1 件増える。
  it('completes a cache-safe snapshot ending in an Agent tool use', () => {
    const snapshot: readonly ModelStreamMessage[] = Object.freeze([
      Object.freeze({
        role: 'user' as const,
        content: Object.freeze([
          { type: 'text' as const, text: 'delegate this' },
        ]),
      }),
      Object.freeze({
        role: 'assistant' as const,
        content: [],
        toolCalls: Object.freeze([
          Object.freeze({
            id: 'agent-call-1',
            name: 'Agent',
            arguments: '{"prompt":"inspect the code"}',
          }),
        ]),
      }),
    ]);

    const completed = completeForkContextMessages(snapshot);

    expect(completed).toHaveLength(3);
    expect(completed[2]).toMatchObject({
      role: 'tool',
      toolCallId: 'agent-call-1',
      isError: false,
      content: [
        { type: 'text', text: 'Fork started — processing in background' },
      ],
    });
    expect(completed[0]).toBe(snapshot[0]);
    expect(completed[1]).toBe(snapshot[1]);
    expect(snapshot).toHaveLength(2);
  });
});
