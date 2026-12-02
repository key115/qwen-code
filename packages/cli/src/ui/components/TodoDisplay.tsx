/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { Colors } from '../colors.js';
import { ICON } from '../constants.js';

// 【補足】このファイルの役割: TodoWrite ツール（エージェントが作業計画をタスク一覧として管理するツール）の
// 結果を、会話履歴の中にインラインでチェックリスト表示する。
// - 呼び出し元: packages/cli/src/ui/components/messages/ToolMessage.tsx（Todo 表示型のツール結果）。
// - TodoItem 型は StickyTodoList.tsx（入力欄上の固定表示）や ui/utils/todoSnapshot.ts、
//   ui/opentui/ 配下（OpenTUI 版 UI）からも参照される共有の型定義。

// 【補足】1 件のタスク。status は文字列リテラルのユニオン型で、3 つの値以外は型エラーになる
// （Java の enum に相当する使い方）。
export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

interface TodoDisplayProps {
  todos: TodoItem[];
}

// 【補足】状態 → アイコン（○ 未着手 / ◐ 進行中 / ● 完了）。
const STATUS_ICONS = {
  pending: ICON.CIRCLE_EMPTY,
  in_progress: ICON.CIRCLE_LEFT_HALF,
  completed: ICON.CIRCLE_FILLED,
} as const;

// 【補足】全タスクを元の順序のまま 1 行ずつ表示する（StickyTodoList と違い並べ替え・完了済みの除外はしない）。
// todos が空または未定義なら何も描画しない。
export const TodoDisplay: React.FC<TodoDisplayProps> = ({ todos }) => {
  if (!todos || todos.length === 0) {
    return null;
  }

  return (
    <Box flexDirection="column">
      {todos.map((todo) => (
        <TodoItemRow key={todo.id} todo={todo} />
      ))}
    </Box>
  );
};

interface TodoItemRowProps {
  todo: TodoItem;
}

const TodoItemRow: React.FC<TodoItemRowProps> = ({ todo }) => {
  const statusIcon = STATUS_ICONS[todo.status];
  const isCompleted = todo.status === 'completed';
  const isInProgress = todo.status === 'in_progress';

  // Use the same color for both status icon and text, like RadioButtonSelect
  // RadioButtonSelect と同様に、状態アイコンとテキストに同じ色を使う。
  // 【補足】進行中だけ緑（AccentGreen）、それ以外は通常の前景色。完了済みは取り消し線で区別する。
  const itemColor = isCompleted
    ? Colors.Foreground
    : isInProgress
      ? Colors.AccentGreen
      : Colors.Foreground;

  // 【補足】JSX 内の既存コメントの訳: Status Icon = 状態アイコン、Content = タスクの内容。
  return (
    <Box flexDirection="row" minHeight={1}>
      {/* Status Icon */}
      <Box width={3}>
        <Text color={itemColor}>{statusIcon}</Text>
      </Box>

      {/* Content */}
      <Box flexGrow={1}>
        <Text color={itemColor} strikethrough={isCompleted} wrap="wrap">
          {todo.content}
        </Text>
      </Box>
    </Box>
  );
};
