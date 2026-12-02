/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  GoalRecord,
  GoalSnapshotV2,
  GoalStateCause,
  GoalStateRecordPayloadV2,
} from './goal-protocol.js';

/**
 * The Goal card ACP clients render as history: the Web Shell shows one per
 * transition it admits, and a pre-#7895 transcript replays the cards it
 * recorded in this same shape. The wire key is `_meta.goalStatus`; the live
 * Goal is never derived from it (clients read `_meta.goalState`).
 *
 * 日本語
 * ACP クライアントが履歴に描画するゴールカードです。Web Shell は表示対象とする状態遷移ごとに1枚描画し、#7895 より前のトランスクリプトでも、同じ形式で記録したカードを再生します。通信上のキーは `_meta.goalStatus` です。クライアントは現在のゴールをこのキーから求めず、`_meta.goalState` を読み取ります。
 */
export type GoalCardKind =
  | 'set'
  | 'achieved'
  | 'cleared'
  | 'failed'
  | 'aborted'
  | 'paused'
  | 'checking';

export interface GoalCard {
  kind: GoalCardKind;
  condition: string;
  iterations?: number;
  setAt?: number;
  durationMs?: number;
  lastReason?: string;
}

/**
 * The card for one `goal_state` transition. `previousGoal` names the Goal a
 * `clear` transition cleared, since its snapshot holds no Goal: a replay
 * passes the Goal from the record before, a live session the one it last
 * published.
 *
 * 日本語
 * 1つの `goal_state` の状態遷移に対応するカードです。`clear` のスナップショットにはゴールがないので、消去したゴールを `previousGoal` で指定します。履歴の再生では直前のレコードのゴールを、稼働中のセッションでは最後に公開したゴールを渡します。
 */
export function projectGoalCard(
  payload: GoalStateRecordPayloadV2,
  previousGoal: GoalRecord | null = null,
): GoalCard {
  const displayGoal = payload.snapshot.goal ?? previousGoal;
  return {
    kind: cardKind(payload),
    condition: displayGoal?.objective ?? '',
    ...(displayGoal ? { iterations: displayGoal.turnCount } : {}),
    ...(displayGoal ? { setAt: displayGoal.createdAt } : {}),
    ...(displayGoal ? { durationMs: displayGoal.activeTimeMs } : {}),
    ...(displayGoal?.lastReason === undefined
      ? {}
      : { lastReason: displayGoal.lastReason }),
  };
}

// Checkpoint bookkeeping records differ from their predecessor only in
// evidence bookkeeping fields, so display paths suppress them as duplicates.
//
// 日本語
// チェックポイントを記録するレコードは、直前のレコードと証拠管理のフィールドしか異なりません。
// そのため、表示時は重複として省きます。
function isGoalCheckpointBookkeepingTransition(
  previous: GoalSnapshotV2 | undefined,
  next: GoalSnapshotV2,
): boolean {
  const previousGoal = previous?.goal;
  const nextGoal = next.goal;
  if (!previousGoal || !nextGoal) return false;
  return (
    previousGoal.goalId === nextGoal.goalId &&
    previousGoal.revision === nextGoal.revision &&
    previousGoal.objective === nextGoal.objective &&
    previousGoal.status === nextGoal.status &&
    previousGoal.turnCount === nextGoal.turnCount &&
    previousGoal.createdAt === nextGoal.createdAt &&
    previousGoal.lastReason === nextGoal.lastReason
  );
}

// A shape-equal transition is bookkeeping only when its cause is a
// checkpoint follow-up write; a verifier rejection that repeats the
// preceding turn's snapshot is a genuine rejection card.
//
// 日本語
// 直前のレコードと同じ形の遷移を管理用と見なすのは、
// 原因がチェックポイントの追記である場合だけです。直前のターンのスナップショットを繰り返す
// 検証者の拒否は、実際の拒否を示すカードです。
function isGoalCheckpointBookkeepingCause(
  cause: GoalStateCause,
  previousCause: GoalStateCause | undefined,
): boolean {
  if (cause === 'checkpoint') return true;
  return (
    cause === 'verifier_reject' &&
    (previousCause === 'verifier_reject' || previousCause === 'checkpoint')
  );
}

// The one suppression predicate the replay and resume display paths share:
// the record is a checkpoint bookkeeping rewrite of the snapshot the
// previous goal_state record already carried.
//
// 日本語
// 履歴再生と再開の表示で、カードを省く判定を共用します。
// 直前の goal_state がすでに持っていたスナップショットを、
// チェックポイント管理のために書き直したレコードが該当します。
export function isGoalCheckpointBookkeepingRecord(input: {
  cause: GoalStateCause;
  previousCause: GoalStateCause | undefined;
  previous: GoalSnapshotV2 | undefined;
  next: GoalSnapshotV2;
}): boolean {
  return (
    isGoalCheckpointBookkeepingTransition(input.previous, input.next) &&
    isGoalCheckpointBookkeepingCause(input.cause, input.previousCause)
  );
}

function cardKind(payload: GoalStateRecordPayloadV2): GoalCardKind {
  switch (payload.cause) {
    case 'create':
    case 'replace':
    case 'edit':
    case 'resume':
      return 'set';
    case 'complete':
      return 'achieved';
    case 'clear':
      return 'cleared';
    // `migrated` is what builds between #7895 and #12155 wrote when they
    // lifted a pre-#7895 card into state: always a paused Goal, which
    // nothing drives, so it shows as one.
    //
    // 日本語
    // `migrated` は、#7895 から #12155 の間のビルドで
    // #7895 より前のカードを状態へ移行したときに書き込みました。
    // 常に自動進行しない一時停止中のゴールなので、表示も一時停止として扱います。
    case 'migrated':
    case 'pause':
      return 'paused';
    case 'blocked':
    case 'usage_limited':
      return 'aborted';
    case 'turn_finished':
    case 'checkpoint':
    case 'verifier_accept':
    case 'verifier_reject':
      return payload.snapshot.goal?.status === 'complete'
        ? 'achieved'
        : payload.snapshot.goal?.status === 'blocked' ||
            payload.snapshot.goal?.status === 'usage_limited'
          ? 'aborted'
          : 'checking';
    default:
      return assertNever(payload.cause);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unsupported Goal state cause: ${String(value)}`);
}
