/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TodoItem } from '../components/TodoDisplay.js';
import type {
  HistoryItem,
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../types.js';

// 【補足】このファイルの役割: 会話履歴の中から、TodoWrite ツール（モデルが作業の TODO リストを更新するツール）の
// 最新の結果を探し、入力欄の下に固定表示する「sticky TODO パネル」に出すべき TODO 一覧と表示件数を決める。
// 呼び出し元: ui/AppContainer.tsx（getStickyTodos / getStickyTodosLayoutKey / getStickyTodoMaxVisibleItemsForMode）、
// ui/layouts/DefaultAppLayout.tsx・ScreenReaderAppLayout.tsx（表示件数）、ui/components/StickyTodoList.tsx（並び順・再描画キー）。
// OpenTUI 版の対応実装は ui/opentui/sticky-todos.ts。

// 【補足】確定済み履歴（id あり）と確定前の保留中アイテム（id なし）のどちらも扱えるようにするユニオン型。
type HistoryLikeItem = HistoryItem | HistoryItemWithoutId;
interface TodoSnapshotSearchResult {
  itemIndex: number;
  todos: TodoItem[] | null;
}

type SnapshotSearchResult = TodoSnapshotSearchResult | undefined;

// This threshold is item-count based, not line-count based. A single long
// response can fill the viewport while still counting as one item, so the
// sticky panel may stay hidden longer than strictly necessary. That is
// preferable to duplicating a recently committed inline TodoWrite result.
// On tall terminals, TodoWrite -> short text -> small tool call can still
// leave the inline result visible when the sticky panel appears.
//
// 日本語
// この閾値は行数ではなく履歴アイテムの件数で数える。1 つの長い応答は画面を埋めても 1 件としか数えないので、
// sticky パネルが本来より長く非表示のままになることがある。それでも、直前に確定したインラインの TodoWrite 結果と
// 二重に表示するよりはましである。背の高いターミナルでは、TodoWrite → 短いテキスト → 小さなツール呼び出し、
// という流れだと sticky パネルが現れた時点でまだインライン結果が見えていることもある。
//
// 【補足】各定数: STICKY_TODO_MAX_VISIBLE_ITEMS = パネルに出す最大件数、ROWS_PER_VISIBLE_ITEM = 端末の高さ何行ごとに
// 1 件表示するか、VP_* = 仮想ビューポート（VP）モード用のより厳しい配分と下限・上限。
const MIN_HISTORY_ITEMS_AFTER_TODO_BEFORE_STICKY = 2;
export const STICKY_TODO_MAX_VISIBLE_ITEMS = 5;
const STICKY_TODO_ROWS_PER_VISIBLE_ITEM = 5;
const STICKY_TODO_VP_ROWS_PER_VISIBLE_ITEM = 12;
const STICKY_TODO_VP_MIN_VISIBLE_ITEMS = 2;
const STICKY_TODO_VP_MAX_VISIBLE_ITEMS = 4;

// 【補足】表示の優先度（小さいほど上）: 進行中 → 未着手 → 完了。`TodoItem['status']` はインデックスアクセス型で、
// TodoItem の status プロパティの型（'in_progress' | 'pending' | 'completed'）を取り出す。
const STICKY_TODO_STATUS_PRIORITY: Record<TodoItem['status'], number> = {
  in_progress: 0,
  pending: 1,
  completed: 2,
};

// 【補足】表示件数を 1〜最大件数の整数に丸める。NaN や Infinity なら最大件数とする。
function clampStickyTodoVisibleItems(value: number): number {
  if (!Number.isFinite(value)) {
    return STICKY_TODO_MAX_VISIBLE_ITEMS;
  }

  return Math.max(
    1,
    Math.min(STICKY_TODO_MAX_VISIBLE_ITEMS, Math.floor(value)),
  );
}

// 【補足】ツール結果の表示データ（resultDisplay、文字列 JSON の場合もある）が TODO リスト
// （type: 'todo_list'）なら todos 配列を返す。「変更なし（unchanged）」の結果や他のツールの結果は null。
function extractTodosFromResultDisplay(
  resultDisplay: unknown,
): TodoItem[] | null {
  if (!resultDisplay) return null;

  let candidate: unknown = resultDisplay;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }

  if (typeof candidate !== 'object' || candidate === null) return null;

  const record = candidate as Record<string, unknown>;
  if (record['type'] !== 'todo_list' || !Array.isArray(record['todos'])) {
    return null;
  }
  if (record['unchanged'] === true) return null;
  return record['todos'] as TodoItem[];
}

