/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  GoalRecord,
  GoalStateCause,
  GoalStateRecordPayloadV2,
} from './goal-protocol.js';
import { projectGoalCard } from './goal-card.js';

// 【補足】このファイルの役割: packages/core/src/goals/goal-card.ts の projectGoalCard() の単体テスト。
// ゴール（Goal: ユーザーが設定した「達成すべき目標」をエージェントが複数ターンかけて追う機能）の状態遷移レコード
// （goal_state）1 件を、ACP クライアント（Web Shell 等）が履歴に描画する「ゴールカード」に変換する処理。
// 遷移の原因（cause）とスナップショット中のゴールの状態（status）から、カード種別（set / achieved / cleared /
// paused / aborted / checking）と表示項目（目標文・ターン数・開始時刻・経過時間・最後の理由）を決める。
// 本体の呼び出し元: packages/cli/src/acp-integration/session/emitters/MessageEmitter.ts（稼働中の通知）、
// packages/cli/src/acp-integration/session/history-replayer.ts（履歴の再生）。

// 【補足】テスト用の基準ゴール。turnCount → iterations、createdAt → setAt、activeTimeMs → durationMs として
// カードに写されることを各テストで確認する。
const GOAL: GoalRecord = {
  goalId: 'goal-1',
  revision: 2,
  objective: 'ship it',
  status: 'active',
  evidenceCursor: { recordId: 'state-1' },
  turnCount: 4,
  activeTimeMs: 2000,
  tokensUsed: 0,
  createdAt: 100,
  updatedAt: 200,
  lastReason: 'continuing',
};

// 【補足】指定した cause とゴール状態で goal_state レコードのペイロード（v2 形式）を作るヘルパー。
// goal に null を渡すと「ゴールが無いスナップショット」（clear 後の状態）を表現できる。
function payload(
  cause: GoalStateCause,
  status: GoalRecord['status'] = 'active',
  goal: GoalRecord | null = { ...GOAL, status },
): GoalStateRecordPayloadV2 {
  return {
    v: 2,
    cause,
    snapshot: { v: 2, activity: 'idle', goal },
  };
}

describe('projectGoalCard', () => {
  // 【補足】ゴールの作成・置き換え・編集・再開はいずれも 'set' カードになり、ゴールの各フィールドがそのまま写されること。
  it.each(['create', 'replace', 'edit', 'resume'] as const)(
    'shows %s as a set card with the Goal fields',
    (cause) => {
      expect(projectGoalCard(payload(cause))).toEqual({
        kind: 'set',
        condition: 'ship it',
        iterations: 4,
        setAt: 100,
        durationMs: 2000,
        lastReason: 'continuing',
      });
    },
  );

  it('shows completion as achieved', () => {
    expect(projectGoalCard(payload('complete', 'complete'))).toMatchObject({
      kind: 'achieved',
      condition: 'ship it',
      iterations: 4,
      durationMs: 2000,
    });
  });

  // 【補足】clear のスナップショットにはゴールが無いため、第 2 引数の previousGoal（直前のゴール）から目標文を取ること。
  // previousGoal も無ければ目標文が空の 'cleared' カードになる（次のテスト）。
  it('shows clear as cleared, named after the Goal it cleared', () => {
    expect(
      projectGoalCard(payload('clear', 'active', null), GOAL),
    ).toMatchObject({
      kind: 'cleared',
      condition: 'ship it',
    });
  });

  it('shows clear with no prior Goal as an unnamed cleared card', () => {
    expect(projectGoalCard(payload('clear', 'active', null))).toEqual({
      kind: 'cleared',
      condition: '',
    });
  });

  it('shows pause as paused', () => {
    expect(projectGoalCard(payload('pause', 'paused')).kind).toBe('paused');
  });

  it('shows a migrated Goal as paused, not as a re-asserted active one', () => {
    // Builds between #7895 and #12155 only ever persisted `migrated` with
    // `status: 'paused'`, and a paused Goal drives no turns.
    //
    // 日本語
    // #7895 から #12155 の間のビルドでは、`migrated` を常に
    // `status: 'paused'` とセットで保存しました。一時停止中のゴールはターンを進めません。
    expect(projectGoalCard(payload('migrated', 'paused')).kind).toBe('paused');
  });

  // 【補足】ブロック（blocked）や使用量上限（usage_limited）による停止は 'aborted' カードになること。
  it.each(['blocked', 'usage_limited'] as const)(
    'shows %s as aborted',
    (status) => {
      expect(projectGoalCard(payload(status, status))).toMatchObject({
        kind: 'aborted',
        condition: 'ship it',
      });
    },
  );

  // 【補足】ターン終了（turn_finished）やチェックポイント（checkpoint）など実行中の進捗は、ゴールが active なら 'checking'。
  it('shows runtime progress as checking', () => {
    expect(projectGoalCard(payload('turn_finished', 'active')).kind).toBe(
      'checking',
    );
    expect(projectGoalCard(payload('checkpoint', 'active')).kind).toBe(
      'checking',
    );
  });

  // 【補足】進捗系の cause（turn_finished / verifier_reject 等）では、カード種別をスナップショットのゴール状態で決める:
  // complete → 'achieved'、blocked / usage_limited → 'aborted'、それ以外（paused を含む）→ 'checking'。
  // paused が 'paused' ではなく 'checking' になる点に注意（goal-card.ts の cardKind() の分岐どおり）。
  it('shows a turn that finished on a stopped Goal by the Goal status', () => {
    expect(projectGoalCard(payload('turn_finished', 'paused')).kind).toBe(
      'checking',
    );
    expect(projectGoalCard(payload('turn_finished', 'complete')).kind).toBe(
      'achieved',
    );
    expect(projectGoalCard(payload('verifier_reject', 'blocked')).kind).toBe(
      'aborted',
    );
  });
});
