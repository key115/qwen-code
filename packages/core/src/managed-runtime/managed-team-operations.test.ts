/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-team-operations.ts のレコード本体生成関数（teamPlan*Body / teamOpenBody /
// teamJoinBody / teamLifecycleBody / teamTask*Body / teamTaskOpenBlockers）が作るレコードが、
// managed-team-record.ts の遷移判定（isXStart / isXSuccessor）に照らして「合法な初期状態・合法な次の版」に
// なっていることを検証する。生成側と検証側の整合性テスト（生成したものがジャーナル検証で拒否されないこと）。
// 本番では packages/cli/src/serve/hosted-team-session.ts がこれらの生成関数を使ってチーム機能を記録する。
import { describe, expect, it } from 'vitest';
import {
  isTeamPlanStart,
  isTeamPlanSuccessor,
  isTeamStateStart,
  isTeamStateSuccessor,
  isTeamTaskStart,
  isTeamTaskSuccessor,
  type TeamTask,
} from './managed-team-record.js';
import {
  teamJoinBody,
  teamLifecycleBody,
  teamOpenBody,
  teamPlanOpenBody,
  teamPlanDecisionBody,
  teamPlanWithdrawBody,
  teamTaskOpenBlockers,
  teamTaskOpenBody,
  teamTaskRevisionBody,
} from './managed-team-operations.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

// 【補足】テスト用ヘルパー: ref はチーム内容リソースへのダミー参照、openTask は番号 N の未着手タスク
// （taskId = 'team-1#N'）を生成する。
const ref = (resourceId: string): ManagedSessionDurableRef => ({
  resourceId,
  kind: 'managed-team-content',
  schemaVersion: 1,
  byteLength: 12,
  digest: 'a'.repeat(64),
});

function openTask(number: number): TeamTask {
  return teamTaskOpenBody({
    teamId: 'team-1',
    taskId: `team-1#${number}`,
    number,
    subject: `Task ${number}`,
    descriptionRef: ref(`description-${number}`),
    activeForm: null,
    metadataRef: null,
  });
}

// 【補足】計画承認: 開設時は開始状態（waiting）、判断（approved）と取り下げはどちらも合法な遷移。
// ただし判断済み（settled）の計画を後から取り下げることはできない。判断後も requestId（同一性）は変わらない。
describe('team plan bodies', () => {
  it('opens waiting, settles once or withdraws without changing identity', () => {
    const plan = teamPlanOpenBody({
      teamId: 'team-1',
      requestId: 'command-1',
      member: 'alice',
      planRevision: 1,
      planRef: ref('plan'),
    });
    expect(isTeamPlanStart(plan)).toBe(true);
    const decided = teamPlanDecisionBody(plan, 'approved', ref('feedback'));
    expect(isTeamPlanSuccessor(plan, decided)).toBe(true);
    expect(isTeamPlanSuccessor(plan, teamPlanWithdrawBody(plan))).toBe(true);
    expect(isTeamPlanSuccessor(decided, teamPlanWithdrawBody(decided))).toBe(
      false,
    );
    expect(decided.requestId).toBe(plan.requestId);
  });
});

// 【補足】チーム状態: 開設 → メンバー 1 人ずつ追加（membershipRevision が 1 → 2 と増える）→ closing → deleted
// の各ステップが合法であること。closing の run は admitted、deleted の run は cancelled（終端）になる。
// closing を飛ばして active から直接 deleted にする遷移は不正であることも確認する。
describe('team state bodies', () => {
  it('opens, joins one member per step, closes and deletes lawfully', () => {
    const opened = teamOpenBody({
      teamId: 'team-1',
      name: 'review',
      leadSessionId: 'session-1',
    });
    expect(isTeamStateStart(opened)).toBe(true);
    const alice = teamJoinBody(opened, {
      name: 'alice',
      childRunId: 'run-1',
      planModeRequired: false,
    });
    expect(alice).toMatchObject({
      membershipRevision: 2,
      members: [{ name: 'alice' }],
    });
    expect(isTeamStateSuccessor(opened, alice)).toBe(true);
    const bob = teamJoinBody(alice, {
      name: 'bob',
      childRunId: 'run-2',
      planModeRequired: false,
    });
    expect(isTeamStateSuccessor(alice, bob)).toBe(true);
    const closing = teamLifecycleBody(bob, 'closing');
    expect(closing.run.state).toBe('admitted');
    expect(isTeamStateSuccessor(bob, closing)).toBe(true);
    const deleted = teamLifecycleBody(closing, 'deleted');
    expect(deleted.run.state).toBe('cancelled');
    expect(isTeamStateSuccessor(closing, deleted)).toBe(true);
    expect(isTeamStateSuccessor(bob, deleted)).toBe(false);
  });
});