// 【補足】履歴を末尾から逆順に走査し、tool_group 内のツールも後ろから見て、最初に見つかった TODO リスト
// （＝最新のスナップショット）とその履歴インデックスを返す。空リストは todos: null（パネル非表示）として返す。
function findLatestTodoSnapshot(
  items: readonly HistoryLikeItem[],
): SnapshotSearchResult {
  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
    const item = items[itemIndex];
    if (item.type !== 'tool_group') {
      continue;
    }

    for (
      let toolIndex = item.tools.length - 1;
      toolIndex >= 0;
      toolIndex -= 1
    ) {
      const tool = item.tools[toolIndex] as IndividualToolCallDisplay;
      const todos = extractTodosFromResultDisplay(tool.resultDisplay);
      if (todos) {
        return {
          itemIndex,
          todos: todos.length > 0 ? todos : null,
        };
      }
    }
  }

  return undefined;
}

function areAllTodosCompleted(todos: readonly TodoItem[]): boolean {
  return todos.length > 0 && todos.every((todo) => todo.status === 'completed');
}

// 【補足】スナップショットの後ろに続く履歴が閾値（2 件）未満なら「まだ画面上に見えている」とみなす。
function isRecentHistoryTodoSnapshot(
  snapshotItemIndex: number,
  historyLength: number,
): boolean {
  const historyItemsAfterSnapshot = historyLength - snapshotItemIndex - 1;
  return historyItemsAfterSnapshot < MIN_HISTORY_ITEMS_AFTER_TODO_BEFORE_STICKY;
}

/**
 * Returns true when a user message exists after the given index, meaning the
 * todo snapshot belongs to a previous turn.  The sticky panel should not
 * resurface stale todos from an earlier turn when the user starts a new one.
 *
 * 日本語
 * 指定インデックスより後にユーザーメッセージがあれば true を返す。つまり、その TODO スナップショットは前のターンのもの。
 * ユーザーが新しいターンを始めたときに、以前のターンの古い TODO を sticky パネルに再表示すべきではない。
 */
function hasUserMessageAfter(
  items: readonly HistoryLikeItem[],
  afterIndex: number,
): boolean {
  for (let i = afterIndex + 1; i < items.length; i++) {
    if (items[i].type === 'user') {
      return true;
    }
  }
  return false;
}

// 【補足】sticky パネルに出す TODO を決める。表示しない条件（どれか 1 つで null）:
//   1. 保留中（ストリーミング中で未確定）のアイテムに TODO 結果がある → まだインライン表示中なので待つ
//   2. 確定済み履歴に TODO 結果が無い、または空リスト
//   3. スナップショットが直近すぎて、インライン結果がまだ見えているはず
//   4. スナップショットより後にユーザーの新しい発言がある（前のターンの TODO）
//   5. すべて完了済み
export function getStickyTodos(
  history: readonly HistoryItem[],
  pendingHistoryItems: readonly HistoryItemWithoutId[],
): TodoItem[] | null {
  const pendingSnapshot = findLatestTodoSnapshot(pendingHistoryItems);
  if (pendingSnapshot !== undefined) {
    // The pending TodoWrite result is already rendered inline above the
    // composer, so defer the sticky panel until the turn commits to history.
    //
    // 日本語
    // 保留中の TodoWrite 結果は入力欄（composer）の上に既にインライン表示されているので、
    // そのターンが履歴に確定するまで sticky パネルの表示を見送る。
    return null;
  }

  const historySnapshot = findLatestTodoSnapshot(history);
  if (historySnapshot === undefined || historySnapshot.todos === null) {
    return null;
  }

  // Ink Static writes committed history to scrollback, and does not expose a
  // reliable per-item viewport API. Treat very recent TodoWrite snapshots as
  // still visible so the footer does not duplicate the inline result.
  //
  // 日本語
  // Ink の Static は確定済み履歴をスクロールバック（端末の過去出力領域）に書き出すだけで、アイテムごとに
  // 画面内に見えているかを知る信頼できる API が無い。そのため、ごく最近の TodoWrite スナップショットは
  // まだ見えているものとして扱い、フッターがインライン結果と重複しないようにする。
  if (isRecentHistoryTodoSnapshot(historySnapshot.itemIndex, history.length)) {
    return null;
  }

  // If a new user message appeared after the todo snapshot, the snapshot
  // belongs to a previous turn.  Do not resurface stale todos.
  //
  // 日本語
  // TODO スナップショットの後に新しいユーザーメッセージが現れたなら、それは前のターンのもの。古い TODO は再表示しない。
  if (hasUserMessageAfter(history, historySnapshot.itemIndex)) {
    return null;
  }

  if (areAllTodosCompleted(historySnapshot.todos)) {
    return null;
  }

  return historySnapshot.todos;
}

