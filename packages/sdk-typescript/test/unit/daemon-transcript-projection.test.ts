/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: projectChatRecordsToDaemonTranscript（src/daemon/transcript.ts）の単体テスト。
// この関数は、CLI がディスクに保存した会話記録（チャットレコード: JSONL の 1 行 1 レコード）の配列から、
// UI 表示用の transcript（user / assistant / thought / tool / prompt_cancelled などのブロック列）を
// 組み立てる「投影（projection）」処理。セッション再開時や履歴表示で、ライブのイベントストリームの代わりに使う。
// 主な仕様:
//   1. レコードは uuid / parentUuid で木構造。最新の葉（leaf）から親をたどったアクティブな枝だけを投影する。
//   2. 各ブロックは由来となったレコード ID（sourceRecordIds）を持ち、入力が同じなら結果も同じ（決定的）。
//   3. 欠損・不正入力は例外にせず diagnostics（診断情報）に記録し、complete: false で「不完全」と知らせる。
//      ただしオプション不正・セッション混在・指定した葉が無い場合は TranscriptProjectionInputError を投げる。
//   4. ブロック数・テキスト長に上限があり、超えたら truncated: true にする。
import { describe, expect, it } from 'vitest';
import {
  projectChatRecordsToDaemonTranscript,
  TranscriptProjectionInputError,
} from '../../src/daemon/transcript.js';

// 【補足】テスト用ヘルパー: 1 件のチャットレコードを作る。既定はユーザー発話で、テキストは uuid と同じ。
// overrides で type（assistant / tool_result / system など）や message を上書きする。
function record(
  uuid: string,
  parentUuid: string | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    uuid,
    parentUuid,
    sessionId: 'session-1',
    timestamp: '2026-07-14T00:00:00.000Z',
    type: 'user',
    message: { role: 'user', parts: [{ text: uuid }] },
    ...overrides,
  };
}

