/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sticky-todo snapshot extraction for the OpenTUI backend — the live-items
 * counterpart of ink `getStickyTodos` (utils/todoSnapshot.ts). The ink
 * version searches two arrays (committed history + pending items); the
 * OpenTUI backend folds both into one live array, so the pending-snapshot
 * suppression is covered by the same recency rule: a snapshot with fewer
 * than two items after it is treated as still visible inline.
 *
 * 日本語
 * OpenTUI バックエンド用の「固定表示（sticky）TODO」スナップショット抽出。ink の `getStickyTodos`
 * （utils/todoSnapshot.ts）のライブ項目版にあたる。ink 版は 2 つの配列（確定済み履歴 + 保留中項目）を
 * 検索するが、OpenTUI バックエンドは両者を 1 つのライブ配列にまとめているため、保留中スナップショットの
 * 抑止も同じ「新しさ」のルールで扱える。つまり、後ろに続く項目が 2 個未満のスナップショットは
 * まだ履歴内にインライン表示されているとみなす。
 */

// 【補足】このファイルの役割: 履歴の中から最新の TODO リスト（todo_write ツールの結果）を探し、
// 画面下部に固定表示すべきかどうかを判定する。スクロールで TODO が画面外に流れた後も、
// 未完了の TODO を見えるようにするための仕組み。
// 現時点で本番コードからの import は無く、sticky-todos.test.ts からのみ参照されている
// （【推測】OpenTUI 画面への組み込みは今後の予定）。
import type { LiveHistoryItem } from './live-session-model.js';
import type { TodoItem } from '../components/TodoDisplay.js';

/** ink MIN_HISTORY_ITEMS_AFTER_TODO_BEFORE_STICKY (todoSnapshot.ts). （ink 側 todoSnapshot.ts の同名定数と同じ値。TODO の後に何項目続いたら固定表示するか） */
const MIN_HISTORY_ITEMS_AFTER_TODO_BEFORE_STICKY = 2;

// 【補足】見つかった TODO スナップショット。itemIndex は履歴配列内の位置、
// todos は空リストのとき null（「TODO が空になった」という状態を表す）。
interface TodoSnapshot {
  itemIndex: number;
  todos: TodoItem[] | null;
}

function findLatestTodoSnapshot(
  items: readonly LiveHistoryItem[],
): TodoSnapshot | undefined {
  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
    const item = items[itemIndex];
    if (item.kind === 'tool' && item.todos) {
      // An empty list is still a snapshot (ink returns null todos and stops
      // searching) — it must not resurface an earlier snapshot.
      // 空リストも 1 つのスナップショットである（ink は todos=null を返して検索を止める）。
      // それより前の古いスナップショットを再表示してはならない。
      return {
        itemIndex,
        todos: item.todos.length > 0 ? item.todos : null,
      };
    }
  }
  return undefined;
}

/** New user turn after the snapshot → stale todos, do not resurface. （スナップショットの後に新しいユーザーターンがあれば TODO は古いので再表示しない） */
function hasUserMessageAfter(
  items: readonly LiveHistoryItem[],
  afterIndex: number,
): boolean {
  for (let i = afterIndex + 1; i < items.length; i++) {
    if (items[i].kind === 'user') {
      return true;
    }
  }
  return false;
}

// 【補足】固定表示すべき TODO を返す（不要なら null）。判定条件（すべて満たすときだけ表示）:
//   1. 最新の TODO スナップショットが存在し、空ではない
//   2. スナップショットの後に 2 項目以上続いている（まだインライン表示が見えている間は出さない）
//   3. その後に新しいユーザー発言がない（新しいターンでは古い TODO を出さない）
//   4. すべて completed ではない（全部終わった TODO は出さない）
// `readonly LiveHistoryItem[]` は読み取り専用配列型で、関数内で配列を変更しないことを型で保証する。
export function getStickyTodosFromLiveItems(
  items: readonly LiveHistoryItem[],
): TodoItem[] | null {
  const snapshot = findLatestTodoSnapshot(items);
  if (snapshot === undefined || snapshot.todos === null) {
    return null;
  }

  const itemsAfterSnapshot = items.length - snapshot.itemIndex - 1;
  if (itemsAfterSnapshot < MIN_HISTORY_ITEMS_AFTER_TODO_BEFORE_STICKY) {
    return null;
  }

  if (hasUserMessageAfter(items, snapshot.itemIndex)) {
    return null;
  }

  if (snapshot.todos.every((todo) => todo.status === 'completed')) {
    return null;
  }

  return snapshot.todos;
}
