/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI resume path replays a real session (ChatRecord shapes
 * as persisted under ~/.qwen/projects/<dir>/chats/<id>.jsonl) through the
 * transcript adapter into the neutral model: user / assistant / tool /
 * thought all surface, tool results pair with their calls, and the replay
 * ends with `done` so the composer returns to the ready state.
 *
 * 日本語
 * OpenTUI のセッション再開（resume）処理が、実際のセッション（~/.qwen/projects/<dir>/chats/<id>.jsonl
 * に保存される ChatRecord の形）を、トランスクリプトアダプターを通してレンダラー非依存のモデルへ
 * 再生（replay）できることを検証する。ユーザー発言・アシスタント応答・ツール・思考（thought）が
 * すべて表示され、ツール結果は対応するツール呼び出しと対になり、再生は最後に `done` で終わって
 * 入力欄（composer）が入力可能な状態に戻ること。
 */

// 【補足】このファイルの役割: resume-session.ts のテスト。/resume や --resume で過去の会話を開くと、
// 保存済みの ChatRecord（1 行 1 レコードの JSONL）を、ライブ実行時と同じストリームイベント
// （OpenTuiStreamEvent: user / thinking / tool-start / tool-result / tool-end / text / done など）に
// 変換して画面に再生する。主な呼び出し元は session-picker.tsx（resumeEventsFromSession）と
// 起動時の再開処理（resumeEventsFromConfig）。各イベントには canonicalHistoryItem（正本の履歴アイテム）が
// 付き、後で /rewind（巻き戻し）などに使われるため、表示だけでなく正本の形も細かく検証している。

import { describe, it, expect } from 'vitest';
import {
  resumeEventsFromConfig,
  resumeEventsFromSession as replaySession,
} from './resume-session.js';
import { foldLiveEvent, rewindBoundaryHistory } from './live-session-model.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import type { ChatRecord, Config } from '@qwen-code/qwen-code-core';

const CALL_ID = 'call_1bd0c3272fc749f6a25cd2c8';

// 【補足】本物の resumeEventsFromSession（import 時に replaySession へ別名化）を包むテスト用ラッパー。
// テストでは各レコードの関心のある項目（Partial<ChatRecord>）だけ書けば済むよう、uuid・親 uuid・
// セッション ID・タイムスタンプ等の必須項目をここで補う。parentUuid は直前のレコードを指す
// 一本鎖になる（先頭は null）。
function resumeEventsFromSession(
  input: { conversation: { messages: Array<Partial<ChatRecord>> } },
  config?: Config,
) {
  return replaySession(
    {
      conversation: {
        sessionId: 's1',
        projectHash: 'project',
        startTime: '2026-10-21T00:00:00Z',
        lastUpdated: '2026-10-21T00:00:00Z',
        messages: input.conversation.messages.map((record, index) => ({
          uuid: String(index),
          parentUuid: index ? String(index - 1) : null,
          sessionId: 's1',
          timestamp: '2026-10-21T00:00:00Z',
          cwd: '/owned',
          version: 'test',
          type: 'user',
          ...record,
        })),
      },
    },
    config,
  );
}

// 【補足】典型的な 1 ターン分の会話サンプル（中国語の文面は実データ由来と思われる）:
//   1. ユーザー: 「README を読んで」
//   2. アシスタント: 思考（thought: true）＋ read_file ツール呼び出し（functionCall）
//   3. ツール結果（tool_result）: CALL_ID で 2 の呼び出しと対応付く
//   4. アシスタント: 「README の内容を読みました」
function sampleMessages(): Array<Partial<ChatRecord>> {
  return [
    {
      type: 'user',
      message: { role: 'user', parts: [{ text: '读一下 README' }] },
    },
    {
      type: 'assistant',
      message: {
        role: 'model',
        parts: [
          { text: '我先看看文件。', thought: true },
          { functionCall: { id: CALL_ID, name: 'read_file', args: {} } },
        ],
      },
    },
    {
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [{ functionResponse: { id: CALL_ID, name: 'read_file' } }],
      },
      toolCallResult: {
        callId: CALL_ID,
        status: 'success',
        resultDisplay: '# README\nhello',
      },
    },
    {
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'README 内容已读取。' }] },
    },
  ];
}

