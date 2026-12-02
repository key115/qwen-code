/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as acp from '@agentclientprotocol/sdk';

// 【補足】このファイルの役割: エージェントの TODO 管理ツール（todo_write）の入力を、ACP の「計画（plan）」表示用の
// PlanEntry 配列に変換する。acpSessionHost.ts のツール呼び出し処理（todosToPlanEntries(input)）から呼ばれ、
// 結果は session/update の plan 通知としてクライアント（IDE）に送られ、IDE 側でチェックリストとして表示される。
// `import type * as acp` は型のみの名前空間 import（実行時には SDK を読み込まない）。

// 【補足】input は LLM が生成したツール引数なので型を信用できず、`unknown` として受け取り実行時に検証する。
// 戻り値: todos 配列が無い/配列でない場合は null（＝計画ではない）、それ以外は PlanEntry[]。
// filter のコールバック `(todo): todo is {...} =>` は型ガード（type predicate）で、
// true を返した要素の型を以降の map で `{ description: string; status?: string }` に絞り込む（Java には無い仕組み）。
// status は 'completed' / 'in_progress' 以外（未指定・不明値を含む）をすべて 'pending' に正規化する。
// priority は元データに無いため常に 'medium' 固定。
export function todosToPlanEntries(input: unknown): acp.PlanEntry[] | null {
  if (!input || typeof input !== 'object' || !('todos' in input)) {
    return null;
  }

  const todos = (input as { todos?: unknown }).todos;
  if (!Array.isArray(todos)) {
    return null;
  }

  return todos
    .filter(
      (todo): todo is { description: string; status?: string } =>
        todo !== null &&
        typeof todo === 'object' &&
        'description' in todo &&
        typeof todo.description === 'string',
    )
    .map((todo) => ({
      content: todo.description,
      priority: 'medium',
      status:
        todo.status === 'completed'
          ? 'completed'
          : todo.status === 'in_progress'
            ? 'in_progress'
            : 'pending',
    }));
}
