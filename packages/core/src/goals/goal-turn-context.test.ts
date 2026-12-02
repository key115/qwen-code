/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { goalTurnContext } from './goal-turn-context.js';
import type { GoalTurnPermit } from './goal-protocol.js';

// 【補足】このファイルの役割: packages/core/src/goals/goal-turn-context.ts の goalTurnContext の単体テスト。
// goalTurnContext は Node.js の AsyncLocalStorage（非同期処理の連鎖をまたいで値を引き継ぐ仕組み。Java の
// ThreadLocal に近いが、スレッドではなく async/await の呼び出し連鎖に紐づく）で、現在のゴールターンの許可証を保持する。
// packages/cli/src/acp-integration/session/Session.ts がゴールターンの実行を run(permit, ...) で包み、
// ツール実行などの奥深い処理から getStore() で「どのゴールターンの中か」を取り出す。

// 【補足】run() のコールバック内では await を挟んだ後（＝別のマイクロタスク）でも同じ許可証が取れ、
// run() の外では undefined に戻ること（値がコールバックの非同期スコープの外へ漏れない）を確認する。
it('keeps the exact Goal permit across asynchronous continuations', async () => {
  const permit: GoalTurnPermit = {
    goalId: 'goal-1',
    revision: 2,
    turnId: 'turn-3',
  };

  const observed = await goalTurnContext.run(permit, async () => {
    await Promise.resolve();
    return goalTurnContext.getStore();
  });

  expect(observed).toEqual(permit);
  expect(goalTurnContext.getStore()).toBeUndefined();
});