// 【補足】タスク:
// - 'opens a pending task ...': 初期は pending・担当なし・ブロッカーなし。改訂では指定フィールドだけが変わり、
//   undefined を渡したフィールド（subject）は据え置き、null は明示的なクリア（owner の解除）になる。
// - 'appends each new blocker once ...': addBlockedBy は既存を先頭に保ったまま新規分だけを 1 回ずつ追記し、
//   変化が無ければ結果は前と等価になる（冪等）。
// - 'ends the run on deletion ...': deleted にすると run が cancelled（終端）になり、以降の改訂は不正な遷移になる。
// - 'derives the open blockers ...': 完了済み・削除済みのブロッカーは除外し、まだ未完了のものだけを返す。
describe('team task bodies', () => {
  it('opens a pending task and revises only the given fields', () => {
    const task = openTask(1);
    expect(isTeamTaskStart(task)).toBe(true);
    expect(task).toMatchObject({
      status: 'pending',
      owner: null,
      blockedBy: [],
    });
    const started = teamTaskRevisionBody(task, {
      status: 'in_progress',
      owner: 'alice',
      subject: undefined,
    });
    expect(started).toMatchObject({
      subject: 'Task 1',
      status: 'in_progress',
      owner: 'alice',
    });
    expect(isTeamTaskSuccessor(task, started)).toBe(true);
    const unassigned = teamTaskRevisionBody(started, {
      status: 'pending',
      owner: null,
    });
    expect(unassigned.owner).toBeNull();
    expect(isTeamTaskSuccessor(started, unassigned)).toBe(true);
  });

  it('appends each new blocker once and keeps the stored ones first', () => {
    const task = teamTaskRevisionBody(openTask(3), {
      addBlockedBy: ['team-1#1'],
    });
    const next = teamTaskRevisionBody(task, {
      addBlockedBy: ['team-1#2', 'team-1#1', 'team-1#2'],
    });
    expect(next.blockedBy).toEqual(['team-1#1', 'team-1#2']);
    expect(isTeamTaskSuccessor(task, next)).toBe(true);
    expect(teamTaskRevisionBody(next, { addBlockedBy: ['team-1#2'] })).toEqual(
      next,
    );
  });

  it('ends the run on deletion, which freezes the task', () => {
    const task = openTask(1);
    const deleted = teamTaskRevisionBody(task, { status: 'deleted' });
    expect(deleted.run.state).toBe('cancelled');
    expect(isTeamTaskSuccessor(task, deleted)).toBe(true);
    expect(
      isTeamTaskSuccessor(
        deleted,
        teamTaskRevisionBody(deleted, { subject: 'Revived' }),
      ),
    ).toBe(false);
  });

  it('derives the open blockers from the blockers themselves', () => {
    const first = openTask(1);
    const second = openTask(2);
    const third = openTask(3);
    const blocked = teamTaskRevisionBody(openTask(4), {
      addBlockedBy: [first.taskId, second.taskId, third.taskId],
    });
    const board = new Map(
      [
        teamTaskRevisionBody(first, { status: 'completed' }),
        teamTaskRevisionBody(second, { status: 'deleted' }),
        third,
      ].map((task) => [task.taskId, task]),
    );
    expect(teamTaskOpenBlockers(blocked, board)).toEqual([third.taskId]);
  });
});
