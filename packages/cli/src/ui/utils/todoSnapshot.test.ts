/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';
import { ToolCallStatus } from '../types.js';
import {
  STICKY_TODO_MAX_VISIBLE_ITEMS,
  getStickyTodoMaxVisibleItems,
  getStickyTodoMaxVisibleItemsForMode,
  getStickyTodos,
  getStickyTodosLayoutKey,
  getStickyTodosRenderKey,
} from './todoSnapshot.js';

// 【補足】このファイルの役割: ./todoSnapshot.ts のテスト。
// TodoWrite ツールが返した TODO リスト（resultDisplay の type: 'todo_list'）を、会話がスクロールして
// 本文中の TODO 表示が見えなくなった後も画面上部に「固定表示（sticky）」するための判定とレイアウト計算を検証する。
// getStickyTodos() の表示条件（すべて満たすと TODO 配列、どれかを外れると null）:
//   1. 保留中（pending、まだ確定していない描画中の項目）に新しい todo_list が無い（あれば本文側に見えている）
//   2. 履歴の最新 todo_list が空でなく、全項目完了でもない（unchanged: true のものは飛ばして 1 つ前を見る）
//   3. そのスナップショットの後に履歴項目が 2 件以上ある（本文の TODO が画面外へ流れた可能性が高い）
//   4. その後にユーザーの新しい発話（スラッシュコマンド含む）が無い
// 本体は packages/cli/src/ui/AppContainer.tsx から呼ばれ、packages/cli/src/ui/components/StickyTodoList.tsx が描画する。

// 【補足】内容 content の pending TODO を 1 件持つ TodoWrite のツールグループ履歴項目を作る。
// withId を渡すと確定済み履歴（HistoryItem、id 付き）、省略すると保留中の項目（HistoryItemWithoutId）になる。
function makeTodoToolGroup(
  content: string,
  withId?: number,
): HistoryItem | HistoryItemWithoutId {
  const item = {
    type: 'tool_group' as const,
    tools: [
      {
        callId: `todo-${content}`,
        name: 'TodoWrite',
        description: 'Update todos',
        resultDisplay: {
          type: 'todo_list' as const,
          todos: [
            {
              id: `todo-${content}`,
              content,
              status: 'pending' as const,
            },
          ],
        },
        status: ToolCallStatus.Success,
        confirmationDetails: undefined,
      },
    ],
  };

  if (withId !== undefined) {
    return { ...item, id: withId };
  }

  return item;
}

// 【補足】任意の TODO 配列（状態も指定可）を持つツールグループを作る版。
function makeCustomTodoToolGroup(
  todos: Array<{
    id: string;
    content: string;
    status: 'pending' | 'in_progress' | 'completed';
  }>,
  withId?: number,
): HistoryItem | HistoryItemWithoutId {
  const item = {
    type: 'tool_group' as const,
    tools: [
      {
        callId: 'todo-custom',
        name: 'TodoWrite',
        description: 'Update todos',
        resultDisplay: {
          type: 'todo_list' as const,
          todos,
        },
        status: ToolCallStatus.Success,
        confirmationDetails: undefined,
      },
    ],
  };

  if (withId !== undefined) {
    return { ...item, id: withId };
  }

  return item;
}

// 【補足】空の TODO 配列（リストを消去した状態）を返すツールグループを作る。
function makeEmptyTodoToolGroup(
  withId?: number,
): HistoryItem | HistoryItemWithoutId {
  const item = {
    type: 'tool_group' as const,
    tools: [
      {
        callId: 'todo-clear',
        name: 'TodoWrite',
        description: 'Clear todos',
        resultDisplay: {
          type: 'todo_list' as const,
          todos: [],
        },
        status: ToolCallStatus.Success,
        confirmationDetails: undefined,
      },
    ],
  };

  if (withId !== undefined) {
    return { ...item, id: withId };
  }

  return item;
}

// 【補足】モデル（LLM）の応答テキストの履歴項目を作る。スナップショットの「後続項目」として使う。
function makeLlmHistoryItem(text: string, id: number): HistoryItem {
  return {
    type: 'gemini',
    id,
    text,
  };
}