// 【補足】状態の優先度順に並べ替える。同じ優先度なら元の順序を保つ（元のインデックスを第 2 キーにした安定ソート）。
// `a || b` は、a（優先度差）が 0（falsy）のときだけ b（インデックス差）を使うという比較の連結。
export function getOrderedStickyTodos(todos: readonly TodoItem[]): TodoItem[] {
  return todos
    .map((todo, index) => ({ todo, index }))
    .sort(
      (left, right) =>
        STICKY_TODO_STATUS_PRIORITY[left.todo.status] -
          STICKY_TODO_STATUS_PRIORITY[right.todo.status] ||
        left.index - right.index,
    )
    .map(({ todo }) => todo);
}

// 【補足】TODO 内容（id・本文・状態）が変わったときだけ変化する文字列キー。React の再描画判定（メモ化）に使う。
export function getStickyTodosRenderKey(
  todos: readonly TodoItem[] | null,
): string {
  if (!todos) {
    return 'null';
  }

  return JSON.stringify(
    todos.map((todo) => [todo.id, todo.content, todo.status]),
  );
}

// 【補足】パネルの高さ（レイアウト）に影響する要素だけで作るキー: 幅・表示件数・隠れた項目の有無・
// 実際に表示される未完了 TODO。これが変わったときにレイアウトの再計算が必要になる。
export function getStickyTodosLayoutKey(
  todos: readonly TodoItem[] | null,
  width: number,
  maxVisibleItems: number,
): string {
  if (!todos) {
    return 'null';
  }

  const visibleTodoCount = clampStickyTodoVisibleItems(maxVisibleItems);
  const orderedOpenTodos = getOrderedStickyTodos(todos).filter(
    (todo) => todo.status !== 'completed',
  );
  const visibleTodos = orderedOpenTodos.slice(0, visibleTodoCount);
  const hasHiddenTodos = orderedOpenTodos.length > visibleTodos.length;

  return JSON.stringify({
    width,
    maxVisibleItems: visibleTodoCount,
    hasHiddenTodos,
    todos: visibleTodos.map((todo) => [todo.id, todo.content, todo.status]),
  });
}

// 【補足】通常モードの表示件数: 端末の高さ ÷ 5 を 1〜5 件に丸める（高さ不明なら最大 5 件）。
export function getStickyTodoMaxVisibleItems(terminalHeight: number): number {
  if (!Number.isFinite(terminalHeight) || terminalHeight <= 0) {
    return STICKY_TODO_MAX_VISIBLE_ITEMS;
  }

  return clampStickyTodoVisibleItems(
    terminalHeight / STICKY_TODO_ROWS_PER_VISIBLE_ITEM,
  );
}

// VP mode uses a tighter per-item row budget (12 rows/item vs 5) so the
// panel leaves more room for the conversation. Clamped to [2, 4] so very
// short terminals still show a useful panel and very tall ones don't
// over-allocate.
//
// 日本語
// VP モード（仮想ビューポート、代替画面で UI 自身がスクロールを管理するモード）では、1 件あたりの行数の割り当てを
// より厳しく（5 行ではなく 12 行ごとに 1 件）して、会話表示により多くの領域を残す。[2, 4] の範囲に丸めるので、
// 非常に低い端末でも役に立つパネルを表示でき、非常に高い端末でも割り当てすぎない。
function getStickyTodoVpCap(terminalHeight: number): number {
  if (!Number.isFinite(terminalHeight) || terminalHeight <= 0) {
    return STICKY_TODO_VP_MIN_VISIBLE_ITEMS;
  }
  return Math.max(
    STICKY_TODO_VP_MIN_VISIBLE_ITEMS,
    Math.min(
      STICKY_TODO_VP_MAX_VISIBLE_ITEMS,
      Math.floor(terminalHeight / STICKY_TODO_VP_ROWS_PER_VISIBLE_ITEM),
    ),
  );
}

// Single source of truth for the sticky-todo cap across render + layout-key
// sites. VP mode uses a height-aware tighter cap; other modes use the
// height-derived default.
//
// 日本語
// 描画箇所とレイアウトキー計算箇所の両方で使う、sticky TODO の表示上限の唯一の決定元（single source of truth）。
// VP モードでは高さに応じたより厳しい上限を使い、それ以外のモードでは高さから求めた既定値を使う。
// 【補足】useTerminalBuffer が true のとき VP モード。VP 用の上限と通常の上限の小さい方を採用する。
export function getStickyTodoMaxVisibleItemsForMode(
  terminalHeight: number,
  useTerminalBuffer: boolean,
): number {
  const base = getStickyTodoMaxVisibleItems(terminalHeight);
  return useTerminalBuffer
    ? Math.min(getStickyTodoVpCap(terminalHeight), base)
    : base;
}
