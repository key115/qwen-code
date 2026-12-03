/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { GoalRecord } from '@qwen-code/sdk/daemon';
import { canResumeGoal, isGoalGateBlocked } from './goalGate';

// 【補足】このファイルの役割: utils/goalGate.ts の 2 つのゲート関数の単体テスト。
// 「Goal」は、ユーザーが与えた目標（objective）に向けてエージェントが自律的にターンを
// 繰り返す機能（/goal コマンド）。Goal がセッションを「占有」している間は、ローカルの
// コマンドや自動実行を止める必要がある。
// - isGoalGateBlocked(): Goal 状態が未取得（読み込み中）または active なら true（＝操作を止める）。
//   分からないときは安全側に倒す「フェイルクローズ（fail closed）」設計。
// - canResumeGoal(): Goal 一覧の「再開」ボタンを出してよいかを status だけで決める。
//   daemon 側の reducer（状態遷移ロジック）と判定を一致させることが目的。

// A real sentinel reason from core's goal-protocol.ts, used here as inert
// prose: the gate must not parse `lastReason`, so the strongest fixture is the
// string that a prose-sniffing gate would be most tempted to react to.
//
// 日本語
// core の goal-protocol.ts に実在する目印（sentinel）用の停止理由文を、ここでは意味を持たない
// ただの文章として使う。ゲートは `lastReason` の文面を解析してはならないので、
// 「文面を読んで判断するゲート」が最も反応しそうなこの文字列が、最も強いテストデータになる。
const CATALOG_EXHAUSTED =
  'The current Goal revision exceeded the bounded evidence catalog. Automatic retries cannot recover. Edit or replace the Goal before resuming it.';

// 【補足】テスト用 GoalRecord を作るファクトリ関数。`Partial<GoalRecord>` は全プロパティを
// 省略可能にした型で、指定したフィールドだけ既定値を上書きできる（テストデータビルダーの簡易版）。
const goal = (over: Partial<GoalRecord> = {}): GoalRecord => ({
  goalId: 'g1',
  revision: 1,
  objective: 'ship it',
  status: 'usage_limited',
  evidenceCursor: { recordId: null },
  turnCount: 0,
  activeTimeMs: 0,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

describe('isGoalGateBlocked', () => {
  // 【補足】順に: セッションありで goalState 未取得 → ブロック / Goal なし → 通す /
  // active な Goal → ブロック / セッション自体がない → 通す、を確認している。
  // 未取得時に通してしまうと、実は Goal が動いているセッションに別のコマンドが割り込む恐れがある。
  it('fails closed on an unhydrated goal state and opens once it is known', () => {
    expect(isGoalGateBlocked({ sessionId: 's1' })).toBe(true);
    expect(
      isGoalGateBlocked({
        sessionId: 's1',
        goalState: { v: 2, goal: null, activity: 'idle' },
      }),
    ).toBe(false);
    expect(
      isGoalGateBlocked({
        sessionId: 's1',
        goalState: { v: 2, goal: goal({ status: 'active' }), activity: 'idle' },
      }),
    ).toBe(true);
    expect(isGoalGateBlocked({ goalState: undefined })).toBe(false);
  });
});

describe('canResumeGoal', () => {
  it('mirrors the reducer on the statuses that refuse resume outright', () => {
    expect(canResumeGoal(goal({ status: 'complete' }))).toBe(false);
    expect(canResumeGoal(goal({ status: 'active' }))).toBe(false);
  });

  it('offers resume for every stopped Goal the reducer accepts', () => {
    expect(canResumeGoal(goal({ status: 'paused' }))).toBe(true);
    expect(canResumeGoal(goal({ status: 'blocked' }))).toBe(true);
    expect(canResumeGoal(goal({ status: 'usage_limited' }))).toBe(true);
    expect(
      canResumeGoal(
        goal({ status: 'usage_limited', limitKind: 'token_budget' }),
      ),
    ).toBe(true);
  });

  it('decides by status alone, never by stop metadata', () => {
    // The reducer resumes an evidence-limited Goal by restarting its evidence
    // window, so `limitKind` and `lastReason` must not withhold the button --
    // on any stopped status, marked any way.
    //
    // 日本語
    // reducer は証拠（evidence）上限で止まった Goal も、証拠ウィンドウをリセットして再開できる。
    // したがって `limitKind` や `lastReason` を理由に再開ボタンを隠してはならない。
    // 停止系のどの status でも、どんな停止理由が付いていても同じ。
    expect(
      canResumeGoal(
        goal({ status: 'usage_limited', limitKind: 'evidence_catalog' }),
      ),
    ).toBe(true);
    expect(
      canResumeGoal(
        goal({ status: 'usage_limited', lastReason: CATALOG_EXHAUSTED }),
      ),
    ).toBe(true);
    expect(
      canResumeGoal(goal({ status: 'paused', lastReason: CATALOG_EXHAUSTED })),
    ).toBe(true);
    expect(
      canResumeGoal(goal({ status: 'blocked', limitKind: 'evidence_catalog' })),
    ).toBe(true);
  });
});
