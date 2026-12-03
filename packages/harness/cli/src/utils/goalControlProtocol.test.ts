/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  coreEvents,
  GoalStatus,
  type Config,
  type Goal,
} from '@qwen-code/core';
import { installGoalEventBridge } from './goalControlProtocol.js';

// 【補足】このファイルの役割: goalControlProtocol.ts の installGoalEventBridge() のテスト。
// このブリッジは core 側のイベントバス（coreEvents）が発行する「ゴール（目標）更新/解除」イベントを
// 購読し、SDK の stream-json セッション向けに NDJSON（1 行 1 JSON）のシステムメッセージとして書き出す。
// ここでは「どの Config からセッション ID とゴールのスナップショットを読むか」を検証している。

// 【補足】テスト用に最小限のアクティブなゴールを作るヘルパー。

function makeGoal(id: string): Goal {
  return {
    id,
    objective: id,
    status: GoalStatus.Active,
    turnsUsed: 0,
    timeUsedSeconds: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('Goal event bridge Config ownership', () => {
  it('reads snapshots and session ids from the supplied Config, including after a session switch', () => {
    // 【補足】検証の流れ:
    //   1. session-a / goal-a の状態で更新イベントを発行 → session-a, goal-a が書き出される
    //   2. Config が返すセッション ID とゴールを session-c / goal-c に切り替える（セッション切替を模擬）
    //      → 次の更新では新しい値が書き出される（インストール時の値を保持していないこと）
    //   3. 解除イベント → goal_cleared が session-c で書き出される
    //   4. dispose()（購読解除）後はイベントを発行しても書き出されない（呼び出し回数が 3 のまま）
    // sessionId / goal を let にしてクロージャ（getSessionId 等のアロー関数）から参照しているので、
    // 変数を書き換えるだけで Config の戻り値が変わる。
    // finally で再度 dispose() するのは、途中で expect が失敗しても購読を残さないため
    // （coreEvents はプロセス全体で共有されるので、残ると他のテストに影響する）。
    let sessionId = 'session-a';
    let goal = makeGoal('goal-a');
    const config = {
      getSessionId: () => sessionId,
      getGoalManager: () => ({ getGoal: () => goal }),
    } as unknown as Config;
    const writeNdjson = vi.fn();
    const dispose = installGoalEventBridge({ config, writeNdjson });
    try {
      coreEvents.emitGoalUpdated({ sessionId, goal });
      expect(writeNdjson).toHaveBeenLastCalledWith(
        expect.objectContaining({
          subtype: 'goal_updated',
          session_id: 'session-a',
          goal: expect.objectContaining({ id: 'goal-a' }),
        }),
      );
      sessionId = 'session-c';
      goal = makeGoal('goal-c');
      coreEvents.emitGoalUpdated({ sessionId, goal });
      expect(writeNdjson).toHaveBeenLastCalledWith(
        expect.objectContaining({
          subtype: 'goal_updated',
          session_id: 'session-c',
          goal: expect.objectContaining({ id: 'goal-c' }),
        }),
      );
      coreEvents.emitGoalCleared({
        sessionId,
        goalId: goal.id,
        timestamp: 1,
        reason: 'user',
      });
      expect(writeNdjson).toHaveBeenLastCalledWith(
        expect.objectContaining({
          subtype: 'goal_cleared',
          session_id: 'session-c',
          goal_id: 'goal-c',
        }),
      );
      dispose();
      coreEvents.emitGoalUpdated({ sessionId, goal });
      expect(writeNdjson).toHaveBeenCalledTimes(3);
    } finally {
      dispose();
    }
  });
});
