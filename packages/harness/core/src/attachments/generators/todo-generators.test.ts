/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: todo-generators.ts のユニットテスト。
// write_todos ツールで書いた ToDo リストがしばらく（アシスタント 10 ターン）更新されていないとき、
// 未完了の項目を todo_reminder 添付で思い出させる getTodoReminderAttachments() と、
// 会話履歴から最新の ToDo を取り出す extractTodosFromHistory()（圧縮前の保存に使われる）を検証する。
// 重点は「完了（completed）・取り消し（cancelled）といった終端状態の項目を蘇らせない」こと。
//
import { describe, expect, it } from 'vitest';
import { WRITE_TODOS_TOOL_NAME } from '../../tools/tool-names.js';
import type { Todo } from '../../tools/tools.js';
import type {
  Message,
  ContentBlock,
} from '../../protocol/transcript/message.js';
import { cloneUsage } from '../../protocol/provider/empty-usage.js';
import {
  extractTodosFromHistory,
  getTodoReminderAttachments,
} from './todo-generators.js';

// 【補足】アシスタントの応答メッセージを作るヘルパー（型を満たすための項目も埋めている）。
function assistantMessage(content: ContentBlock[]): Message {
  return {
    type: 'assistant',
    uuid: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: crypto.randomUUID(),

      content,

      model: 'test-model',
      stop_reason: null,

      usage: cloneUsage(),
    },
  };
}

// 【補足】write_todos ツールを呼び出して ToDo リストを書き込んだアシスタントメッセージを作る。
function todoWriteMessage(todos: Todo[]): Message {
  return assistantMessage([
    {
      type: 'tool_use',
      id: crypto.randomUUID(),
      name: WRITE_TODOS_TOOL_NAME,
      input: { todos },
    },
  ]);
}

// 【補足】ツールを呼ばないアシスタントのターンを count 個作る（ToDo を放置したターンの再現）。
function idleAssistantTurns(count: number): Message[] {
  return Array.from({ length: count }, (_, i) =>
    assistantMessage([{ type: 'text', text: `turn ${i}` }]),
  );
}

describe('getTodoReminderAttachments', () => {
  // 【補足】全項目が終端状態（完了・取り消し）なら、10 ターン経っても ToDo リストを復活させず、
  // 抽出結果も空、リマインダーも出さないこと。終わった作業をモデルに再開させないため。
  it('does not resurrect a todo list with only terminal items', () => {
    const terminalTodos: Todo[] = [
      { description: 'First task', status: 'completed' },
      { description: 'Second task', status: 'cancelled' },
    ];
    const messages = [
      todoWriteMessage(terminalTodos),
      ...idleAssistantTurns(10),
    ];

    expect(extractTodosFromHistory(messages)).toEqual([]);
    expect(getTodoReminderAttachments(messages, true)).toEqual([]);
  });

  // 【補足】古くなった ToDo リストでは、終端でない項目（pending・blocked）だけを含むリマインダーを出すこと。
  it('only reminds for non-terminal items in a stale todo list', () => {
    const todos: Todo[] = [
      { description: 'Done task', status: 'completed' },
      { description: 'Next task', status: 'pending' },
      { description: 'Dropped task', status: 'cancelled' },
      { description: 'Blocked task', status: 'blocked' },
    ];
    const messages = [todoWriteMessage(todos), ...idleAssistantTurns(10)];
    const nonTerminalTodos: Todo[] = [
      { description: 'Next task', status: 'pending' },
      { description: 'Blocked task', status: 'blocked' },
    ];

    expect(getTodoReminderAttachments(messages, true)).toEqual([
      {
        type: 'todo_reminder',
        content: nonTerminalTodos,
        itemCount: 2,
      },
    ]);
  });
});
