/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Todo reminder attachment generator.
 *
 * Periodically injects a `todo_reminder` attachment to remind the LLM of the
 * current todo list when `write_todos` has not been called for a while.
 *
 * Throttle rules:
 *   TURNS_SINCE_WRITE       = 10  assistant turns without a write_todos call
 *   TURNS_BETWEEN_REMINDERS = 10  assistant turns between consecutive reminders
 *
 * State is derived entirely from the message history on each call, so it is
 * automatically correct after session resume — no persistent counters needed.
 *
 * Guards (skip generation entirely if any is true):
 *   1. write_todos is not in the active tool list
 *
 * Current todo list is extracted by scanning messages backwards for the most
 * recent write_todos tool_use block.
 *
 * 日本語
 * ToDo リマインダーの添付ジェネレーター。
 *
 * `write_todos` がしばらく呼ばれていないとき、現在の ToDo リストを LLM に思い出させるために
 * `todo_reminder` 添付を定期的に注入する。
 *
 * 間引きの規則:
 *   TURNS_SINCE_WRITE       = 10  write_todos を呼ばずに経過したアシスタントターン数
 *   TURNS_BETWEEN_REMINDERS = 10  連続するリマインダー同士の間のアシスタントターン数
 *
 * 状態は呼び出しのたびにメッセージ履歴だけから導出するので、セッション再開後も自動的に
 * 正しくなる — 永続的なカウンターは不要。
 *
 * ガード（いずれかが真なら生成自体をスキップする）:
 *   1. write_todos が有効なツール一覧に含まれていない
 *
 * 現在の ToDo リストは、メッセージを逆順に走査して最新の write_todos の tool_use ブロックから取り出す。
 */

// 【補足】このファイルの役割:
// - 呼び出し元は attachments/get-attachments.ts の getAttachments()（Layer 2。人間のターンとツール後の
//   継続の両方）。fallbackTodos には ctx.lastKnownTodos（圧縮前に保存した ToDo）が渡される。
// - extractTodosFromHistory() は圧縮処理（compression-v2/post-compact-finalize.ts の
//   finalizePostCompact()）から呼ばれ、履歴が捨てられる前に ToDo を保存するのに使われる。
// - isThinkingOnlyMessage() は task-generators.ts でも共用されている。

import type { Todo } from '../../tools/tools.js';
import { WRITE_TODOS_TOOL_NAME } from '../../tools/tool-names.js';
import { TodoReminderAttachment } from '../types.js';
import type { Message } from '../../protocol/transcript/message.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';

// ── Constants ─────────────────────────────────────────────────────────────────
// ── 定数の定義 ──

export const TODO_REMINDER_CONFIG = {
  /** Minimum assistant turns since last write_todos before injecting reminder. （リマインダーを注入する前に、最後の write_todos から経過している必要があるアシスタントターン数の最小値） */
  TURNS_SINCE_WRITE: 10,
  /** Minimum assistant turns between consecutive todo_reminder injections. （連続する todo_reminder 注入の間に必要なアシスタントターン数の最小値） */
  TURNS_BETWEEN_REMINDERS: 10,
} as const;

// 【補足】終了状態（完了・取り消し）の ToDo。リマインダーには含めない。
// `Todo['status']` はインデックスアクセス型で、Todo 型の status プロパティの型（ユニオン型）を取り出す。
const TERMINAL_TODO_STATUSES = new Set<Todo['status']>([
  'completed',
  'cancelled',
]);

// ── Public API ────────────────────────────────────────────────────────────────
// ── 公開 API（外部から呼ばれる関数） ──

/**
 * Generate a `todo_reminder` attachment if the throttle conditions are met.
 *
 * 日本語
 * 間引きの条件を満たしていれば `todo_reminder` 添付を生成する。
 *
 * @param messages          Current conversation history (read-only). （現在の会話履歴。読み取り専用）
 * @param isTodoToolEnabled Whether the write_todos tool is in the active tool list. （write_todos ツールが有効なツール一覧にあるか）
 * @param fallbackTodos     Last known todos from ctx, used when the message scan
 *                          finds no write_todos (e.g. after context compression).
 *                          （ctx に保存された最後の既知の ToDo。メッセージの走査で write_todos が
 *                          見つからないとき（コンテキスト圧縮後など）に使う）
 * @returns Zero or one TodoReminderAttachment. （0 件または 1 件の TodoReminderAttachment）
 */