// 【補足】ユーザー発話の履歴項目を作る。sentToModel=false はモデルに送られないローカルのスラッシュコマンドを表す。
function makeUserHistoryItem(
  text: string,
  id: number,
  sentToModel?: boolean,
): HistoryItem {
  return {
    type: 'user',
    id,
    text,
    ...(sentToModel === undefined ? {} : { sentToModel }),
  };
}

// 【補足】sticky 表示するか否か（と表示する TODO）を決める getStickyTodos() の条件ごとの検証。
describe('getStickyTodos', () => {
  it('returns the latest todo snapshot from history', () => {
    const history = [
      makeTodoToolGroup('first task', 1),
      makeTodoToolGroup('latest history task', 2),
      makeLlmHistoryItem('First response after todo', 3),
      makeLlmHistoryItem('Second response after todo', 4),
    ] as HistoryItem[];

    expect(getStickyTodos(history, [])).toEqual([
      {
        id: 'todo-latest history task',
        content: 'latest history task',
        status: 'pending',
      },
    ]);
  });

  // 【補足】resultDisplay が文字列 'null'（JSON.parse すると null）でも例外にせず無視し、その前のスナップショットを使うことを確認。
  it('ignores a result display whose JSON is null', () => {
    const todos = [
      {
        id: 'todo-1',
        content: 'Keep this task',
        status: 'in_progress' as const,
      },
    ];
    const history: HistoryItem[] = [
      makeCustomTodoToolGroup(todos, 1) as HistoryItem,
      {
        type: 'tool_group',
        id: 2,
        tools: [
          {
            callId: 'null-display',
            name: 'TodoWrite',
            description: 'Update todos',
            resultDisplay: 'null',
            status: ToolCallStatus.Success,
            confirmationDetails: undefined,
          },
        ],
      },
      makeLlmHistoryItem('Response', 3),
    ];

    expect(getStickyTodos(history, [])).toEqual(todos);
  });

  // 【補足】保留中の項目に新しい TODO があれば、それが本文に表示中なので sticky には出さない（二重表示防止）。
  it('does not show sticky todos while a pending todo snapshot is visible', () => {
    const history = [makeTodoToolGroup('history task', 1)] as HistoryItem[];
    const pendingHistoryItems = [
      makeTodoToolGroup('pending task'),
    ] as HistoryItemWithoutId[];

    expect(getStickyTodos(history, pendingHistoryItems)).toBeNull();
  });

  // 【補足】最新のスナップショットが空リスト（TODO を全消去）なら、古いリストに戻らず null。
  it('returns null when the latest todo snapshot clears the list', () => {
    const history = [makeTodoToolGroup('history task', 1)] as HistoryItem[];
    const pendingHistoryItems = [
      makeEmptyTodoToolGroup(),
    ] as HistoryItemWithoutId[];

    expect(getStickyTodos(history, pendingHistoryItems)).toBeNull();
  });

  // 【補足】TODO が履歴の最新項目なら本文にまだ見えているので非表示。
  it('keeps sticky todos hidden when the latest history todo is still the newest item', () => {
    const history = [
      makeLlmHistoryItem('Earlier response', 1),
      makeTodoToolGroup('latest history task', 2),
    ] as HistoryItem[];

    expect(getStickyTodos(history, [])).toBeNull();
  });

  // 【補足】後続が 1 件だけならまだ見えている可能性が高いので非表示（閾値は 2 件）。
  it('keeps sticky todos hidden when the latest history todo has only one following item', () => {
    const history = [
      makeTodoToolGroup('latest history task', 1),
      makeLlmHistoryItem('One response after todo', 2),
    ] as HistoryItem[];

    expect(getStickyTodos(history, [])).toBeNull();
  });

  // 【補足】後続が 2 件以上になれば本文の TODO は流れたとみなし、sticky 表示する。
  it('shows sticky todos once later history has likely moved the inline todo away', () => {
    const history = [
      makeTodoToolGroup('latest history task', 1),
      makeLlmHistoryItem('First response after todo', 2),
      makeLlmHistoryItem('Second response after todo', 3),
    ] as HistoryItem[];

    expect(getStickyTodos(history, [])).toEqual([
      {
        id: 'todo-latest history task',
        content: 'latest history task',
        status: 'pending',
      },
    ]);
  });

  // 【補足】全項目が completed なら役目を終えたので表示しない。
  it('returns null when the latest history todo snapshot is fully completed', () => {
    const history = [
      makeCustomTodoToolGroup(
        [
          {
            id: 'todo-1',
            content: 'Run tests',
            status: 'completed',
          },
          {
            id: 'todo-2',
            content: 'Summarize results',
            status: 'completed',
          },
        ],
        1,
      ),
      makeLlmHistoryItem('First response after todo', 2),
      makeLlmHistoryItem('Second response after todo', 3),
    ] as HistoryItem[];

    expect(getStickyTodos(history, [])).toBeNull();
  });

  it('hides sticky todos when a new user message starts after the snapshot', () => {
    // Simulates: turn N creates todos → turn N ends → turn N+1 user message
    // The stale todo list from turn N should not resurface.
    // 想定: ターン N で TODO を作成 → ターン N 終了 → ターン N+1 のユーザー発話。
    // ターン N の古い TODO リストが再び現れてはならない。
    const history = [
      makeUserHistoryItem('Do the tasks', 1),
      makeTodoToolGroup('task from turn N', 2),
      makeLlmHistoryItem('Working on it', 3),
      makeLlmHistoryItem('Done with turn N', 4),
      makeUserHistoryItem('Next question', 5),
    ] as HistoryItem[];

    expect(getStickyTodos(history, [])).toBeNull();
  });

  it('hides sticky todos when a local slash command starts after the snapshot', () => {
    // Local slash commands (/stats, /about, /exit) are handled without entering
    // API history and carry sentToModel: false, yet they are still a new user
    // interaction that must hide stale todos. Guarding hasUserMessageAfter on
    // sentToModel !== false would silently regress this case (#7061).
    // ローカルのスラッシュコマンド（/stats, /about, /exit）は API 履歴に入らずに処理され、
    // sentToModel: false を持つ。それでも新しいユーザー操作なので古い TODO は隠さなければならない。
    // hasUserMessageAfter に sentToModel !== false の条件を付けると、このケースが気付かれずに退行する（#7061）。
    const history = [
      makeUserHistoryItem('Do the tasks', 1),
      makeTodoToolGroup('task from turn N', 2),
      makeLlmHistoryItem('Working on it', 3),
      makeLlmHistoryItem('Done with turn N', 4),
      makeUserHistoryItem('/stats', 5, false),
    ] as HistoryItem[];

    expect(getStickyTodos(history, [])).toBeNull();
  });

  it('shows sticky todos when no new user message follows the snapshot', () => {
    // Normal case: todo snapshot is from the current turn.
    // 通常のケース: TODO スナップショットが現在のターンのもの。
    const history = [
      makeUserHistoryItem('Do the tasks', 1),
      makeTodoToolGroup('current task', 2),
      makeLlmHistoryItem('Working on it', 3),
      makeLlmHistoryItem('Still working', 4),
    ] as HistoryItem[];

    expect(getStickyTodos(history, [])).toEqual([
      {
        id: 'todo-current task',
        content: 'current task',
        status: 'pending',
      },
    ]);
  });

  // 【補足】保留中のスナップショットが全完了でも、pending に TODO がある以上 sticky は非表示のまま。
  it('keeps sticky todos hidden for a completed pending snapshot', () => {
    const history = [
      makeTodoToolGroup('older history task', 1),
    ] as HistoryItem[];
    const pendingHistoryItems = [
      makeCustomTodoToolGroup([
        {
          id: 'todo-1',
          content: 'Run tests',
          status: 'completed',
        },
        {
          id: 'todo-2',
          content: 'Summarize results',
          status: 'completed',
        },
      ]),
    ] as HistoryItemWithoutId[];

    expect(getStickyTodos(history, pendingHistoryItems)).toBeNull();
  });
});

