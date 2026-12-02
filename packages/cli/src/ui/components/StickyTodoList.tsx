/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { memo, useMemo } from 'react';
import { Box, Text } from 'ink';
import { t } from '../../i18n/index.js';
import { Colors } from '../colors.js';
import { ICON } from '../constants.js';
import { theme } from '../semantic-colors.js';
import {
  getOrderedStickyTodos,
  getStickyTodosRenderKey,
  STICKY_TODO_MAX_VISIBLE_ITEMS,
} from '../utils/todoSnapshot.js';
import type { TodoItem } from './TodoDisplay.js';

// 【補足】このファイルの役割: エージェントが TodoWrite ツールで作成したタスク一覧のうち、未完了のものを
// 入力欄の上に「固定（sticky）表示」する小さなパネル（Current tasks）。
// 会話がスクロールして TodoWrite のインライン結果（TodoDisplay.tsx）が見えなくなっても、
// 進行中・未着手のタスクを常に確認できるようにするためのもの。
// - 呼び出し元: packages/cli/src/ui/layouts/DefaultAppLayout.tsx、ScreenReaderAppLayout.tsx
//   （uiState.stickyTodos がある場合）。
// - 並び順・表示件数上限・再描画判定キーは ui/utils/todoSnapshot.ts のヘルパーに依存する。

// 【補足】props: todos = 全 Todo（完了済み含む）、width = パネル幅、maxVisibleItems = 表示する最大件数。
interface StickyTodoListProps {
  todos: TodoItem[];
  width: number;
  maxVisibleItems?: number;
}

// 【補足】Todo の状態 → アイコン（○ 未着手 / ◐ 進行中 / ● 完了）。
// `as const` を付けると値がリテラル型の読み取り専用オブジェクトになり、todo.status をキーに安全に引ける。
const STATUS_ICONS = {
  pending: ICON.CIRCLE_EMPTY,
  in_progress: ICON.CIRCLE_LEFT_HALF,
  completed: ICON.CIRCLE_FILLED,
} as const;

// 【補足】表示件数を 1〜STICKY_TODO_MAX_VISIBLE_ITEMS（5）の整数に丸める。
// NaN や Infinity が渡された場合は上限値を使う（呼び出し側の高さ計算の異常値に対する防御）。
function clampVisibleTodoCount(value: number): number {
  if (!Number.isFinite(value)) {
    return STICKY_TODO_MAX_VISIBLE_ITEMS;
  }

  return Math.max(
    1,
    Math.min(STICKY_TODO_MAX_VISIBLE_ITEMS, Math.floor(value)),
  );
}

const StickyTodoListComponent: React.FC<StickyTodoListProps> = ({
  todos,
  width,
  maxVisibleItems = STICKY_TODO_MAX_VISIBLE_ITEMS,
}) => {
  // 【補足】getOrderedStickyTodos() は「進行中 → 未着手 → 完了」の優先度順、同順位は元の順序で並べる
  // （安定ソート）。そこから完了済みを除外して、未完了タスクだけを表示対象にする。
  const orderedOpenTodos = useMemo(
    () =>
      getOrderedStickyTodos(todos).filter(
        (todo) => todo.status !== 'completed',
      ),
    [todos],
  );
  // 【補足】並べ替え後も元の Todo リストでの番号（"1." など）を表示するため、id → 番号のマップを作る。
  // `[a, b] as const` でタプル型にし、Map コンストラクタに [キー, 値] の組として渡している。
  const todoNumberById = useMemo(
    () =>
      new Map(todos.map((todo, index) => [todo.id, `${index + 1}.`] as const)),
    [todos],
  );

  // 【補足】未完了タスクが無ければパネル自体を表示しない（null を返すと何も描画されない）。
  if (orderedOpenTodos.length === 0) {
    return null;
  }

  const visibleTodoCount = clampVisibleTodoCount(maxVisibleItems);
  const visibleTodos = orderedOpenTodos.slice(0, visibleTodoCount);
  const hiddenTodoCount = orderedOpenTodos.length - visibleTodos.length;
  const numberColumnWidth =
    Math.max(
      ...visibleTodos.map(
        (todo, index) =>
          (todoNumberById.get(todo.id) ?? `${index + 1}.`).length,
      ),
    ) + 1;
  // 6 = 2 (status icon column) + 2 (border columns) + 2 (paddingX columns).
  // 6 = 2（状態アイコン列）+ 2（左右の枠線）+ 2（左右の paddingX）。
  // 【補足】番号列の幅は表示中の番号の最大文字数 + 1。残りを本文列に割り当て、長い本文は末尾を省略する。
  const contentColumnWidth = Math.max(1, width - numberColumnWidth - 6);

  return (
    <Box
      marginX={2}
      width={width}
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.border.default}
      paddingX={1}
    >
      <Text color={theme.text.secondary} bold>
        {t('Current tasks')}
      </Text>
      {visibleTodos.map((todo, index) => {
        const todoNumber = todoNumberById.get(todo.id) ?? `${index + 1}.`;
        const itemColor =
          todo.status === 'in_progress'
            ? Colors.AccentGreen
            : Colors.Foreground;

        return (
          <Box key={todo.id} flexDirection="row" height={1}>
            <Box width={numberColumnWidth}>
              <Text color={theme.text.secondary}>{todoNumber}</Text>
            </Box>
            <Box width={2}>
              <Text color={itemColor}>{STATUS_ICONS[todo.status]}</Text>
            </Box>
            <Box width={contentColumnWidth}>
              <Text
                color={itemColor}
                strikethrough={todo.status === 'completed'}
                wrap="truncate-end"
              >
                {todo.content}
              </Text>
            </Box>
          </Box>
        );
      })}
      {hiddenTodoCount > 0 && (
        <Box flexDirection="row" height={1}>
          <Box width={numberColumnWidth} />
          <Box width={2} />
          <Box width={contentColumnWidth}>
            <Text color={theme.text.secondary} wrap="truncate-end">
              {t('... and {{count}} more', {
                count: String(hiddenTodoCount),
              })}
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  );
};

// 【補足】React.memo の第 2 引数は「props が等しいとみなすか」を返す比較関数（true なら再描画しない）。
// todos 配列は更新のたびに新しい参照になりがちなので、参照比較ではなく getStickyTodosRenderKey()
// （id・内容・状態を JSON 文字列化したキー）で中身を比較し、無駄な再描画（ちらつき）を防ぐ。
export const StickyTodoList = memo(
  StickyTodoListComponent,
  (previousProps, nextProps) =>
    previousProps.width === nextProps.width &&
    previousProps.maxVisibleItems === nextProps.maxVisibleItems &&
    getStickyTodosRenderKey(previousProps.todos) ===
      getStickyTodosRenderKey(nextProps.todos),
);