export function getTodoReminderAttachments(
  messages: readonly Message[] | undefined,
  isTodoToolEnabled: boolean,
  fallbackTodos?: Todo[],
): TodoReminderAttachment[] {
  if (!isTodoToolEnabled) return [];

  let { turnsSinceLastWrite, turnsSinceLastReminder, currentTodos } =
    deriveTodoCounts(messages ?? []);

  // When fallbackTodos is set, compaction has occurred and the pre-compaction
  // history is gone. The short post-compaction history may not yet have enough
  // assistant turns to meet the TURNS_SINCE_WRITE threshold, which would
  // suppress the reminder even though write_todos was used long ago.
  // Override: treat the write as "infinitely long ago" so the reminder fires.
  // fallbackTodos が設定されているのは圧縮が起きた場合で、圧縮前の履歴は失われている。
  // 圧縮後の短い履歴ではまだ TURNS_SINCE_WRITE の閾値に足りるだけのアシスタントターンが無く、
  // write_todos はずっと前に使われたのにリマインダーが抑止されてしまうことがある。
  // 上書き: 書き込みを「無限に昔」とみなし、リマインダーが出るようにする。
  // 【補足】deriveTodoCounts() も write_todos が見つからなければ MAX_SAFE_INTEGER を返すので、
  // この上書きは主に「圧縮後の履歴にある write_todos が終了済みの項目しか持たない」場合に効く【推測】。
  if (fallbackTodos !== undefined && currentTodos.length === 0) {
    turnsSinceLastWrite = Number.MAX_SAFE_INTEGER;
  }

  if (
    turnsSinceLastWrite < TODO_REMINDER_CONFIG.TURNS_SINCE_WRITE ||
    turnsSinceLastReminder < TODO_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS
  ) {
    return [];
  }

  const todos = currentTodos.length > 0 ? currentTodos : (fallbackTodos ?? []);

  if (todos.length === 0) return [];

  return [
    new TodoReminderAttachment({
      type: 'todo_reminder',
      content: todos,
      itemCount: todos.length,
    }),
  ];
}

// ── Helpers ───────────────────────────────────────────────────────────────────
// ── ヘルパー ──

interface TodoCounts {
  turnsSinceLastWrite: number;
  turnsSinceLastReminder: number;
  currentTodos: Todo[];
}

/**
 * Extract the most recent todo list from a message history by scanning for the
 * last write_todos tool_use block.  Returns an empty array when none is found.
 *
 * Exported for use by finalizePostCompact() to preserve todo state before the
 * pre-compression history is discarded.
 *
 * 日本語
 * 最後の write_todos の tool_use ブロックを探して、メッセージ履歴から最新の ToDo リストを
 * 取り出す。見つからなければ空配列を返す。
 *
 * 圧縮前の履歴が捨てられる前に ToDo の状態を保存するため、finalizePostCompact() から
 * 使えるよう export している。
 */
export function extractTodosFromHistory(messages: readonly Message[]): Todo[] {
  return findLastWriteTodosInput(messages) ?? [];
}

/**
 * Scan messages backwards to derive throttle counts and the current todo list.
 *
 * Counting unit: non-thinking assistant turns (extended thinking artefacts
 * carry no action signal and are excluded).
 *
 * 日本語
 * メッセージを逆順に走査し、間引き用のカウントと現在の ToDo リストを導出する。
 *
 * 数える単位: 思考（thinking）以外のアシスタントターン（拡張思考の産物は行動の兆候を
 * 持たないので除外する）。
 */