// 【補足】sticky TODO のレイアウト関連ヘルパーのテスト。
// - getStickyTodosLayoutKey: 高さが変わり得る入力（幅・表示件数・表示中の未完了 TODO・隠れた件数の有無）から作るキー。
//   キーが変わったときだけ再レイアウト（高さ再計測）すればよいので、無駄な再計算を避けられる。
// - getStickyTodoMaxVisibleItems(ForMode): 端末の高さから同時に表示する TODO 件数の上限を決める。
describe('sticky todo layout helpers', () => {
  // 【補足】状態（pending → in_progress 等）だけが変わっても表示が変わるのでキーも変わる。
  it('changes the layout key for status-only updates', () => {
    const pendingTodos = [
      {
        id: 'todo-1',
        content: 'Run focused tests',
        status: 'pending' as const,
      },
    ];
    const inProgressTodos = [
      {
        id: 'todo-1',
        content: 'Run focused tests',
        status: 'in_progress' as const,
      },
    ];

    expect(getStickyTodosLayoutKey(pendingTodos, 64, 5)).not.toBe(
      getStickyTodosLayoutKey(inProgressTodos, 64, 5),
    );
    expect(getStickyTodosRenderKey(pendingTodos)).not.toBe(
      getStickyTodosRenderKey(inProgressTodos),
    );
  });

  // 【補足】キーには完了済みを除いた、実際に描画される未完了の TODO だけを使う。
  it('uses the rendered open todos for the layout key', () => {
    const todos = [
      {
        id: 'todo-1',
        content: 'Finished task',
        status: 'completed' as const,
      },
      {
        id: 'todo-2',
        content: 'Active task',
        status: 'in_progress' as const,
      },
      {
        id: 'todo-3',
        content: 'Pending task',
        status: 'pending' as const,
      },
    ];

    expect(getStickyTodosLayoutKey(todos, 64, 5)).toBe(
      getStickyTodosLayoutKey(todos.slice(1), 64, 5),
    );
    expect(getStickyTodosLayoutKey(todos, 64, 1)).not.toBe(
      getStickyTodosLayoutKey(todos, 64, 2),
    );
  });

  // 【補足】幅や表示件数など折り返し（行数）に影響する入力が変わればキーも変わる。
  it('changes the layout key when wrapping-sensitive inputs change', () => {
    const todos = [
      {
        id: 'todo-1',
        content: 'Run focused tests',
        status: 'pending' as const,
      },
    ];

    expect(getStickyTodosLayoutKey(todos, 64, 5)).not.toBe(
      getStickyTodosLayoutKey(todos, 40, 5),
    );
    expect(getStickyTodosLayoutKey(todos, 64, 5)).not.toBe(
      getStickyTodosLayoutKey(
        [{ ...todos[0], content: 'Run focused tests and build' }],
        64,
        5,
      ),
    );
    expect(getStickyTodosLayoutKey(todos, 64, 5)).not.toBe(
      getStickyTodosLayoutKey(todos, 64, 2),
    );
  });

  // 【補足】表示件数を超えて隠れている TODO が変わっただけならキーは変わらない（再レイアウト不要）。
  it('keeps the layout key stable when only hidden todos change', () => {
    const todos = Array.from({ length: 6 }, (_, index) => ({
      id: `todo-${index + 1}`,
      content: `Task ${index + 1}`,
      status: 'pending' as const,
    }));
    const changedHiddenTodo = todos.map((todo, index) =>
      index === 5 ? { ...todo, content: 'Changed hidden task' } : todo,
    );

    expect(getStickyTodosLayoutKey(todos, 64, 5)).toBe(
      getStickyTodosLayoutKey(changedHiddenTodo, 64, 5),
    );
    expect(getStickyTodosLayoutKey(todos, 64, 5)).toBe(
      getStickyTodosLayoutKey(
        [
          ...todos,
          {
            id: 'todo-7',
            content: 'Additional hidden task',
            status: 'pending' as const,
          },
        ],
        64,
        5,
      ),
    );
  });

  // 【補足】隠れた項目が初めて生じ「+N 件」の要約行が出るときは高さが変わるのでキーも変わる。
  it('changes the layout key when the hidden item summary first appears', () => {
    const visibleTodos = Array.from({ length: 5 }, (_, index) => ({
      id: `todo-${index + 1}`,
      content: `Task ${index + 1}`,
      status: 'pending' as const,
    }));

    expect(getStickyTodosLayoutKey(visibleTodos, 64, 5)).not.toBe(
      getStickyTodosLayoutKey(
        [
          ...visibleTodos,
          {
            id: 'todo-6',
            content: 'First hidden task',
            status: 'pending' as const,
          },
        ],
        64,
        5,
      ),
    );
  });

  // 【補足】端末の高さ ÷ 5 行（切り捨て）を 1〜5 件に収めた値が表示件数の上限になる。
  it('derives a bounded sticky todo item count from terminal height', () => {
    expect(getStickyTodoMaxVisibleItems(8)).toBe(1);
    expect(getStickyTodoMaxVisibleItems(15)).toBe(3);
    expect(getStickyTodoMaxVisibleItems(80)).toBe(5);
  });

  // 【補足】NaN・負数・0 など不正な高さでは既定の最大件数（5）にフォールバックする。
  it('falls back to the maximum sticky todo item count for invalid terminal heights', () => {
    expect(getStickyTodoMaxVisibleItems(Number.NaN)).toBe(
      STICKY_TODO_MAX_VISIBLE_ITEMS,
    );
    expect(getStickyTodoMaxVisibleItems(-1)).toBe(
      STICKY_TODO_MAX_VISIBLE_ITEMS,
    );
    expect(getStickyTodoMaxVisibleItems(0)).toBe(STICKY_TODO_MAX_VISIBLE_ITEMS);
  });

  // 【補足】VP（仮想ビューポート）モードでは画面を占有しすぎないよう、高さ 12 行ごとに 1 件・2〜4 件の範囲という
  // 追加の上限（vpCap）を設け、通常の上限（base）との小さい方を使う。
  describe('getStickyTodoMaxVisibleItemsForMode', () => {
    it('uses a height-aware VP cap that grows with terminal height', () => {
      // VP cap = clamp(floor(h/12), 2, 4), then min(vpCap, base).
      // h=80: vpCap=4, base=5 → 4
      // VP 上限 = floor(高さ / 12) を 2〜4 に収めた値。その後 min(VP 上限, 通常上限) を取る。
      // 高さ 80: VP 上限 4、通常 5 → 4
      expect(getStickyTodoMaxVisibleItemsForMode(80, true)).toBe(4);
      // h=40: vpCap=3, base=5 → 3
      // 高さ 40: VP 上限 3、通常 5 → 3
      expect(getStickyTodoMaxVisibleItemsForMode(40, true)).toBe(3);
      // h=24: vpCap=2, base=4 → 2
      // 高さ 24: VP 上限 2、通常 4 → 2
      expect(getStickyTodoMaxVisibleItemsForMode(24, true)).toBe(2);
    });

    it('floors the VP cap at 2 on short terminals', () => {
      // h=15: vpCap=clamp(1,2,4)=2, base=3 → min(2,3)=2
      // 高さ 15: VP 上限は 1 を 2〜4 に収めて 2、通常 3 → 小さい方の 2
      expect(getStickyTodoMaxVisibleItemsForMode(15, true)).toBe(2);
    });

    // 【補足】VP でなければ追加の上限は無く、通常の計算結果と同じ。
    it('uses height-derived count in non-VP mode', () => {
      expect(getStickyTodoMaxVisibleItemsForMode(80, false)).toBe(
        getStickyTodoMaxVisibleItems(80),
      );
    });

    it('respects height-derived floor when VP cap exceeds it', () => {
      // Very short terminal: base is 1, vpCap is 2, so min(2,1)=1.
      // とても低い端末: 通常上限が 1、VP 上限が 2 なので min(2,1) = 1。
      expect(getStickyTodoMaxVisibleItemsForMode(8, true)).toBe(1);
    });
  });

  // 【補足】「変更なし（unchanged: true）」のスナップショットの扱いを、resultDisplay がオブジェクトの場合と
  // JSON 文字列の場合（MCP ツール等）の両方で検証する。encodeDisplay は json が true のとき文字列化する。
  // <T>(display: T) はジェネリック関数（Java の <T> T method(T x) に相当）。
  describe.each([false, true])('unchanged guard (JSON: %s)', (json) => {
    const encodeDisplay = <T>(display: T): T | string =>
      json ? JSON.stringify(display) : display;

    it('falls back to previous snapshot when the latest committed snapshot is unchanged', () => {
      const history = [
        makeCustomTodoToolGroup(
          [{ id: '1', content: 'Old Task', status: 'in_progress' }],
          1,
        ),
        makeLlmHistoryItem('Response', 2),
        makeLlmHistoryItem('Response 2', 3),
        {
          type: 'tool_group' as const,
          tools: [
            {
              callId: 'todo-unchanged',
              name: 'TodoWrite',
              description: 'Update todos',
              resultDisplay: encodeDisplay({
                type: 'todo_list' as const,
                todos: [
                  { id: '1', content: 'Old Task', status: 'in_progress' },
                ],
                unchanged: true,
              }),
              status: ToolCallStatus.Success,
              confirmationDetails: undefined,
            },
          ],
          id: 4,
        },
      ] as HistoryItem[];

      // It should skip the unchanged snapshot and return the previous valid one
      // 変更なしのスナップショットは飛ばし、その前の有効なものを返すべき。
      expect(getStickyTodos(history, [])).toEqual([
        { id: '1', content: 'Old Task', status: 'in_progress' },
      ]);
    });

    // 【補足】保留中のスナップショットが「変更なし」なら無視され、履歴のスナップショットで sticky 表示を続ける。
    it('allows history snapshot to be used when pending snapshot is unchanged', () => {
      const history = [
        makeCustomTodoToolGroup(
          [{ id: '1', content: 'History Task', status: 'pending' }],
          1,
        ),
        makeLlmHistoryItem('Response', 2),
        makeLlmHistoryItem('Response 2', 3),
      ] as HistoryItem[];

      const pendingHistoryItems = [
        {
          type: 'tool_group' as const,
          tools: [
            {
              callId: 'todo-pending-unchanged',
              name: 'TodoWrite',
              description: 'Update todos',
              resultDisplay: encodeDisplay({
                type: 'todo_list' as const,
                todos: [
                  { id: '1', content: 'History Task', status: 'pending' },
                ],
                unchanged: true,
              }),
              status: ToolCallStatus.Success,
              confirmationDetails: undefined,
            },
          ],
        },
      ] as HistoryItemWithoutId[];

      expect(getStickyTodos(history, pendingHistoryItems)).toEqual([
        { id: '1', content: 'History Task', status: 'pending' },
      ]);
    });

    // 【補足】新しいユーザー発話の後の「変更なし」結果で、前ターンの古いリストを復活させない。
    it('does not revive an unchanged task list after a later user turn', () => {
      const todos = [
        { id: '1', content: 'Old task', status: 'pending' as const },
      ];
      const history: HistoryItem[] = [
        makeCustomTodoToolGroup(todos, 1) as HistoryItem,
        makeUserHistoryItem('A new task', 2),
        {
          type: 'tool_group',
          id: 3,
          tools: [
            {
              callId: 'unchanged',
              name: 'TodoWrite',
              description: 'Update todos',
              resultDisplay: encodeDisplay({
                type: 'todo_list' as const,
                todos,
                unchanged: true,
              }),
              status: ToolCallStatus.Success,
              confirmationDetails: undefined,
            },
          ],
        },
        makeLlmHistoryItem('Response', 4),
        makeLlmHistoryItem('More output', 5),
      ];

      expect(getStickyTodos(history, [])).toBeNull();
    });
  });
});
