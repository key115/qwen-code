/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TODO リスト表示コンポーネント（TodoDisplay.tsx）のテスト。
// AI エージェントが TodoWrite ツールで作成・更新したタスク一覧を、状態アイコン付きで描画する部品。
// TodoItem 型（id / content / status）もこのファイルが export しており、StickyTodoList.tsx など他の表示部品でも使われる。
import { render } from 'ink-testing-library';
import { describe, it, expect } from 'vitest';
import type { TodoItem } from './TodoDisplay.js';
import { TodoDisplay } from './TodoDisplay.js';

describe('TodoDisplay', () => {
  // 【補足】完了・実行中・未着手を 1 件ずつ含むテスト用 TODO。
  const mockTodos: TodoItem[] = [
    {
      id: '1',
      content: 'Complete feature implementation',
      status: 'completed',
    },
    {
      id: '2',
      content: 'Write unit tests',
      status: 'in_progress',
    },
    {
      id: '3',
      content: 'Update documentation',
      status: 'pending',
    },
  ];

  // 【補足】全タスクの内容が表示されることを確認。
  it('should render todo list', () => {
    const { lastFrame } = render(<TodoDisplay todos={mockTodos} />);

    const output = lastFrame();

    // Check all todo items are displayed
    // 訳: すべての TODO 項目が表示されていることを確認する。
    expect(output).toContain('Complete feature implementation');
    expect(output).toContain('Write unit tests');
    expect(output).toContain('Update documentation');
  });

  // 【補足】状態ごとのアイコン（● 完了 / ◐ 実行中 / ○ 未着手）が表示されることを確認。
  it('should display correct status icons', () => {
    const { lastFrame } = render(<TodoDisplay todos={mockTodos} />);

    const output = lastFrame();

    // Check status icons are present
    // 訳: 状態アイコンが表示されていることを確認する。
    expect(output).toContain('●'); // completed （完了を表す）
    expect(output).toContain('◐'); // in_progress （実行中を表す）
    expect(output).toContain('○'); // pending （未着手を表す）
  });

  // 【補足】空配列なら何も描画しない（空文字列）ことを確認。
  it('should handle empty todo list', () => {
    const { lastFrame } = render(<TodoDisplay todos={[]} />);

    const output = lastFrame();

    // Should render nothing for empty todos
    // 訳: TODO が空なら何も描画しないこと。
    expect(output).toBe('');
  });

  // 【補足】todos が undefined でも例外を投げず何も描画しないことを確認（型を偽って undefined を渡し、防御的処理を検証）。
  it('should handle undefined todos', () => {
    const { lastFrame } = render(
      <TodoDisplay todos={undefined as unknown as TodoItem[]} />,
    );

    const output = lastFrame();

    // Should render nothing for undefined todos
    // 訳: TODO が undefined でも何も描画しないこと。
    expect(output).toBe('');
  });

  // 【補足】すべて完了済みのリストでも各タスクが表示されることを確認（StickyTodoList と違い、TodoDisplay は完了タスクも隠さない）。
  it('should render tasks with different statuses', () => {
    const allCompleted: TodoItem[] = [
      { id: '1', content: 'Task 1', status: 'completed' },
      { id: '2', content: 'Task 2', status: 'completed' },
    ];

    const { lastFrame } = render(<TodoDisplay todos={allCompleted} />);

    const output = lastFrame();
    expect(output).toContain('Task 1');
    expect(output).toContain('Task 2');
  });

  // 【補足】未着手と実行中が混在するリストを表示できることを確認。
  it('should render tasks with mixed statuses', () => {
    const mixedTodos: TodoItem[] = [
      { id: '1', content: 'Task 1', status: 'pending' },
      { id: '2', content: 'Task 2', status: 'in_progress' },
    ];

    const { lastFrame } = render(<TodoDisplay todos={mixedTodos} />);

    const output = lastFrame();
    expect(output).toContain('Task 1');
    expect(output).toContain('Task 2');
  });
});
