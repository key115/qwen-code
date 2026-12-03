/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  GoalRecord,
  GoalSnapshotV2,
  GoalStateCause,
} from '../goals/goal-protocol.js';
import {
  goalStateEventFromSnapshot,
  isGoalStateEventCause,
} from './goal-events.js';
import { GOAL_STATE_EVENT_CAUSES } from './types.js';

// 【補足】このファイルの役割: goal-events.ts の goalStateEventFromSnapshot() の単体テスト。
// Goal（ユーザーが設定する長期目標。エージェントが自律的に複数ターン作業し、トークン予算などの上限で停止する機能。
// 定義は packages/core/src/goals/goal-protocol.ts）の状態が変わったとき、テレメトリイベント 'goal_state' を作る。
// 呼び出し元は packages/core/src/config/config.ts（Goal 状態の変更通知を受けてイベントをログ出力する）。
// 検証の要点:
// 1. どの変更理由（cause）を報告し、どれを報告しないか（ターンごとの更新は量が多すぎるので除外）。
// 2. 数値情報（ターン数・トークン数・経過時間など）だけを載せ、目標文や停止理由の自由記述テキストは載せない（プライバシー）。
// 3. 値が無い項目は undefined ではなくキーごと省略し、0 は 0 として残す。

// 【補足】報告する cause と報告しない cause の一覧。`as const` で配列を読み取り専用のリテラル型タプルにし、
// 下のテストで (typeof X)[number]（＝要素の型のユニオン）として型レベルの比較に使う。
const NOW = 1_000_000;
const REPORTED_CAUSES = [
  'create',
  'replace',
  'edit',
  'pause',
  'resume',
  'complete',
  'blocked',
  'usage_limited',
  'verifier_reject',
] as const;
const UNREPORTED_CAUSES = [
  'turn_finished',
  'checkpoint',
  'migrated',
  'verifier_accept',
] as const;

// 【補足】テスト用の Goal レコードを作る。overrides で一部のフィールドだけ上書きできる（Partial は全プロパティ省略可にする型）。
function goal(overrides: Partial<GoalRecord> = {}): GoalRecord {
  return {
    goalId: 'g-1',
    revision: 3,
    objective: 'ship the release notes',
    status: 'paused',
    evidenceCursor: { recordId: 'r-1' },
    turnCount: 4,
    activeTimeMs: 12_000,
    tokensUsed: 81_234,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 5_000,
    ...overrides,
  };
}

// 【補足】Goal 状態のスナップショット（バージョン 2 形式）。goal が null なら Goal が無い（クリア済み）状態。
function snapshot(
  value: GoalRecord | null,
  extra: Partial<GoalSnapshotV2> = {},
): GoalSnapshotV2 {
  return { v: 2, activity: 'idle', goal: value, ...extra };
}