describe('opentui resume mapping', () => {
  // 【補足】promptId（どのターンのプロンプトか）を保持すること、スラッシュコマンドの記録（system/slash_command）は
  // ユーザー行として再生すること、subtype 付きの合成ユーザーレコード（goal_runtime など、ユーザーが
  // 直接入力していないもの）は表示しないことを確認する。同じ文面 'same' が 2 回あっても別の行
  // （historyId が 4 つとも異なる）として残る。
  it('retains canonical prompt identity and skips synthetic user records', () => {
    const events = resumeEventsFromSession({
      conversation: {
        messages: [
          {
            type: 'user',
            promptId: 'p1',
            message: { role: 'user', parts: [{ text: 'same' }] },
          },
          {
            type: 'system',
            subtype: 'slash_command',
            promptId: 'p2',
            systemPayload: {
              phase: 'invocation',
              rawCommand: '/skill',
              sentToModel: true,
            },
          },
          {
            type: 'system',
            subtype: 'slash_command',
            systemPayload: {
              phase: 'invocation',
              rawCommand: '/about',
              sentToModel: false,
            },
          },
          {
            type: 'user',
            subtype: 'goal_runtime',
            message: { role: 'user', parts: [{ text: 'hidden' }] },
          },
          {
            type: 'user',
            promptId: 'p3',
            message: { role: 'user', parts: [{ text: 'same' }] },
          },
        ],
      },
    });
    const users = events.filter((event) => event.type === 'user');
    expect(
      users.map(({ text, promptId, sentToModel }) => ({
        text,
        promptId,
        sentToModel,
      })),
    ).toEqual([
      { text: 'same', promptId: 'p1', sentToModel: undefined },
      { text: '/skill', promptId: 'p2', sentToModel: true },
      { text: '/about', promptId: undefined, sentToModel: false },
      { text: 'same', promptId: 'p3', sentToModel: undefined },
    ]);
    expect(new Set(users.map(({ historyId }) => historyId)).size).toBe(4);
  });

  // 【補足】サンプル会話が期待どおりのイベント列に変換されることを丸ごと比較する。
  // ポイント: ツール関連の 3 イベントは同じ tool_group を canonicalHistoryItem として共有する／
  // ツール完了後とアシスタント応答後にそれぞれ done が入る／promptId の無い古い記録には
  // 'legacy-record:<番号>' という rewindId が付く（巻き戻し境界の識別用）。
  // expect.any(Number) は「数値なら何でもよい」というマッチャー（ID の具体値に依存しないため）。
  it('replays user / thought / tool-call / tool-result / assistant turns', () => {
    const events = resumeEventsFromSession({
      conversation: { messages: sampleMessages() },
    });

    const toolGroup = {
      id: expect.any(Number),
      type: 'tool_group',
      tools: [
        {
          callId: CALL_ID,
          name: 'read_file',
          args: {},
          description: '',
          confirmationDetails: undefined,
          resultDisplay: '# README\nhello',
          status: 'Success',
        },
      ],
    };
    expect(events).toEqual([
      {
        type: 'user',
        text: '读一下 README',
        canonicalHistoryItem: {
          id: expect.any(Number),
          type: 'user',
          text: '读一下 README',
          rewindId: 'legacy-record:0',
        },
        historyId: expect.any(Number),
        promptId: undefined,
        sentToModel: undefined,
      },
      {
        type: 'thinking',
        delta: '我先看看文件。',
        canonicalHistoryItem: {
          id: expect.any(Number),
          type: 'gemini_thought',
          text: '我先看看文件。',
        },
        historyId: expect.any(Number),
      },
      {
        type: 'thinking-end',
        historyId: expect.any(Number),
        canonicalHistoryItem: {
          id: expect.any(Number),
          type: 'gemini_thought',
          text: '我先看看文件。',
        },
      },
      {
        type: 'tool-start',
        historyId: expect.any(Number),
        id: CALL_ID,
        tool: 'read_file',
        title: 'read_file',
        canonicalHistoryItem: toolGroup,
      },
      {
        type: 'tool-result',
        id: CALL_ID,
        display: '# README\nhello',
        canonicalHistoryItem: toolGroup,
        historyId: expect.any(Number),
      },
      {
        type: 'tool-end',
        id: CALL_ID,
        success: true,
        summary: 'ok',
        canonicalHistoryItem: toolGroup,
        historyId: expect.any(Number),
      },
      { type: 'done' },
      {
        type: 'text',
        delta: 'README 内容已读取。',
        canonicalHistoryItem: {
          id: expect.any(Number),
          type: 'gemini',
          text: 'README 内容已读取。',
          timestamp: Date.parse('2026-10-21T00:00:00Z'),
        },
        historyId: expect.any(Number),
        timestamp: Date.parse('2026-10-21T00:00:00Z'),
      },
      { type: 'done' },
    ]);
  });

  // 【補足】再生イベントを表示行に畳み込んだ後でも、巻き戻し境界のユーザー行が legacy-record:0 の
  // rewindId を保持し、存在しない promptId をでっち上げていないことを確認する。
  it('preserves recovered legacy identity through the displayed rewind boundary', () => {
    const events = resumeEventsFromSession({
      conversation: { messages: sampleMessages() },
    });
    const items = events.reduce(
      (history, event) => foldLiveEvent(history, event),
      [] as ReturnType<typeof foldLiveEvent>,
    );
    const boundary = rewindBoundaryHistory(items).find(
      (item) => item.type === 'user',
    );
    expect(boundary).toMatchObject({
      type: 'user',
      text: '读一下 README',
      rewindId: 'legacy-record:0',
    });
    expect(boundary).not.toHaveProperty('promptId', expect.any(String));
  });

  it('carries FileDiff tool results as structured diff events', () => {
    const fileDiff = '@@ -1,1 +1,1 @@\n-old\n+new';
    const events: OpenTuiStreamEvent[] = resumeEventsFromSession({
      conversation: {
        messages: [
          {
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ functionCall: { id: 'c1', name: 'edit', args: {} } }],
            },
          },
          {
            type: 'tool_result',
            message: {
              role: 'user',
              parts: [{ functionResponse: { id: 'c1', name: 'edit' } }],
            },
            toolCallResult: {
              callId: 'c1',
              status: 'success',
              resultDisplay: {
                fileDiff,
                fileName: 'a.txt',
                originalContent: 'old',
                newContent: 'new',
              },
            },
          },
        ],
      },
    });
    // Never the "[object Object]" the previous String() flattening produced.
    // 以前の String() による平坦化で出ていた "[object Object]" には決してならないこと。
    // 【補足】編集ツールの結果（FileDiff オブジェクト）は文字列ではなく diff 情報として渡し、
    // 画面側で差分表示できるようにする。
    expect(events).toContainEqual({
      type: 'tool-result',
      historyId: expect.any(Number),
      id: 'c1',
      display: '',
      diff: { fileDiff, fileName: 'a.txt' },
      canonicalHistoryItem: {
        id: expect.any(Number),
        type: 'tool_group',
        tools: [
          {
            callId: 'c1',
            name: 'edit',
            args: {},
            description: '',
            confirmationDetails: undefined,
            status: 'Success',
            resultDisplay: {
              fileDiff,
              fileName: 'a.txt',
              originalContent: 'old',
              newContent: 'new',
            },
          },
        ],
      },
    });
  });

  // 【補足】todo_write ツールの結果も同様に、生の JSON 文字列ではなく todos 配列として渡ることを確認。
  // `as const` は文字列をリテラル型（'completed' など）として扱わせ、status のユニオン型に合わせるため。
  it('carries TodoWrite results as a todo list, not as raw JSON', () => {
    const todos = [
      { id: '1', content: 'write the design', status: 'completed' as const },
      { id: '2', content: 'run the matrix', status: 'in_progress' as const },
    ];
    const events: OpenTuiStreamEvent[] = resumeEventsFromSession({
      conversation: {
        messages: [
          {
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ functionCall: { id: 'c1', name: 'todo_write' } }],
            },
          },
          {
            type: 'tool_result',
            message: {
              role: 'user',
              parts: [{ functionResponse: { id: 'c1', name: 'todo_write' } }],
            },
            toolCallResult: {
              callId: 'c1',
              status: 'success',
              resultDisplay: { type: 'todo_list', todos },
            },
          },
        ],
      },
    });
    expect(events).toContainEqual({
      type: 'tool-result',
      historyId: expect.any(Number),
      id: 'c1',
      display: '',
      todos,
      canonicalHistoryItem: {
        id: expect.any(Number),
        type: 'tool_group',
        tools: [
          {
            callId: 'c1',
            name: 'todo_write',
            args: {},
            description: '',
            confirmationDetails: undefined,
            resultDisplay: { type: 'todo_list', todos },
            status: 'Success',
          },
        ],
      },
    });
  });

  // 【補足】イベント列を foldLiveEvent で表示行に畳み込むと、user / thinking / tool / assistant の
  // 4 行になり、ツールと思考は完了済み（done=true）になることを確認する。
  it('folds the replay into render-ready history items', () => {
    const events = resumeEventsFromSession({
      conversation: { messages: sampleMessages() },
    });
    const items = events.reduce(
      (acc, ev) => foldLiveEvent(acc, ev),
      [] as ReturnType<typeof foldLiveEvent>,
    );

    expect(items.map((it) => it.kind)).toEqual([
      'user',
      'thinking',
      'tool',
      'assistant',
    ]);
    const tool = items[2];
    if (tool.kind !== 'tool') throw new Error('expected tool item');
    expect(tool.done).toBe(true);
    expect(tool.output).toBe('# README\nhello');
    const thought = items[1];
    if (thought.kind !== 'thinking') throw new Error('expected thinking item');
    expect(thought.done).toBe(true);
    // Replay must leave the composer ready, not "streaming".
    // 再生後、入力欄は「ストリーミング中」ではなく入力可能な状態でなければならない。
    // 【補足】最後のイベントが done でないと、UI は応答待ちのままになりユーザーが入力できない。
    // 続くループでは、各イベントの canonicalHistoryItem.id と historyId が一致することも確認している。
    expect(events[events.length - 1]).toEqual({ type: 'done' });
    for (const event of events) {
      if ('canonicalHistoryItem' in event && event.canonicalHistoryItem) {
        expect(event.canonicalHistoryItem.id).toBe(event.historyId);
      }
    }
  });

  // 【補足】status: 'error' のツール結果は tool-end の success=false、表示ステータス 'Error' になる。
  it('marks errored tool results as failed', () => {
    const events = resumeEventsFromSession({
      conversation: {
        messages: [
          {
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ functionCall: { id: 'c1', name: 'run_shell' } }],
            },
          },
          {
            type: 'tool_result',
            message: {
              role: 'user',
              parts: [{ functionResponse: { id: 'c1', name: 'run_shell' } }],
            },
            toolCallResult: { callId: 'c1', status: 'error' },
          },
        ],
      },
    });
    expect(events).toContainEqual({
      type: 'tool-end',
      historyId: expect.any(Number),
      id: 'c1',
      success: false,
      summary: 'error',
      canonicalHistoryItem: {
        id: expect.any(Number),
        type: 'tool_group',
        tools: [
          {
            callId: 'c1',
            name: 'run_shell',
            args: {},
            description: '',
            confirmationDetails: undefined,
            resultDisplay: undefined,
            status: 'Error',
          },
        ],
      },
    });
  });

  it('skips subtyped user records and replays slash-command invocations', () => {
    const events = resumeEventsFromSession({
      conversation: {
        messages: [
          {
            type: 'user',
            subtype: 'goal_runtime',
            message: { role: 'user', parts: [{ text: 'hidden' }] },
          },
          {
            type: 'system',
            subtype: 'slash_command',
            systemPayload: { phase: 'invocation', rawCommand: '/compact' },
          },
        ],
      },
    });
    expect(events).toEqual([
      {
        type: 'user',
        text: '/compact',
        canonicalHistoryItem: {
          id: expect.any(Number),
          type: 'user',
          text: '/compact',
        },
        historyId: expect.any(Number),
        promptId: undefined,
        sentToModel: undefined,
      },
      { type: 'done' },
    ]);
  });

  // 【補足】Mod（拡張の一種）が自動送信したプロンプト（provenance: 'mod_prompt'）は、内部用の枠付き
  // テキスト（<qwen:mod-prompt>…）をユーザー発言として出さず、「Mod <名前>: <表示用テキスト>」という
  // info 行として復元する。ユーザーが自分で入力したように見えるのを避けるため。
  it("restores a Mod's own prompt as the line naming the Mod", () => {
    const events = resumeEventsFromSession({
      conversation: {
        messages: [
          {
            type: 'user',
            provenance: 'mod_prompt',
            message: {
              role: 'user',
              parts: [{ text: '<qwen:mod-prompt>framed</qwen:mod-prompt>' }],
            },
            systemPayload: {
              displayText: 'List the TODOs',
              hookContext: '',
              mod: 'followup-mod',
            },
          },
          {
            type: 'assistant',
            message: { role: 'model', parts: [{ text: 'Two TODOs.' }] },
          },
        ],
      },
    });
    expect(events.filter((event) => event.type === 'user')).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'info',
        text: 'Mod followup-mod: List the TODOs',
      }),
    );
  });

  // 【補足】resumeEventsFromConfig は起動時（--resume 等）に Config から再開対象の会話を読む入口。
  // 再開対象が無ければ undefined（再生しない）、あれば先頭がユーザー行・末尾が done のイベント列を返す。
  it('returns undefined for a config without a resumed session', () => {
    const config = {
      getResumedSessionData: () => undefined,
    } as unknown as Config;
    expect(resumeEventsFromConfig(config)).toBeUndefined();
  });

  it('reads the resumed conversation from the config when present', () => {
    const config = {
      getResumedSessionData: () => ({
        conversation: {
          messages: sampleMessages().map((record, index) => ({
            ...record,
            uuid: String(index),
            timestamp: '2026-10-21T00:00:00Z',
          })),
        },
      }),
      getToolRegistry: () => ({ getTool: () => undefined }),
    } as unknown as Config;
    const events = resumeEventsFromConfig(config);
    expect(events?.[0]).toEqual({
      type: 'user',
      text: '读一下 README',
      canonicalHistoryItem: {
        id: expect.any(Number),
        type: 'user',
        text: '读一下 README',
        rewindId: 'legacy-record:0',
      },
      historyId: expect.any(Number),
      promptId: undefined,
      sentToModel: undefined,
    });
    expect(events?.at(-1)).toEqual({ type: 'done' });
  });
});