function deriveTodoCounts(messages: readonly Message[]): TodoCounts {
  let turnsSinceLastWrite = 0;
  let turnsSinceLastReminder = 0;
  let lastWriteIndex = -1;
  let lastReminderIndex = -1;
  let currentTodos: Todo[] = [];

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];

    if (msg.type === 'assistant') {
      if (isThinkingOnlyMessage(msg.message.content)) continue;

      if (lastWriteIndex === -1) {
        const block = msg.message.content.find(
          (b): b is ModelToolUseBlock =>
            b.type === 'tool_use' && b.name === WRITE_TODOS_TOOL_NAME,
        );
        if (block) {
          lastWriteIndex = i;
          const input = block.input as { todos?: Todo[] };
          currentTodos = normalizeTodoWriteInput(input.todos);
        } else {
          turnsSinceLastWrite++;
        }
      }

      if (lastReminderIndex === -1) {
        turnsSinceLastReminder++;
      }
    } else if (msg.type === 'attachment') {
      if (lastReminderIndex === -1 && msg.attachment.type === 'todo_reminder') {
        lastReminderIndex = i;
      }
    }

    if (lastWriteIndex !== -1 && lastReminderIndex !== -1) break;
  }

  // If write_todos was never found in the current history (e.g. after /compact
  // wipes the assistant turns), treat it as "infinitely long ago" rather than
  // "just now".  The counter only increments for assistant turns *without*
  // write_todos, so an empty history yields 0 — which falsely passes the
  // "recently used" guard.
  // 現在の履歴に write_todos が一度も見つからない場合（/compact がアシスタントターンを
  // 消した後など）は、「ついさっき」ではなく「無限に昔」とみなす。カウンターは write_todos を
  // 含まないアシスタントターンでしか増えないので、空の履歴だと 0 になり、「最近使われた」
  // というガードを誤って通過してしまう。
  if (lastWriteIndex === -1) {
    turnsSinceLastWrite = Number.MAX_SAFE_INTEGER;
  }

  // Same logic for the reminder cooldown: no reminder found → show one now.
  // リマインダーの待ち時間も同じ考え方: リマインダーが見つからない → 今すぐ出す。
  if (lastReminderIndex === -1) {
    turnsSinceLastReminder = Number.MAX_SAFE_INTEGER;
  }

  return { turnsSinceLastWrite, turnsSinceLastReminder, currentTodos };
}

/**
 * Find the write_todos input from the last assistant turn in the given slice.
 * Returns the todos array when found, null when no write_todos is present.
 *
 * 日本語
 * 与えられた範囲の中で、最後のアシスタントターンにある write_todos の入力を探す。
 * 見つかれば todos 配列を、write_todos が無ければ null を返す。
 */
function findLastWriteTodosInput(messages: readonly Message[]): Todo[] | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type !== 'assistant') continue;
    if (isThinkingOnlyMessage(msg.message.content)) continue;
    const block = msg.message.content.find(
      (b): b is ModelToolUseBlock =>
        b.type === 'tool_use' && b.name === WRITE_TODOS_TOOL_NAME,
    );
    if (block) {
      const input = block.input as { todos?: Todo[] };
      return normalizeTodoWriteInput(input.todos);
    }
  }
  return null;
}

/**
 * Reminder generation only needs actionable todos. Terminal items should not be
 * resurrected from transcript history or injected back into context.
 *
 * 日本語
 * リマインダーの生成に必要なのは、まだ対応すべき ToDo だけである。終了済みの項目を
 * トランスクリプト履歴から復活させたり、コンテキストに注入し直したりしてはならない。
 * 【補足】tool_use の入力はモデルが生成した未検証の値（unknown）なので、配列かどうかを確認してから使う。
 */
function normalizeTodoWriteInput(todos: unknown): Todo[] {
  if (!Array.isArray(todos)) return [];
  return (todos as Todo[]).filter(
    (todo) => !TERMINAL_TODO_STATUSES.has(todo.status),
  );
}

/** Returns true when all content blocks are thinking/redacted_thinking. （すべてのコンテンツブロックが thinking／redacted_thinking なら true を返す。空配列なら false） */
export function isThinkingOnlyMessage(
  content: ReadonlyArray<{ type: string }>,
): boolean {
  if (content.length === 0) return false;
  return content.every(
    (block) => block.type === 'thinking' || block.type === 'redacted_thinking',
  );
}
