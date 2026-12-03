/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { todosToPlanEntries } from './planProjection.js';

// 【補足】このファイルの役割: planProjection.ts の todosToPlanEntries() のユニットテスト。
// エージェントの TODO 管理ツール（todo_write）の引数を、ACP の plan 通知用 PlanEntry 配列へ変換する関数で、
// acpSessionHost.ts から呼ばれ、IDE 側でチェックリスト（計画）として表示される。
describe('todosToPlanEntries', () => {
  // 【補足】description → content、status はそのまま、priority は元データに無いので常に 'medium' になること。
  it('maps todo state to ACP plan entries', () => {
    expect(
      todosToPlanEntries({
        todos: [
          { description: 'Design', status: 'completed' },
          { description: 'Build', status: 'in_progress' },
          { description: 'Verify', status: 'pending' },
        ],
      }),
    ).toEqual([
      { content: 'Design', priority: 'medium', status: 'completed' },
      { content: 'Build', priority: 'medium', status: 'in_progress' },
      { content: 'Verify', priority: 'medium', status: 'pending' },
    ]);
  });

  // 【補足】入力は LLM が生成したツール引数で形が保証されないため、todos が無い・配列でない場合は
  // 例外ではなく null（＝計画として扱わない）を返すこと。
  it('returns null for non-todo inputs', () => {
    expect(todosToPlanEntries({})).toBeNull();
    expect(todosToPlanEntries({ todos: 'nope' })).toBeNull();
  });
});
