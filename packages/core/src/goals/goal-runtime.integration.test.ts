/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  GoalStateRecordPayloadV2,
  GoalTurnPermit,
  TranscriptCursor,
} from './goal-protocol.js';
import {
  createGoalRuntime,
  type GoalJournal,
  type GoalTurnHost,
} from './goal-runtime.js';

// 【補足】このファイルの役割: packages/core/src/goals/goal-runtime.ts の createGoalRuntime() を、ホスト（実際に
// ターンを実行する側。本番では packages/cli/src/acp-integration/session/Session.ts など）と結合して動かす統合テスト。
// ゴールランタイムは「ゴールが active な間、ターンが終わるたびに次の自動継続ターンを開始させる」状態機械で、
// ホストには startGoalTurn（ターン開始の依頼）と preemptGoalTurn（実行中ターンの打ち切り依頼）を提供してもらう。
// 各ターンは許可証（GoalTurnPermit: goalId・revision・turnId）で識別され、finishTurn(permit) でターン終了を伝える。

// 【補足】以前存在した「自動継続ターン数の固定上限」の値。現在はこの上限が無いことを確認するために使う。
const FORMER_GOAL_CONTINUATION_LIMIT = 50;

// 【補足】ゴール状態の記録先（GoalJournal）の最小限の偽実装。記録を保存せず、最後に記録したレコード UUID を
// トランスクリプトのカーソル（現在位置）として返すだけ。永続化を伴わずにランタイムの状態遷移だけを検証できる。
function journal(): GoalJournal {
  let cursor: TranscriptCursor = { recordId: null };
  return {
    getTranscriptCursor: () => ({ ...cursor }),
    async recordGoalState(
      recordUuid: string,
      _payload: GoalStateRecordPayloadV2,
    ): Promise<void> {
      cursor = { recordId: recordUuid };
    },
  };
}

describe('Goal runtime host integration', () => {
  // 【補足】旧上限（50）を超える 75 ターンを順に終了させても、毎回新しい自動継続ターンが（一意な turnId で）開始され、
  // ゴールは active・実行中（running）のまま turnCount が積み上がること。最初の create で 1 ターン開始されるので、
  // 開始されたターンは turns + 1 件になる。structuredClone で permit を複製し、後から書き換わっても影響を受けないようにしている。
  it('keeps sequential automatic admissions independent beyond the former fixed limit', async () => {
    const turns = FORMER_GOAL_CONTINUATION_LIMIT + 25;
    const started: GoalTurnPermit[] = [];
    const host: GoalTurnHost = {
      startGoalTurn: vi.fn(async ({ permit }) => {
        started.push(structuredClone(permit));
      }),
      preemptGoalTurn: vi.fn(),
    };
    const runtime = createGoalRuntime({ journal: journal() });
    runtime.bindHost(host);
    await runtime.dispatch({ action: 'create', objective: 'ship' });

    for (let turn = 0; turn < turns; turn += 1) {
      const permit = started[turn];
      expect(permit).toBeDefined();
      await runtime.finishTurn(permit!);
    }

    expect(started).toHaveLength(turns + 1);
    expect(new Set(started.map(({ turnId }) => turnId)).size).toBe(turns + 1);
    expect(runtime.getSnapshot()).toMatchObject({
      activity: 'running',
      goal: { status: 'active', turnCount: turns },
    });
  });

  // 【補足】自動ターン実行中にユーザー入力が来た場合の優先順位を検証する。
  //   1. 自動ターン実行中の beginTurn('real-user-key') は許可証を返さない（undefined）が、予約として覚えておく。
  //   2. 自動ターンが終わると、次の自動継続ターンを開始せず（started は 1 件のまま）、予約されたユーザーターンに許可証を出す。
  //   3. ユーザーターンが終わったら、自動継続ターンが再開される（started が 2 件になる）。
  it('gives queued user input priority over automatic continuation', async () => {
    const started: GoalTurnPermit[] = [];
    const runtime = createGoalRuntime({ journal: journal() });
    runtime.bindHost({
      async startGoalTurn({ permit }) {
        started.push(structuredClone(permit));
      },
      preemptGoalTurn: vi.fn(),
    });
    await runtime.dispatch({ action: 'create', objective: 'ship' });
    const automaticPermit = started[0]!;

    expect(runtime.beginTurn('real-user-key')).toBeUndefined();
    await runtime.finishTurn(automaticPermit);

    const userPermit = runtime.permitForTurn('real-user-key');
    expect(userPermit).toBeDefined();
    expect(started).toHaveLength(1);
    await runtime.finishTurn(userPermit!);
    expect(started).toHaveLength(2);
  });
});