describe('goalStateEventFromSnapshot', () => {
  // 【補足】expectTypeOf はコンパイル時の型が等しいかを検査する（型チェック時に効く）。GoalStateCause に新しい cause が
  // 追加されたら、ここで「報告するか否か」の分類を必ず更新させるための仕組み。実行時には報告対象の定数一覧とも照合する。
  it('classifies every runtime cause and pins the reported set', () => {
    expectTypeOf<GoalStateCause>().toEqualTypeOf<
      | (typeof REPORTED_CAUSES)[number]
      | (typeof UNREPORTED_CAUSES)[number]
      | 'clear'
    >();
    expect([...GOAL_STATE_EVENT_CAUSES].sort()).toEqual(
      [...REPORTED_CAUSES, 'clear'].sort(),
    );
  });

  it.each(REPORTED_CAUSES)('reports %s', (cause) => {
    expect(
      goalStateEventFromSnapshot(snapshot(goal()), cause, NOW),
    ).toMatchObject({
      'event.name': 'goal_state',
      cause,
      goal_id: 'g-1',
      revision: 3,
    });
  });

  it.each([...UNREPORTED_CAUSES, undefined])('does not report %s', (cause) => {
    // Per-turn causes would multiply the volume; an accept is always followed
    // by the stop it accepted; a missing cause is an activity change.
    // ターンごとの cause を報告するとイベント量が何倍にも膨らむ。検証者の承認（accept）の後には、
    // それが承認した停止イベントが必ず続く。cause が無いのは活動状態（activity）の変化にすぎない。
    expect(isGoalStateEventCause(cause)).toBe(false);
    expect(
      goalStateEventFromSnapshot(snapshot(goal()), cause, NOW),
    ).toBeUndefined();
  });

  // 【補足】イベントの完全な形を固定する。数値と列挙値だけを含み、自由記述テキストが含まれないことを確認する。
  it('carries the figures and none of the free text', () => {
    const event = goalStateEventFromSnapshot(
      snapshot(
        goal({
          status: 'usage_limited',
          limitKind: 'token_budget',
          tokenBudget: 80_000,
          lastReason:
            'The Goal spent its autonomous token budget (80,000 tokens).',
        }),
      ),
      'usage_limited',
      NOW,
    );

    expect(event).toEqual({
      'event.name': 'goal_state',
      'event.timestamp': expect.any(String),
      cause: 'usage_limited',
      goal_id: 'g-1',
      revision: 3,
      status: 'usage_limited',
      limit_kind: 'token_budget',
      turn_count: 4,
      tokens_used: 81_234,
      token_budget: 80_000,
      active_time_ms: 12_000,
      objective_length: 22,
    });
    // The objective and the stop reason are text a user or a model wrote.
    // 目標文と停止理由は、ユーザーまたはモデルが書いたテキストである（なので送らない）。
    // 【補足】代わりに目標文の長さ（objective_length）だけを送る。
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('release notes');
    expect(serialized).not.toContain('autonomous token budget');
  });

  // 【補足】予算が設定されていない Goal では、予算関連のキーそのものを含めない。
  it('leaves figures the Goal does not have absent rather than undefined', () => {
    const event = goalStateEventFromSnapshot(snapshot(goal()), 'pause', NOW)!;

    for (const key of [
      'limit_kind',
      'token_budget',
      'turn_budget',
      'active_time_budget_ms',
    ]) {
      expect(Object.keys(event)).not.toContain(key);
    }
  });

  // 【補足】「進捗の無いターンが何回続いたか」はあれば生の数値として載せるだけで、イベント側で停止理由の分類は付け加えない。
  it('carries the raw no-progress streak without adding a stop classification', () => {
    expect(
      goalStateEventFromSnapshot(
        snapshot(goal({ noProgressTurns: 3 })),
        'pause',
        NOW,
      ),
    ).toMatchObject({ cause: 'pause', no_progress_turns: 3 });
    expect(
      goalStateEventFromSnapshot(snapshot(goal()), 'pause', NOW),
    ).not.toHaveProperty('no_progress_turns');
    expect(
      goalStateEventFromSnapshot(
        snapshot(
          goal({
            status: 'usage_limited',
            limitKind: 'token_budget',
            noProgressTurns: 3,
          }),
        ),
        'usage_limited',
        NOW,
      ),
    ).toMatchObject({
      cause: 'usage_limited',
      limit_kind: 'token_budget',
      no_progress_turns: 3,
    });
  });

  // 【補足】作成直後の 0 は「値なし」ではなく有効な値なので、キーを省略せず 0 として残す。
  it('preserves zero figures on a newly created Goal', () => {
    const event = goalStateEventFromSnapshot(
      snapshot(
        goal({
          status: 'active',
          turnCount: 0,
          tokensUsed: 0,
          activeTimeMs: 0,
          createdAt: NOW,
          updatedAt: NOW,
        }),
      ),
      'create',
      NOW,
    );

    expect(event).toMatchObject({
      turn_count: 0,
      tokens_used: 0,
      active_time_ms: 0,
    });
    expect(Object.keys(event!)).toEqual(
      expect.arrayContaining(['turn_count', 'tokens_used', 'active_time_ms']),
    );
  });

  it("reads an active Goal's running clock as of the broadcast", () => {
    // `activeTimeMs` is only committed on a transition; an active Goal has
    // been accruing since `updatedAt`.
    // `activeTimeMs` は状態遷移のときにしか確定しない。実行中（active）の Goal は `updatedAt` から時間が加算され続けている。
    // 【補足】期待値 17_000 = 確定済み 12_000 + (NOW - updatedAt) の 5_000。
    const event = goalStateEventFromSnapshot(
      snapshot(goal({ status: 'active' })),
      'resume',
      NOW,
    );

    expect(event?.active_time_ms).toBe(17_000);
  });

  // 【補足】文字数は UTF-16 の length ではなくコードポイント数で数える。'🚀' は length では 2 だが 1 文字として扱い、
  // '发布说明🚀' は 5 になる。
  it('counts the objective in code points', () => {
    const event = goalStateEventFromSnapshot(
      snapshot(goal({ objective: '发布说明🚀' })),
      'create',
      NOW,
    );

    expect(event?.objective_length).toBe(5);
  });

  // 【補足】クリア時は Goal が既に null なので、clearedGoal からどの Goal が消されたか（ID とリビジョン）だけを報告する。
  it('names the cleared Goal and carries no figures on clear', () => {
    const event = goalStateEventFromSnapshot(
      snapshot(null, {
        clearedGoal: { goalId: 'g-1', revision: 3, updatedAt: NOW },
      }),
      'clear',
      NOW,
    );

    expect(event).toEqual({
      'event.name': 'goal_state',
      'event.timestamp': expect.any(String),
      cause: 'clear',
      goal_id: 'g-1',
      revision: 3,
    });
  });

  // 【補足】消された Goal が特定できないクリアは報告しない。
  it('reports nothing for a clear with no Goal to name', () => {
    expect(
      goalStateEventFromSnapshot(snapshot(null), 'clear', NOW),
    ).toBeUndefined();
  });
});
