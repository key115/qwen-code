/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄の上に固定表示される「現在のタスク」パネル（StickyTodoList.tsx）のテスト。
// AI エージェントが TodoWrite ツールで作った TODO リストを、未完了タスク中心にコンパクトに表示する部品。
// 検証観点: (1) 並べ替え後も元の番号が保たれる、(2) 表示件数の上限と「... and N more」要約、
// (3) 全完了時は非表示、(4) 端末の高さから表示件数を決める getStickyTodoMaxVisibleItems()（../utils/todoSnapshot.ts）。
import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import {
  getStickyTodoMaxVisibleItems,
  STICKY_TODO_MAX_VISIBLE_ITEMS,
} from '../utils/todoSnapshot.js';
import { StickyTodoList } from './StickyTodoList.js';
import type { TodoItem } from './TodoDisplay.js';

// 【補足】status がすべて pending のダミー TODO を count 件作るヘルパー。`as const` は 'pending' を
// string ではなくリテラル型として扱わせ、TodoItem の status ユニオン型に代入できるようにするため。
function makeTodos(count: number): TodoItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `todo-${index + 1}`,
    content: `Task ${index + 1}`,
    status: 'pending' as const,
  }));
}

describe('StickyTodoList', () => {
  // 【補足】表示は「実行中 → 未着手」の順に並べ替えられ、完了タスクは隠れる。それでも各行の番号は
  // 元のリスト上の番号（Run core tests は 3.、Run cli tests は 2.）のままであることを確認。
  // 番号が並べ替え後の位置に変わると、ユーザーやモデルが「タスク 2」と言ったときに食い違うため。
  it('keeps each visible task number attached to the original task after sorting', () => {
    const todos: TodoItem[] = [
      {
        id: 'done',
        content: 'Summarize results',
        status: 'completed',
      },
      {
        id: 'pending',
        content: 'Run cli tests',
        status: 'pending',
      },
      {
        id: 'active',
        content: 'Run core tests',
        status: 'in_progress',
      },
    ];

    const { lastFrame } = render(<StickyTodoList todos={todos} width={60} />);
    const output = lastFrame() ?? '';
    const lines = output
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    expect(output).toContain('Current tasks');
    expect(output).toContain('╭');
    expect(
      lines.find((line) => line.includes('Run core tests')) ?? '',
    ).toContain('3.');
    expect(
      lines.find((line) => line.includes('Run cli tests')) ?? '',
    ).toContain('2.');
    expect(output).not.toContain('Summarize results');
    expect(output.indexOf('Run core tests')).toBeLessThan(
      output.indexOf('Run cli tests'),
    );
  });

  // 【補足】maxVisibleItems=2 のとき、長い説明文は折り返さず 1 行に切り詰め、表示しきれない未完了タスクは
  // 「... and 1 more」でまとめることを確認（完了タスクは数に含めない）。行数 6 は枠線 + 見出し + 項目 + 要約の合計。
  it('keeps long todo lists compact with a hidden item summary', () => {
    const todos: TodoItem[] = [
      {
        id: 'active',
        content:
          'This active task has a very long description that should not wrap across multiple rows in the sticky panel',
        status: 'in_progress',
      },
      {
        id: 'pending-1',
        content: 'Run cli tests',
        status: 'pending',
      },
      {
        id: 'pending-2',
        content: 'Run core tests',
        status: 'pending',
      },
      {
        id: 'done',
        content: 'Summarize results',
        status: 'completed',
      },
    ];

    const { lastFrame } = render(
      <StickyTodoList todos={todos} width={42} maxVisibleItems={2} />,
    );
    const output = lastFrame() ?? '';
    const lines = output.split('\n').filter(Boolean);

    expect(output).toContain('Current tasks');
    expect(output).toContain('This active task has a very long');
    expect(output).not.toContain('multiple rows in the sticky panel');
    expect(output).toContain('Run cli tests');
    expect(output).not.toContain('Run core tests');
    expect(output).not.toContain('Summarize results');
    expect(output).toContain('... and 1 more');
    expect(lines).toHaveLength(6);
  });

  // 【補足】10 番目のタスクだけが実行中の場合、表示は 1 件でも番号列は 2 桁（"10."）分の幅を確保することを確認。
  // ︎ はテキスト表示用の異体字セレクタ（絵文字として描画させないための文字）。
  it('sizes the number column for original todo numbers after sorting', () => {
    const todos = makeTodos(10).map((todo, index) => ({
      ...todo,
      status: index === 9 ? ('in_progress' as const) : ('completed' as const),
    }));

    const { lastFrame } = render(
      <StickyTodoList todos={todos} width={24} maxVisibleItems={1} />,
    );
    const output = lastFrame() ?? '';

    expect(output).toContain('10. ◐\uFE0E Task 10');
    expect(output).not.toContain('... and 9 more');
  });

  // 【補足】全タスクが完了したらパネル自体を表示しない（空文字列）ことを確認。
  it('hides the sticky panel when every task is completed', () => {
    const todos: TodoItem[] = [
      {
        id: 'done-1',
        content: 'Run tests',
        status: 'completed',
      },
      {
        id: 'done-2',
        content: 'Summarize results',
        status: 'completed',
      },
    ];

    const { lastFrame } = render(<StickyTodoList todos={todos} width={60} />);

    expect(lastFrame()).toBe('');
  });

  // 【補足】端末の高さ（行数）に応じた表示件数: 小さい端末では 1 件、中くらいで 3 件、大きくても上限 5 件。
  it('derives a viewport-aware visible item count', () => {
    expect(getStickyTodoMaxVisibleItems(8)).toBe(1);
    expect(getStickyTodoMaxVisibleItems(15)).toBe(3);
    expect(getStickyTodoMaxVisibleItems(80)).toBe(5);
  });

  // 【補足】maxVisibleItems に NaN や Infinity のような有限でない値が渡されても、既定の上限
  // （STICKY_TODO_MAX_VISIBLE_ITEMS）にフォールバックして表示が壊れないことを確認。
  it('falls back to the maximum visible item count for non-finite maxVisibleItems', () => {
    const todos = makeTodos(STICKY_TODO_MAX_VISIBLE_ITEMS + 1);

    for (const maxVisibleItems of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const { lastFrame, unmount } = render(
        <StickyTodoList
          todos={todos}
          width={42}
          maxVisibleItems={maxVisibleItems}
        />,
      );
      const output = lastFrame() ?? '';

      expect(output).toContain(`Task ${STICKY_TODO_MAX_VISIBLE_ITEMS}`);
      expect(output).not.toContain(`Task ${STICKY_TODO_MAX_VISIBLE_ITEMS + 1}`);
      expect(output).toContain('... and 1 more');

      unmount();
    }
  });
});
