/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sticky-todos.ts の getStickyTodosFromLiveItems() の単体テスト。
// 履歴（ライブ項目配列）の中から「画面下部に固定表示すべき TODO リスト」を正しく選べるかを、
// ink 版 getStickyTodos（utils/todoSnapshot.ts）と同じ挙動（parity）になっているかという観点で検証する。
// 判定ルール: 最新の todo_write 結果の後に 2 項目以上続き、その後に新しいユーザー発言がなく、
// 全件 completed ではないときだけ TODO を返す。それ以外は null。
import { describe, expect, it } from 'vitest';
import { getStickyTodosFromLiveItems } from './sticky-todos.js';
import type { LiveHistoryItem, LiveToolItem } from './live-session-model.js';
import type { TodoItem } from '../components/TodoDisplay.js';

// 【補足】テスト用の TODO 項目。A=進行中、B=未着手、C=完了 の 3 状態を用意している。
const TODO_A: TodoItem = { id: 'a', content: 'A', status: 'in_progress' };
const TODO_B: TodoItem = { id: 'b', content: 'B', status: 'pending' };
const TODO_C: TodoItem = { id: 'c', content: 'C', status: 'completed' };

// 【補足】以下はテストデータを作るヘルパー（ファクトリ関数）。seq で id を一意にしている。
// toolWithTodos は todo_write ツールの結果（todos フィールド付き）を、userItem / assistantItem は
// ユーザー発言・アシスタント応答の履歴項目を作る。戻り値の型注釈 `: LiveToolItem` などで
// オブジェクトリテラルが型に合っているかをコンパイル時にチェックしている。
let seq = 0;
const toolWithTodos = (todos: TodoItem[]): LiveToolItem => ({
  kind: 'tool',
  id: `t${++seq}`,
  tool: 'todo_write',
  title: 'todo_write',
  output: '',
  done: true,
  todos,
});
const userItem = (): LiveHistoryItem => ({
  kind: 'user',
  id: `u${++seq}`,
  text: 'hi',
});
const assistantItem = (): LiveHistoryItem => ({
  kind: 'assistant',
  id: `a${++seq}`,
  text: 'done',
  streaming: false,
});

describe('getStickyTodosFromLiveItems (ink getStickyTodos parity)', () => {
  // 【補足】TODO を含むツール結果が一つもなければ、固定表示するものはない。
  it('returns null when no tool carries a todo snapshot', () => {
    expect(
      getStickyTodosFromLiveItems([userItem(), assistantItem()]),
    ).toBeNull();
  });

  // 【補足】TODO の直後（後ろの項目が 0 個・1 個）はまだ履歴内にインライン表示されて見えているので、
  // 二重表示を避けるため固定表示しないことを確認する。
  it('suppresses a snapshot with fewer than two items after it', () => {
    const items = [userItem(), toolWithTodos([TODO_A, TODO_B])];
    expect(getStickyTodosFromLiveItems(items)).toBeNull();

    const oneAfter = [...items, assistantItem()];
    expect(getStickyTodosFromLiveItems(oneAfter)).toBeNull();
  });

  // 【補足】後ろに 2 項目続いたら固定表示を開始する。toBe は参照の同一性を比べるので、
  // コピーではなく元の配列がそのまま返ることも確かめている。
  it('returns the snapshot once two items follow it', () => {
    const todos = [TODO_A, TODO_B];
    const items: LiveHistoryItem[] = [
      userItem(),
      toolWithTodos(todos),
      assistantItem(),
      assistantItem(),
    ];
    expect(getStickyTodosFromLiveItems(items)).toBe(todos);
  });

  // 【補足】ユーザーが新しく発言したら、前のターンの TODO は古い（stale）とみなして出さない。
  it('does not resurface stale todos after a new user turn', () => {
    const items: LiveHistoryItem[] = [
      toolWithTodos([TODO_A, TODO_B]),
      assistantItem(),
      assistantItem(),
      userItem(),
    ];
    expect(getStickyTodosFromLiveItems(items)).toBeNull();
  });

  // 【補足】全項目が完了済みなら、もう見せる必要がないので null。
  it('returns null when every todo is completed', () => {
    const items: LiveHistoryItem[] = [
      toolWithTodos([TODO_C, { ...TODO_C, id: 'c2' }]),
      assistantItem(),
      assistantItem(),
    ];
    expect(getStickyTodosFromLiveItems(items)).toBeNull();
  });

  // 【補足】空の TODO リスト（「TODO を全部消した」状態）も最新スナップショットとして扱い、
  // それより前の [TODO_A] を掘り起こさないことを確認する。これが無いと消したはずの TODO が復活する。
  it('treats an empty todo list as a snapshot and stops searching earlier ones', () => {
    const items: LiveHistoryItem[] = [
      toolWithTodos([TODO_A]),
      assistantItem(),
      toolWithTodos([]),
      assistantItem(),
      assistantItem(),
    ];
    expect(getStickyTodosFromLiveItems(items)).toBeNull();
  });

  // 【補足】TODO が複数回更新された場合は、最新（配列の後ろ側）のものを採用する。
  it('prefers the most recent snapshot', () => {
    const latest = [TODO_B];
    const items: LiveHistoryItem[] = [
      toolWithTodos([TODO_A]),
      assistantItem(),
      toolWithTodos(latest),
      assistantItem(),
      assistantItem(),
    ];
    expect(getStickyTodosFromLiveItems(items)).toBe(latest);
  });

  // 【補足】todos を持たない普通のツール結果（read_file）は TODO スナップショットとして扱わず、
  // 「後ろに続く項目」の 1 つとして数えるだけであることを確認する。
  it('ignores tools without a snapshot between user turns', () => {
    const todos = [TODO_A];
    const items: LiveHistoryItem[] = [
      toolWithTodos(todos),
      assistantItem(),
      {
        kind: 'tool',
        id: `t${++seq}`,
        tool: 'read_file',
        title: 'read_file',
        output: 'x',
        done: true,
        success: true,
      },
    ];
    expect(getStickyTodosFromLiveItems(items)).toBe(todos);
  });
});