describe('projectChatRecordsToDaemonTranscript', () => {
  // 【補足】ターン結果レコード（subtype: 'turn_result'）が state: 'cancelled' なら、
  // prompt_cancelled ブロックを作り、経過時間 = cancelledAt - startedAt（11999 - 1000 = 10999）とする。
  // endedAt（20000）ではなく、利用者がキャンセルした時刻を基準にすることが要点。
  it('restores explicit cancellation timing from the persisted turn result', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('user-1', null),
      record('cancel-1', 'user-1', {
        type: 'system',
        subtype: 'turn_result',
        message: undefined,
        systemPayload: {
          promptId: 'p1',
          state: 'cancelled',
          startedAt: 1000,
          cancelledAt: 11999,
          endedAt: 20000,
        },
      }),
    ]);
    expect(projection.complete).toBe(true);
    expect(projection.blocks).toHaveLength(2);
    expect(projection.blocks[1]).toMatchObject({
      kind: 'prompt_cancelled',
      promptId: 'p1',
      elapsedMs: 10999,
      serverTimestamp: 11999,
      sourceRecordIds: ['cancel-1'],
    });
  });

  it.each([
    { state: 'completed', cancelledAt: 2000 },
    { state: 'error', cancelledAt: 2000 },
    { state: 'cancelled' },
    { state: 'cancelled', cancelledAt: '2000' },
    { state: 'cancelled', cancelledAt: 2000, startedAt: '1000' },
  ])('does not invent a user cancellation for %j', (payload) => {
    // 【補足】state が cancelled でない場合や、時刻が欠けている・数値でない場合は、
    // 「ユーザーがキャンセルした」ブロックを推測で作らない（誤った表示をしない）ことを確認する。
    const projection = projectChatRecordsToDaemonTranscript([
      record('cancel-1', null, {
        type: 'system',
        subtype: 'turn_result',
        message: undefined,
        systemPayload: {
          promptId: 'p1',
          startedAt: 1000,
          endedAt: 3000,
          ...payload,
        },
      }),
    ]);
    expect(projection.blocks).toEqual([]);
  });

  // 【補足】root から 2 つの回答（abandoned / active）に分岐している場合、配列で後ろにある active の枝だけを投影する。
  // thought: true のパーツは思考（thought）ブロックとして分離される。
  // clientReceivedAt を 0 に固定し、内部用メタデータ（qwenTranscript）を出力に含めないのは、
  // 何度投影しても同じ結果（決定的）になるようにするため。
  it('projects the active branch with deterministic record boundaries', () => {
    const records = [
      record('root', null, {
        message: { role: 'user', parts: [{ text: 'hello' }] },
      }),
      record('abandoned', 'root', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'old answer' }] },
      }),
      record('active', 'root', {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ text: 'thinking', thought: true }, { text: 'new answer' }],
        },
      }),
    ];

    const first = projectChatRecordsToDaemonTranscript(records);
    const second = projectChatRecordsToDaemonTranscript(records);
    expect(first).toEqual(second);
    expect(first.complete).toBe(true);
    expect(first.blocks.map((block) => block.kind)).toEqual([
      'user',
      'thought',
      'assistant',
    ]);
    expect(first.blocks.map((block) => block.sourceRecordIds)).toEqual([
      ['root'],
      ['active'],
      ['active'],
    ]);
    expect(first.blocks.every((block) => block.clientReceivedAt === 0)).toBe(
      true,
    );
    expect(
      first.blocks.every(
        (block) => !('meta' in block) || !block.meta?.['qwenTranscript'],
      ),
    ).toBe(true);
  });

  // 【補足】ページングで古い履歴を前に足して再投影しても、既存ブロックの sourceRecordIds と
  // segmentId（'レコードID:連番'）が変わらないこと。UI はこの ID でブロックを同一視して差分更新するため重要。
  it('keeps persisted source identity when earlier history is prepended', () => {
    const tail = [
      record('root', null),
      record('answer', 'root', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'stable answer' }] },
      }),
    ];
    const prepended = [
      record('earlier', null),
      record('root', 'earlier'),
      tail[1],
    ];

    const tailAnswer = projectChatRecordsToDaemonTranscript(tail).blocks.find(
      (block) => block.kind === 'assistant',
    );
    const prependedAnswer = projectChatRecordsToDaemonTranscript(
      prepended,
    ).blocks.find((block) => block.kind === 'assistant');

    expect(tailAnswer?.sourceRecordIds).toEqual(['answer']);
    expect(prependedAnswer?.sourceRecordIds).toEqual(['answer']);
    expect(tailAnswer?.segmentId).toBe('answer:0');
    expect(prependedAnswer?.segmentId).toBe('answer:0');
  });

  // 【補足】連続する assistant レコードは 1 ブロックに結合せず別ブロックにし、どちらもストリーミング中ではない
  // （streaming: false = 確定済み）状態にすること。
  it('finalizes earlier assistant blocks when record boundaries prevent merging', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('root', null),
      record('answer-1', 'root', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'first' }] },
      }),
      record('answer-2', 'answer-1', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'second' }] },
      }),
    ]);

    const assistantBlocks = projection.blocks.filter(
      (block) => block.kind === 'assistant',
    );
    expect(assistantBlocks).toHaveLength(2);
    expect(assistantBlocks.every((block) => block.streaming === false)).toBe(
      true,
    );
  });

  // 【補足】画像だけのユーザーレコードが続いても、レコード（由来 = provenance）ごとに別ブロックにする。
  it('keeps image-only user records in separate provenance blocks', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('image-1', null, {
        message: {
          role: 'user',
          parts: [{ inlineData: { data: 'a', mimeType: 'image/png' } }],
        },
      }),
      record('image-2', 'image-1', {
        message: {
          role: 'user',
          parts: [{ inlineData: { data: 'b', mimeType: 'image/png' } }],
        },
      }),
    ]);

    expect(projection.blocks.map((block) => block.sourceRecordIds)).toEqual([
      ['image-1'],
      ['image-2'],
    ]);
  });

  // 【補足】ツール呼び出し（functionCall）とその結果（functionResponse）は別レコードだが、
  // 同じ呼び出し ID で 1 つの tool ブロックにまとめ、由来は両レコードの和集合にする。
  // ID に '__proto__' を使っているのは、JS のオブジェクトをマップ代わりに使うと壊れる特殊なキーでも
  // 正しく扱える（Map 等を使っている）ことを同時に確かめるため。
  it('unions tool start and result provenance on one block', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('root', null),
      record('tool-start', 'root', {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: '__proto__',
                name: 'read_file',
                args: { path: '/tmp/a' },
              },
            },
          ],
        },
      }),
      record('tool-result', 'tool-start', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: '__proto__',
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        },
        toolCallResult: { callId: '__proto__', resultDisplay: 'contents' },
      }),
    ]);

    const tool = projection.blocks.find((block) => block.kind === 'tool');
    expect(tool).toMatchObject({
      kind: 'tool',
      toolCallId: '__proto__',
      status: 'completed',
      sourceRecordIds: ['tool-start', 'tool-result'],
    });
  });

  // 【補足】Vision Bridge（画像・PDF を視覚モデルで文字に起こす仕組み）の通知（vision_bridge_notice）は、
  // 要約と注意書きを改行でつないだテキストとしてツールの表示内容に残すこと（変換した事実を利用者に開示するため）。
  it('keeps Vision Bridge disclosure in rendered tool content', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('tool-start', null, {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'read-1',
                name: 'read_file',
                args: { path: '/tmp/a.pdf' },
              },
            },
          ],
        },
      }),
      record('tool-result', 'tool-start', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'read-1',
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'read-1',
          resultDisplay: {
            type: 'vision_bridge_notice',
            summary: 'Transcribed PDF pages 1-2',
            notice: 'Converted 2 images via qwen3-vl-plus.',
          },
        },
      }),
    ]);

    expect(projection.blocks.find((block) => block.kind === 'tool')).toEqual(
      expect.objectContaining({
        content: expect.arrayContaining([
          {
            type: 'content',
            content: {
              type: 'text',
              text:
                'Transcribed PDF pages 1-2\n' +
                'Converted 2 images via qwen3-vl-plus.',
            },
          },
        ]),
      }),
    );
  });

  // 【補足】保存された ID はあくまでデータとして扱う。'__proto__' / 'constructor' など Object.prototype の
  // プロパティ名や、8,192 文字の長い ID でも、プロトタイプ汚染や取り違えを起こさずに処理できることを確認する。
  it('treats persisted identifiers as data, including prototype names', () => {
    const identifiers = [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'x'.repeat(8_192),
    ];
    const records: Record<string, unknown>[] = [record('__proto__', null)];
    let parentUuid = '__proto__';
    identifiers.forEach((callId, index) => {
      const startUuid = `start-${index}`;
      records.push(
        record(startUuid, parentUuid, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: callId,
                  name: 'read_file',
                  args: {},
                },
              },
            ],
          },
        }),
      );
      const resultUuid = `result-${index}`;
      records.push(
        record(resultUuid, startUuid, {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: callId,
                  name: 'read_file',
                  response: { output: 'ok' },
                },
              },
            ],
          },
          toolCallResult: { callId, resultDisplay: 'ok' },
        }),
      );
      parentUuid = resultUuid;
    });

    const projection = projectChatRecordsToDaemonTranscript(records);
    expect(
      projection.blocks
        .filter((block) => block.kind === 'tool')
        .map((block) => block.toolCallId),
    ).toEqual(identifiers);
    expect(projection.complete).toBe(true);
  });

  // 【補足】結果レコードが無いまま終わったツール呼び出し（宙ぶらりん = dangling）は status: 'failed' で確定し、
  // ID が無ければ 'qwen-replay-tool:レコードID:連番' を合成する。診断 missing_tool_result を残し、complete: false にする。
  it('finalizes dangling tools as failed and marks the projection incomplete', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('tool-start', null, {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ functionCall: { name: 'read_file', args: {} } }],
        },
      }),
    ]);

    expect(projection.blocks[0]).toMatchObject({
      kind: 'tool',
      status: 'failed',
      toolCallId: 'qwen-replay-tool:tool-start:0',
    });
    expect(projection.complete).toBe(false);
    expect(projection.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'missing_tool_result',
        affectsCompleteness: true,
        recordId: 'tool-start',
      }),
    );
  });

  // 【補足】レコードの最後がツール呼び出しでも、そのレコードのトークン使用量（usageMetadata）を
  // assistant ブロックの usage（inputTokens / outputTokens）として失わないこと。
  it('preserves assistant usage when the record ends with a tool call', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('assistant', null, {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            { text: 'I will read it' },
            {
              functionCall: {
                id: 'read-1',
                name: 'read_file',
                args: { path: '/tmp/a' },
              },
            },
          ],
        },
        usageMetadata: {
          promptTokenCount: 11,
          candidatesTokenCount: 7,
        },
      }),
    ]);

    expect(
      projection.blocks.find((block) => block.kind === 'assistant'),
    ).toMatchObject({
      kind: 'assistant',
      text: 'I will read it',
      usage: { inputTokens: 11, outputTokens: 7, cachedTokens: 0 },
    });
  });

  // 【補足】todo_write（TODO リスト更新ツール）の結果は、その時点の計画のスナップショット。
  // 上書きして 1 つにせず、更新ごとに別ブロック（別 toolCallId）として残し、履歴として追えるようにする。
  it('preserves each todo plan snapshot as a separate block', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('plan-1', null, {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'todo_write', response: {} } }],
        },
        toolCallResult: {
          callId: 'todo-1',
          resultDisplay: {
            type: 'todo_list',
            todos: [{ content: 'A', status: 'in_progress' }],
          },
        },
      }),
      record('plan-2', 'plan-1', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'todo_write', response: {} } }],
        },
        toolCallResult: {
          callId: 'todo-2',
          resultDisplay: {
            type: 'todo_list',
            todos: [
              { content: 'A', status: 'completed' },
              { content: 'B', status: 'pending' },
            ],
          },
        },
      }),
    ]);

    const plans = projection.blocks.filter(
      (block) => block.kind === 'tool' && block.toolName === 'todo_write',
    );
    expect(plans).toHaveLength(2);
    expect(plans.map((block) => block.sourceRecordIds)).toEqual([
      ['plan-1'],
      ['plan-2'],
    ]);
    expect(new Set(plans.map((block) => block.toolCallId)).size).toBe(2);
    expect(plans[0]).toMatchObject({
      resultPreview: {
        kind: 'todo_list',
        entries: [{ content: 'A', status: 'in_progress' }],
      },
    });
  });

  // 【補足】TODO が 1,001 件あってもプレビューは 1,000 件で打ち切り、truncated: true を付ける（UI の負荷対策）。
  it('marks a bounded todo preview as truncated', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('large-plan', null, {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'todo_write', response: {} } }],
        },
        toolCallResult: {
          callId: 'todo-large',
          resultDisplay: {
            type: 'todo_list',
            todos: Array.from({ length: 1_001 }, (_, index) => ({
              content: `Task ${index}`,
              status: 'pending',
            })),
          },
        },
      }),
    ]);
    const plan = projection.blocks.find(
      (block) => block.kind === 'tool' && block.toolName === 'todo_write',
    );

    expect(plan?.resultPreview).toMatchObject({
      kind: 'todo_list',
      truncated: true,
    });
    expect(
      plan?.resultPreview?.kind === 'todo_list'
        ? plan.resultPreview.entries.length
        : 0,
    ).toBe(1_000);
  });

  // 【補足】たまたま 'daemon-plan' という ID を持つ通常のツール呼び出しがあっても、
  // TODO 計画のブロックをそこへ誤って合流させないこと（2 つの tool ブロックが独立して残る）。
  it('does not merge a todo plan into a persisted daemon-plan tool id', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('tool-start', null, {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'daemon-plan',
                name: 'read_file',
                args: { path: '/tmp/a' },
              },
            },
          ],
        },
      }),
      record('tool-result', 'tool-start', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'daemon-plan',
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        },
        toolCallResult: { callId: 'daemon-plan', resultDisplay: 'contents' },
      }),
      record('plan', 'tool-result', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'todo_write', response: {} } }],
        },
        toolCallResult: {
          callId: 'todo-1',
          resultDisplay: {
            type: 'todo_list',
            todos: [{ content: 'A', status: 'completed' }],
          },
        },
      }),
    ]);

    const tools = projection.blocks.filter((block) => block.kind === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools).toContainEqual(
      expect.objectContaining({
        toolCallId: 'daemon-plan',
        toolName: 'read_file',
        rawInput: { path: '/tmp/a' },
        rawOutput: 'contents',
      }),
    );
    expect(tools).toContainEqual(
      expect.objectContaining({
        toolCallId: 'todo-1',
        toolName: 'todo_write',
        sourceRecordIds: ['plan'],
      }),
    );
  });

  // 【補足】壊れたレコード・存在しない親（履歴の欠落）・null や未知のパーツが混じっていても例外にせず、
  // それぞれ診断コードを記録したうえで、読めた部分（'kept'）は投影すること（部分的にでも表示できるように）。
  it('returns diagnostics for gaps and partial input', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      { broken: true },
      record('leaf', 'missing', {
        type: 'assistant',
        message: {
          role: 'model',
          parts: [null, { futurePart: true }, { text: 'kept' }],
        },
      }),
    ]);

    expect(projection.complete).toBe(false);
    expect(projection.diagnostics.map((item) => item.code)).toEqual(
      expect.arrayContaining([
        'invalid_record',
        'history_gap',
        'malformed_part',
        'unknown_record_or_part',
      ]),
    );
    expect(projection.blocks.at(-1)).toMatchObject({ text: 'kept' });
  });

  // 【補足】上限超過の 3 パターン: maxBlocks を超えたブロック数、1 パーツで 100,000 文字超、
  // ちょうど 100,000 文字に達した後に続くパーツ。いずれも truncated: true と対応する診断を出す。
  it('reports block and text truncation without scanning visible text', () => {
    const blocks = projectChatRecordsToDaemonTranscript(
      [
        record('root', null),
        record('answer', 'root', {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'answer' }] },
        }),
      ],
      { maxBlocks: 1 },
    );
    expect(blocks).toMatchObject({ complete: false, truncated: true });
    expect(blocks.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'transcript_blocks_truncated',
      }),
    );

    const text = projectChatRecordsToDaemonTranscript([
      record('root', null, {
        message: { role: 'user', parts: [{ text: 'x'.repeat(100_001) }] },
      }),
    ]);
    expect(text).toMatchObject({ complete: false, truncated: true });
    expect(text.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'transcript_text_truncated',
        recordId: 'root',
        path: expect.stringMatching(/^blocks\./),
      }),
    );

    const boundary = projectChatRecordsToDaemonTranscript([
      record('root', null, {
        message: {
          role: 'user',
          parts: [{ text: 'x'.repeat(100_000) }, { text: 'lost' }],
        },
      }),
    ]);
    expect(boundary).toMatchObject({ complete: false, truncated: true });
    expect(boundary.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'transcript_text_truncated' }),
    );
  });

  // 【補足】空入力や、表示対象のないアーティファクトイベントだけの入力は「空だが完全」な結果になること。
  it('returns an empty complete projection for empty and artifact-only input', () => {
    expect(projectChatRecordsToDaemonTranscript([])).toEqual({
      blocks: [],
      diagnostics: [],
      complete: true,
      truncated: false,
    });
    const artifact = projectChatRecordsToDaemonTranscript([
      record('artifact', null, {
        type: 'system',
        subtype: 'session_artifact_event',
        message: undefined,
      }),
    ]);
    expect(artifact.blocks).toEqual([]);
    expect(artifact.complete).toBe(true);
    expect(artifact.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'artifact_only' }),
    );
  });

  // 【補足】呼び出し側の誤り（maxBlocks が 0、別セッションのレコードが混在、指定した leafUuid が無い/空）は
  // 診断ではなく、code 付きの TranscriptProjectionInputError を投げて明確に失敗させる。
  it('rejects invalid options, mixed sessions, and missing explicit leaves', () => {
    expect(() =>
      projectChatRecordsToDaemonTranscript([], { maxBlocks: 0 }),
    ).toThrowError(
      expect.objectContaining<Partial<TranscriptProjectionInputError>>({
        code: 'invalid_max_blocks',
      }),
    );
    expect(() =>
      projectChatRecordsToDaemonTranscript([
        record('a', null),
        record('b', 'a', { sessionId: 'session-2' }),
      ]),
    ).toThrowError(
      expect.objectContaining<Partial<TranscriptProjectionInputError>>({
        code: 'mixed_session_ids',
      }),
    );
    expect(() =>
      projectChatRecordsToDaemonTranscript([record('a', null)], {
        leafUuid: 'missing',
      }),
    ).toThrowError(
      expect.objectContaining<Partial<TranscriptProjectionInputError>>({
        code: 'leaf_not_found',
      }),
    );
    expect(() =>
      projectChatRecordsToDaemonTranscript([record('a', null)], {
        leafUuid: '',
      }),
    ).toThrowError(
      expect.objectContaining<Partial<TranscriptProjectionInputError>>({
        code: 'leaf_not_found',
      }),
    );
  });

  // 【補足】ツール実行中に送られたユーザーメッセージ（mid_turn_user_message）の添付画像は、記録には
  // 参照（attachmentId）しか残らない。投影時は本体を復元できないので '[Attachment is no longer available]'
  // というプレースホルダーを表示し、モデル向けの内部的な前置き文ではなく displayText を表示テキストに使う。
  it('projects reference-only media records as unavailable placeholders', () => {
    const projection = projectChatRecordsToDaemonTranscript([
      record('mid-text-plus-image', null, {
        subtype: 'mid_turn_user_message',
        message: { role: 'user', parts: [{ text: 'look at this' }] },
        systemPayload: {
          displayText: 'look at this',
          attachmentReferences: [
            {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        },
      }),
      record('mid-image-only', 'mid-text-plus-image', {
        subtype: 'mid_turn_user_message',
        message: {
          role: 'user',
          parts: [{ text: '[User message received during tool execution]: ' }],
        },
        systemPayload: {
          displayText: '',
          attachmentReferences: [
            {
              type: 'image',
              attachmentId: 'media-2',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        },
      }),
    ]);

    const userBlocks = projection.blocks.filter(
      (block) => block.kind === 'user',
    );
    expect(userBlocks.map((block) => block.text)).toEqual([
      'look at this\n[Attachment is no longer available]',
      '[Attachment is no longer available]',
    ]);
    expect(userBlocks.map((block) => block.sourceRecordIds)).toEqual([
      ['mid-text-plus-image'],
      ['mid-image-only'],
    ]);
  });
});
