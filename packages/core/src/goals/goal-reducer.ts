/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  GOAL_STATE_VERSION,
  goalLimitKindForReason,
  isGoalActiveTimeBudgetSpent,
  isGoalBudgetLimitKind,
  isGoalLimitKind,
  isGoalTokenBudgetSpent,
  isGoalTurnBudgetSpent,
  validateGoalPauseReason,
  type GoalControlRequest,
  type GoalRecord,
  type GoalSnapshotV2,
  type GoalStateCause,
  type GoalStateRecordPayloadV2,
  type GoalStatus,
  type TranscriptCursor,
} from './goal-protocol.js';

const MAX_BLOCKED_AUDIT_COUNT = 3;

/**
 * Keys that builds which compressed evidence into checkpoints wrote, and that
 * nothing writes or reads any more. The parsers are closed-key allowlists, so
 * a key left off the list would reject the whole record and a session resumed
 * after an upgrade would lose its Goal. They are accepted whatever they hold
 * and are not carried into the parsed value.
 *
 * 日本語
 * 証拠をチェックポイントに圧縮していたビルドが書いたキーで、現在読み書きする処理はありません。パーサーは列挙したキーだけを受け入れるため、一覧から除くとレコード全体を拒否し、アップグレード後にセッションを再開したときにゴールが失われます。値にかかわらず受け入れ、解析結果には含めません。
 */
const LEGACY_GOAL_RECORD_KEYS = [
  'evidenceCheckpoint',
  'checkpointStalls',
  'lastCheckpointFailure',
] as const;
const LEGACY_PAYLOAD_KEYS = ['checkpointPending'] as const;

export function reduceGoalSpend(
  goal: GoalRecord,
  tokens: number,
  now: number,
): GoalRecord {
  if (!Number.isFinite(tokens) || tokens <= 0) return goal;
  return {
    ...goal,
    tokensUsed: goal.tokensUsed + tokens,
    activeTimeMs: elapsedActiveTime(goal, now),
    updatedAt: now,
  };
}

export interface GoalControlTransition {
  request: GoalControlRequest;
  now: number;
  nextGoalId: string;
  cursor: TranscriptCursor;
  /**
   * The autonomous spend window the caller is arming, in `tokensUsed` tokens.
   * A create or replace stamps it as the new Goal's `tokenBudget`; a resume
   * or edit of a Goal whose ceiling is spent re-arms `tokensUsed + grant`.
   * Absent means the transition arms nothing -- a created Goal is then
   * unbounded.
   *
   * 日本語
   * 呼び出し元が設定する、自律実行の `tokensUsed` 単位の予算です。作成と置き換えは新しいゴールの `tokenBudget` に記録します。上限を使い切ったゴールの再開または編集では `tokensUsed + grant` に設定し直します。省略した場合は、遷移で上限を設定しません。新しく作成したゴールは上限なしになります。
   */
  tokenBudgetGrant?: number;
  /**
   * The autonomous turn window the caller is arming, in finished Goal turns.
   * Armed and re-armed exactly like `tokenBudgetGrant`. Absent, or non-finite,
   * means the transition arms no turn ceiling.
   *
   * 日本語
   * 呼び出し元が設定する自律実行のターン予算です。完了したゴールターンの数で数えます。`tokenBudgetGrant` と同様に初期設定と再設定を行います。指定がないか有限の値でない場合は、ターンの上限を設定しません。
   */
  turnBudgetGrant?: number;
  /**
   * The autonomous active-time window the caller is arming, in milliseconds
   * of `activeTimeMs`. Armed and re-armed exactly like `tokenBudgetGrant`.
   *
   * 日本語
   * 呼び出し元が設定する自律実行の作業時間予算です。`activeTimeMs` のミリ秒で数えます。`tokenBudgetGrant` と同じ方法で初期設定と再設定を行います。
   */
  activeTimeBudgetGrantMs?: number;
}

/** The three ceilings one control action can arm. （1回の制御操作で設定できる3つの上限です。） */
type GoalBudgetGrants = Pick<
  GoalControlTransition,
  'tokenBudgetGrant' | 'turnBudgetGrant' | 'activeTimeBudgetGrantMs'
>;

export interface GoalTurnFinishedTransition {
  now: number;
  lastReason?: string;
  /** Tokens billed to the turn that just finished. （終了したばかりのターンに計上したトークン数です。） */
  tokensUsed?: number;
  /**
   * Set when the finishing turn was the spend window's wind-down hand-off
   * and was delivered to the model.
   *
   * 日本語
   * 完了するターンが予算区間の終了前の引き継ぎであり、モデルに届けられた場合に設定します。
   */
  windDownTurnId?: string;
  /**
   * The no-progress streak this turn leaves behind: zero clears it, a count
   * records it. Absent leaves it untouched, which is the honest answer when
   * the runtime has no way to tell a quiet turn from a busy one.
   *
   * 日本語
   * このターンの後に残る、進捗のないターンの連続回数です。ゼロなら消去し、数があれば記録します。未指定の場合は以前の値を維持します。ランタイムが活動を判別できない場合は、未指定が実態を示します。
   */
  noProgressTurns?: number;
}

export class GoalConflictError extends Error {
  constructor(readonly current: GoalSnapshotV2) {
    super('Goal version does not match the current session Goal');
    this.name = 'GoalConflictError';
  }
}

export class GoalInvalidTransitionError extends Error {
  constructor(
    message: string,
    readonly current: GoalSnapshotV2,
  ) {
    super(message);
    this.name = 'GoalInvalidTransitionError';
  }
}

export function elapsedActiveTime(goal: GoalRecord, now: number): number {
  return (
    goal.activeTimeMs +
    (goal.status === 'active' ? Math.max(0, now - goal.updatedAt) : 0)
  );
}

export function reduceGoalControl(
  current: GoalRecord | null,
  transition: GoalControlTransition,
): GoalRecord | null {
  const { request } = transition;
  if (request.action === 'create') {
    if (current) throw new GoalConflictError(snapshotOf(current));
    return createGoal(
      transition.nextGoalId,
      normalizeObjective(request.objective, snapshotOf(null)),
      transition.now,
      transition.cursor,
      transition,
    );
  }

  assertExpectedVersion(
    current,
    request.expectedGoalId,
    request.expectedRevision,
  );

  if (request.action === 'clear') return null;

  if (request.action === 'replace') {
    return createGoal(
      transition.nextGoalId,
      normalizeObjective(request.objective, snapshotOf(current)),
      transition.now,
      transition.cursor,
      transition,
    );
  }

  if (request.action === 'edit') {
    if (current.status === 'complete') {
      throw new GoalInvalidTransitionError(
        'A completed Goal cannot be edited',
        snapshotOf(current),
      );
    }
    return transitionGoal(current, transition.now, {
      revision: current.revision + 1,
      objective: normalizeObjective(request.objective, snapshotOf(current)),
      evidenceCursor: copyCursor(transition.cursor),
      noProgressTurns: undefined,
      ...rearmedBudgets(current, transition.now, transition),
      lastReason: undefined,
      limitKind: undefined,
    });
  }

  if (request.action === 'pause') {
    if (current.status !== 'active') {
      throw new GoalInvalidTransitionError(
        'Only an active Goal can be paused',
        snapshotOf(current),
      );
    }
    // A pause without a reason clears `lastReason` rather than keeping it.
    // The field is rendered as the reason the Goal is in its current state,
    // and the value it would otherwise hold is the previous turn's verifier
    // rejection -- which explains why the Goal was still running, not why it
    // stopped.
    //
    // 日本語
    // 理由のない一時停止は `lastReason` を保持せず、消去します。
    // このフィールドは、ゴールが現在の状態になった理由として表示します。
    // 消去しないと、前のターンで検証者が拒否した理由が残ります。
    // それはゴールがその時点で進行を続けていた理由であり、
    // 今回停止した理由ではありません。
    return transitionGoal(current, transition.now, {
      status: 'paused',
      lastReason: request.reason,
    });
  }

  if (current.status === 'complete') {
    throw new GoalInvalidTransitionError(
      'A completed Goal cannot be resumed',
      snapshotOf(current),
    );
  }
  if (current.status === 'active') {
    throw new GoalInvalidTransitionError(
      'An active Goal cannot be resumed',
      snapshotOf(current),
    );
  }
  if (
    request.action === 'resume' &&
    current.status === 'usage_limited' &&
    isGoalBudgetLimitKind(current.limitKind)
  ) {
    // A budget stop is a spent authorization, not a fault: resuming IS the
    // user paying for another window, so re-arm the ceiling ahead of the
    // meter rather than resetting the meter -- `tokensUsed`, `turnCount` and
    // `activeTimeMs` stay honest accounting across the Goal's whole life.
    //
    // 日本語
    // 予算による停止は、許可された量を使い切った結果です。再開時にユーザーが次の区間を許可するため、
    // 計測値をリセットせず、その値より先に上限を設定し直します。
    // これにより `tokensUsed`、`turnCount`、
    // `activeTimeMs` がゴール全体の正確な累積値のままになります。
    return transitionGoal(current, transition.now, {
      status: 'active',
      noProgressTurns: undefined,
      ...rearmedBudgets(current, transition.now, transition),
      lastReason: undefined,
      limitKind: undefined,
    });
  }
  if (request.action !== 'resume') {
    return assertNever(request, snapshotOf(current));
  }
  // A Goal an earlier build stopped at an evidence bound (an exhausted
  // catalog, an oversized checkpoint request) resumes from a fresh evidence
  // window: its cursor is repointed to the resume boundary, the same reset
  // `/goal edit` performs, without discarding the objective or minting a new
  // revision. No current build stops a Goal this way; the branch is what lets
  // such a record resume cleanly.
  //
  // 日本語
  // 以前のビルドが証拠の制限（使い切ったカタログや過大なチェックポイントの要求）で停止したゴールは、
  // 新しい証拠ウィンドウから再開します。
  // `/goal edit` と同じく、カーソルを再開時点に向け直します。
  // 目的を破棄したり、新しいリビジョンを発行したりはしません。
  // 現在のビルドではこの方法で停止しませんが、この分岐を残すことで、
  // 以前のレコードから正しく再開できます。
  if (current.status === 'usage_limited' && isEvidenceLimited(current)) {
    return transitionGoal(current, transition.now, {
      status: 'active',
      evidenceCursor: copyCursor(transition.cursor),
      noProgressTurns: undefined,
      ...rearmedBudgets(current, transition.now, transition),
      lastReason: undefined,
      limitKind: undefined,
    });
  }
  // A resumed Goal must not keep carrying the prose that explained why it
  // stopped: `lastReason` is rendered as the reason for the *current* state,
  // and several surfaces show it for an active Goal. Only a pause is cleared
  // here -- a `blocked` Goal's accepted-blocker text and a `usage_limited`
  // Goal's limit reason still describe why that Goal needed a resume, and
  // `isEvidenceLimited` reads the latter as the pre-`limitKind` marker.
  // The streak is cleared on every resume, including the resume of a Goal
  // this very bound stopped: resuming is the user asking for another run at
  // the objective, and starting that run three-quarters of the way to the
  // stop would end it after a single quiet turn.
  //
  // 日本語
  // 再開したゴールに、以前に停止した理由の説明を残してはいけません。
  // `lastReason` は現在の状態の理由として表示し、
  // 進行中のゴールでも表示する箇所が複数あります。ただし、ここで消去するのは一時停止だけです。
  // `blocked` の認められた阻害要因と `usage_limited` の制限理由は、
  // ゴールを再開する必要があった理由を示し続けます。
  // `isEvidenceLimited` は後者を `limitKind` の導入前の印として読み取ります。
  // すべての再開で連続回数を消去します。この上限で停止したゴールの再開も含みます。
  // ユーザーは目的について新たに試すよう求めています。
  // 上限の4分の3に達した状態で再開すると、
  // 進捗のないターン1回で終了してしまいます。
  return transitionGoal(current, transition.now, {
    status: 'active',
    noProgressTurns: undefined,
    ...rearmedBudgets(current, transition.now, transition),
    ...(current.status === 'paused' ? { lastReason: undefined } : {}),
  });
}

export function reduceGoalTurnFinished(
  current: GoalRecord,
  transition: GoalTurnFinishedTransition,
): GoalRecord {
  if (current.status !== 'active' && current.status !== 'paused') {
    throw new GoalInvalidTransitionError(
      'Only an active or paused Goal can finish a turn',
      snapshotOf(current),
    );
  }
  return transitionGoal(current, transition.now, {
    turnCount: current.turnCount + 1,
    tokensUsed: current.tokensUsed + Math.max(0, transition.tokensUsed ?? 0),
    ...(transition.lastReason === undefined
      ? {}
      : { lastReason: transition.lastReason }),
    ...(transition.windDownTurnId === undefined
      ? {}
      : { windDownTurnId: transition.windDownTurnId }),
    // Zero is spelled as no field, the same way the record persists it.
    //
    // 日本語
    // ゼロは、レコードに保存するときと同じくフィールドなしで表します。
    ...(transition.noProgressTurns === undefined
      ? {}
      : {
          noProgressTurns:
            transition.noProgressTurns > 0
              ? transition.noProgressTurns
              : undefined,
        }),
  });
}

export function parseGoalControlRequest(
  value: unknown,
): GoalControlRequest | undefined {
  if (!isRecord(value) || typeof value['action'] !== 'string') {
    return undefined;
  }

  switch (value['action']) {
    case 'create':
      if (!hasOnlyKeys(value, ['action', 'objective'])) return undefined;
      return typeof value['objective'] === 'string'
        ? parseObjectiveRequest(value['action'], value['objective'])
        : undefined;
    case 'replace':
    case 'edit':
      if (
        !hasOnlyKeys(value, [
          'action',
          'objective',
          'expectedGoalId',
          'expectedRevision',
        ]) ||
        typeof value['objective'] !== 'string' ||
        !isExpectedVersion(value)
      ) {
        return undefined;
      }
      return parseObjectiveVersionedRequest(
        value['action'],
        value['objective'],
        value['expectedGoalId'],
        value['expectedRevision'],
      );
    case 'pause': {
      if (
        !hasOnlyKeys(value, [
          'action',
          'expectedGoalId',
          'expectedRevision',
          'reason',
        ]) ||
        !isExpectedVersion(value)
      ) {
        return undefined;
      }
      const reason = value['reason'];
      if (reason !== undefined) {
        if (typeof reason !== 'string' || validateGoalPauseReason(reason)) {
          return undefined;
        }
      }
      return {
        action: 'pause',
        expectedGoalId: value['expectedGoalId'],
        expectedRevision: value['expectedRevision'],
        ...(reason === undefined ? {} : { reason }),
      };
    }
    case 'resume':
    case 'clear':
      if (
        !hasOnlyKeys(value, ['action', 'expectedGoalId', 'expectedRevision']) ||
        !isExpectedVersion(value)
      ) {
        return undefined;
      }
      return {
        action: value['action'],
        expectedGoalId: value['expectedGoalId'],
        expectedRevision: value['expectedRevision'],
      };
    default:
      return undefined;
  }
}

export function parseGoalStateRecordPayloadV2(
  value: unknown,
): GoalStateRecordPayloadV2 | undefined {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'v',
      'cause',
      'snapshot',
      'blockedAudit',
      ...LEGACY_PAYLOAD_KEYS,
    ]) ||
    value['v'] !== GOAL_STATE_VERSION ||
    !isGoalStateCause(value['cause']) ||
    !isBlockedAudit(value['blockedAudit'])
  ) {
    return undefined;
  }
  const parsedSnapshot = parseGoalSnapshotV2(value['snapshot']);
  if (parsedSnapshot?.activity !== 'idle') return undefined;
  return {
    v: GOAL_STATE_VERSION,
    cause: value['cause'],
    snapshot: parsedSnapshot,
    ...(value['blockedAudit']
      ? { blockedAudit: structuredClone(value['blockedAudit']) }
      : {}),
  };
}

export function parseGoalSnapshotV2(
  value: unknown,
): GoalSnapshotV2 | undefined {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['v', 'goal', 'activity', 'clearedGoal']) ||
    value['v'] !== GOAL_STATE_VERSION ||
    !isGoalActivity(value['activity'])
  ) {
    return undefined;
  }
  if (value['goal'] === null) {
    const clearedGoal = parseGoalOrder(value['clearedGoal']);
    if (value['clearedGoal'] !== undefined && !clearedGoal) return undefined;
    return {
      v: GOAL_STATE_VERSION,
      goal: null,
      activity: value['activity'],
      ...(clearedGoal ? { clearedGoal } : {}),
    };
  }
  if (value['clearedGoal'] !== undefined) return undefined;
  const goal = parseGoalRecord(value['goal']);
  return goal
    ? { v: GOAL_STATE_VERSION, goal, activity: value['activity'] }
    : undefined;
}

function parseGoalOrder(value: unknown): GoalSnapshotV2['clearedGoal'] {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['goalId', 'revision', 'updatedAt']) ||
    typeof value['goalId'] !== 'string' ||
    !value['goalId'] ||
    !isNonNegativeInteger(value['revision']) ||
    value['revision'] === 0 ||
    !isFiniteNumber(value['updatedAt'])
  ) {
    return undefined;
  }
  return {
    goalId: value['goalId'],
    revision: value['revision'],
    updatedAt: value['updatedAt'],
  };
}

export function parseGoalStateCause(
  value: unknown,
): GoalStateCause | undefined {
  return isGoalStateCause(value) ? value : undefined;
}

function createGoal(
  goalId: string,
  objective: string,
  now: number,
  cursor: TranscriptCursor,
  grants: GoalBudgetGrants,
): GoalRecord {
  return {
    goalId,
    revision: 1,
    objective,
    status: 'active',
    evidenceCursor: copyCursor(cursor),
    turnCount: 0,
    activeTimeMs: 0,
    tokensUsed: 0,
    ...armedBudget('tokenBudget', grants.tokenBudgetGrant),
    ...armedBudget('turnBudget', grants.turnBudgetGrant),
    ...armedBudget('activeTimeBudgetMs', grants.activeTimeBudgetGrantMs),
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * The ceiling a create or replace stamps for one budget. A non-finite grant
 * (a host or a setting opting out) arms nothing: `Infinity` would not survive
 * the JSON journal, so "unbounded" is spelled as no field.
 *
 * 日本語
 * 作成または置き換えで設定する、1つの予算の上限です。ホストや設定が上限を無効にし、許可量が有限でない場合は上限を設定しません。`Infinity` は JSON の履歴に保存できないため、上限なしはフィールドの省略で表します。
 */
function armedBudget(
  field: 'tokenBudget' | 'turnBudget' | 'activeTimeBudgetMs',
  grant: number | undefined,
): Partial<GoalRecord> {
  return grant !== undefined && Number.isFinite(grant)
    ? { [field]: grant }
    : {};
}

function assertExpectedVersion(
  current: GoalRecord | null,
  expectedGoalId: string,
  expectedRevision: number,
): asserts current is GoalRecord {
  if (
    !current ||
    current.goalId !== expectedGoalId ||
    current.revision !== expectedRevision
  ) {
    throw new GoalConflictError(snapshotOf(current));
  }
}

function normalizeObjective(
  objective: string,
  current: GoalSnapshotV2,
): string {
  const normalized = objective.trim();
  if (!normalized) {
    throw new GoalInvalidTransitionError(
      'Goal objective must not be empty',
      current,
    );
  }
  return normalized;
}

/**
 * Whether a stopped Goal was stopped by one of the evidence bounds.
 *
 * `limitKind` is the field of record, matched by kind rather than presence:
 * `token_budget` is also a `limitKind`, and a budget-stopped Goal is exactly
 * the one resume must accept. The `lastReason` comparison behind it reads
 * Goals persisted before `limitKind` existed, where the sentinel prose was
 * the only marker a transition could key off.
 *
 * 日本語
 * 停止したゴールが証拠に関する制限のいずれかで止まったかを判定します。
 * 正式なフィールドは `limitKind` で、存在するかではなく種類を調べます。`token_budget` も `limitKind` の値ですが、予算で止まったゴールは再開できる必要があります。続く `lastReason` の比較は、`limitKind` 導入前のゴールを読むためです。当時、状態遷移が判定に使えた印は特定の説明文だけでした。
 */
function isEvidenceLimited(goal: GoalRecord): boolean {
  return (
    goal.limitKind === 'evidence_catalog' ||
    goal.limitKind === 'checkpoint_request' ||
    (goal.lastReason !== undefined &&
      goalLimitKindForReason(goal.lastReason) !== undefined)
  );
}

/**
 * The budget change an explicit user action (edit, or a resume of a Goal
 * whose ceiling is spent) arms: a finite grant moves a spent ceiling to
 * `tokensUsed + grant`, while a non-finite opt-out clears it. An unspent
 * ceiling is left alone, and a Goal with no ceiling stays unbounded -- budgets
 * are armed at creation, never retrofitted.
 *
 * 日本語
 * ユーザーが明示的に編集した場合や、上限を使い切ったゴールを再開した場合に適用する予算の変更です。有限の許可量なら、使い切った上限を `tokensUsed + grant` へ進めます。有限でない値で上限を無効にする場合は、上限を消去します。まだ使い切っていない上限は維持し、上限なしのゴールは上限なしのままです。予算は作成時に設定し、後から初めて付けることはありません。
 */
function rearmedTokenBudget(
  current: GoalRecord,
  grant: number | undefined,
): Partial<GoalRecord> {
  if (grant === undefined || !isGoalTokenBudgetSpent(current)) {
    return {};
  }
  // A new window gets its own wind-down: the marker belongs to the old one.
  //
  // 日本語
  // 新しい予算区間には独自の終了前の引き継ぎがあります。記録済みの印は以前の区間に属します。
  return Number.isFinite(grant)
    ? { tokenBudget: current.tokensUsed + grant, windDownTurnId: undefined }
    : { tokenBudget: undefined, windDownTurnId: undefined };
}

/** `rearmedTokenBudget` for the turn ceiling, measured in finished turns. （完了したターン数で測る上限に、`rearmedTokenBudget` と同じ方法を適用します。） */
function rearmedTurnBudget(
  current: GoalRecord,
  grant: number | undefined,
): Partial<GoalRecord> {
  if (grant === undefined || !isGoalTurnBudgetSpent(current)) {
    return {};
  }
  return Number.isFinite(grant)
    ? { turnBudget: current.turnCount + grant, windDownTurnId: undefined }
    : { turnBudget: undefined, windDownTurnId: undefined };
}

/**
 * `rearmedTokenBudget` for the active-time ceiling.
 *
 * Measured against the same elapsed figure `transitionGoal` is about to
 * commit as `activeTimeMs`, so the new window starts where the old one
 * stopped rather than at a clock the record never held.
 *
 * 日本語
 * 作業時間の上限に、`rearmedTokenBudget` と同じ方法を適用します。
 * `transitionGoal` が `activeTimeMs` として確定しようとする経過時間を基準にします。これによりレコードが保持しない時計の値ではなく、以前の区間の停止位置から始めます。
 */
function rearmedActiveTimeBudget(
  current: GoalRecord,
  now: number,
  grant: number | undefined,
): Partial<GoalRecord> {
  const elapsed = elapsedActiveTime(current, now);
  if (grant === undefined || !isGoalActiveTimeBudgetSpent(current, elapsed)) {
    return {};
  }
  return Number.isFinite(grant)
    ? { activeTimeBudgetMs: elapsed + grant, windDownTurnId: undefined }
    : { activeTimeBudgetMs: undefined, windDownTurnId: undefined };
}

/**
 * Every ceiling the transition re-arms. Each budget is independent: a spent
 * one moves forward, an unspent one is left exactly as it was, so a resume
 * granted for one bound cannot silently widen another.
 *
 * 日本語
 * 状態遷移が設定し直すすべての上限です。各予算は独立しており、使い切った上限を先へ進め、残っている上限はそのままにします。1つの制限のために再開しても、別の予算まで気付かれず広がることはありません。
 */
function rearmedBudgets(
  current: GoalRecord,
  now: number,
  grants: GoalBudgetGrants,
): Partial<GoalRecord> {
  return {
    ...rearmedTokenBudget(current, grants.tokenBudgetGrant),
    ...rearmedTurnBudget(current, grants.turnBudgetGrant),
    ...rearmedActiveTimeBudget(current, now, grants.activeTimeBudgetGrantMs),
  };
}

function transitionGoal(
  goal: GoalRecord,
  now: number,
  changes: Partial<GoalRecord>,
): GoalRecord {
  const transitioned = {
    ...goal,
    ...changes,
    activeTimeMs: elapsedActiveTime(goal, now),
    updatedAt: now,
  };
  if ('tokenBudget' in changes && changes.tokenBudget === undefined) {
    delete transitioned.tokenBudget;
  }
  if ('turnBudget' in changes && changes.turnBudget === undefined) {
    delete transitioned.turnBudget;
  }
  if (
    'activeTimeBudgetMs' in changes &&
    changes.activeTimeBudgetMs === undefined
  ) {
    delete transitioned.activeTimeBudgetMs;
  }
  if ('windDownTurnId' in changes && changes.windDownTurnId === undefined) {
    delete transitioned.windDownTurnId;
  }
  if ('noProgressTurns' in changes && changes.noProgressTurns === undefined) {
    delete transitioned.noProgressTurns;
  }
  return transitioned;
}

function snapshotOf(goal: GoalRecord | null): GoalSnapshotV2 {
  return { v: GOAL_STATE_VERSION, goal, activity: 'idle' };
}

function copyCursor(cursor: TranscriptCursor): TranscriptCursor {
  return { recordId: cursor.recordId };
}

function parseObjectiveRequest(
  action: 'create',
  objective: string,
): GoalControlRequest | undefined {
  const normalized = objective.trim();
  return normalized ? { action, objective: normalized } : undefined;
}

function parseObjectiveVersionedRequest(
  action: 'replace' | 'edit',
  objective: string,
  expectedGoalId: string,
  expectedRevision: number,
): GoalControlRequest | undefined {
  const normalized = objective.trim();
  return normalized
    ? { action, objective: normalized, expectedGoalId, expectedRevision }
    : undefined;
}

function parseGoalRecord(value: unknown): GoalRecord | undefined {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'goalId',
      'revision',
      'objective',
      'status',
      'evidenceCursor',
      'turnCount',
      'activeTimeMs',
      'tokensUsed',
      'tokenBudget',
      'turnBudget',
      'activeTimeBudgetMs',
      'windDownTurnId',
      'createdAt',
      'updatedAt',
      ...LEGACY_GOAL_RECORD_KEYS,
      'noProgressTurns',
      'lastReason',
      'limitKind',
    ]) ||
    typeof value['goalId'] !== 'string' ||
    !value['goalId'] ||
    !isNonNegativeInteger(value['revision']) ||
    value['revision'] === 0 ||
    typeof value['objective'] !== 'string' ||
    !value['objective'].trim() ||
    !isGoalStatus(value['status']) ||
    !isTranscriptCursor(value['evidenceCursor']) ||
    !isNonNegativeInteger(value['turnCount']) ||
    !isNonNegativeNumber(value['activeTimeMs']) ||
    (value['tokensUsed'] !== undefined &&
      !isNonNegativeNumber(value['tokensUsed'])) ||
    (value['tokenBudget'] !== undefined &&
      !isNonNegativeNumber(value['tokenBudget'])) ||
    (value['turnBudget'] !== undefined &&
      !isNonNegativeInteger(value['turnBudget'])) ||
    (value['activeTimeBudgetMs'] !== undefined &&
      !isNonNegativeNumber(value['activeTimeBudgetMs'])) ||
    (value['windDownTurnId'] !== undefined &&
      (typeof value['windDownTurnId'] !== 'string' ||
        !value['windDownTurnId'])) ||
    !isFiniteNumber(value['createdAt']) ||
    !isFiniteNumber(value['updatedAt']) ||
    (value['noProgressTurns'] !== undefined &&
      !isNonNegativeInteger(value['noProgressTurns'])) ||
    (value['lastReason'] !== undefined &&
      typeof value['lastReason'] !== 'string') ||
    (value['limitKind'] !== undefined &&
      (!isGoalLimitKind(value['limitKind']) ||
        value['status'] !== 'usage_limited'))
  ) {
    return undefined;
  }
  return {
    goalId: value['goalId'],
    revision: value['revision'],
    objective: value['objective'],
    status: value['status'],
    evidenceCursor: copyCursor(value['evidenceCursor']),
    turnCount: value['turnCount'],
    activeTimeMs: value['activeTimeMs'],
    // Goals persisted before `tokensUsed` existed carry no spend to restore.
    //
    // 日本語
    // `tokensUsed` の導入前に保存したゴールには、復元する消費量がありません。
    tokensUsed: value['tokensUsed'] ?? 0,
    // And no budget: a Goal from before budgets existed stays unbounded.
    //
    // 日本語
    // 予算もありません。予算導入前のゴールは上限なしのままです。
    ...(value['tokenBudget'] === undefined
      ? {}
      : { tokenBudget: value['tokenBudget'] }),
    ...(value['turnBudget'] === undefined
      ? {}
      : { turnBudget: value['turnBudget'] }),
    ...(value['activeTimeBudgetMs'] === undefined
      ? {}
      : { activeTimeBudgetMs: value['activeTimeBudgetMs'] }),
    ...(value['windDownTurnId'] === undefined
      ? {}
      : { windDownTurnId: value['windDownTurnId'] }),
    createdAt: value['createdAt'],
    updatedAt: value['updatedAt'],
    ...(value['noProgressTurns']
      ? { noProgressTurns: value['noProgressTurns'] }
      : {}),
    ...(value['lastReason'] === undefined
      ? {}
      : { lastReason: value['lastReason'] }),
    ...(value['limitKind'] === undefined
      ? {}
      : { limitKind: value['limitKind'] }),
  };
}

function isExpectedVersion(value: Record<string, unknown>): value is Record<
  string,
  unknown
> & {
  expectedGoalId: string;
  expectedRevision: number;
} {
  return (
    typeof value['expectedGoalId'] === 'string' &&
    value['expectedGoalId'].length > 0 &&
    isNonNegativeInteger(value['expectedRevision']) &&
    value['expectedRevision'] > 0
  );
}

function isTranscriptCursor(value: unknown): value is TranscriptCursor {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['recordId']) &&
    (typeof value['recordId'] === 'string' || value['recordId'] === null)
  );
}

function isGoalStatus(value: unknown): value is GoalStatus {
  return (
    value === 'active' ||
    value === 'paused' ||
    value === 'blocked' ||
    value === 'usage_limited' ||
    value === 'complete'
  );
}

function isGoalActivity(value: unknown): value is GoalSnapshotV2['activity'] {
  return value === 'idle' || value === 'running' || value === 'verifying';
}

function isGoalStateCause(value: unknown): value is GoalStateCause {
  return (
    value === 'create' ||
    value === 'replace' ||
    value === 'edit' ||
    value === 'pause' ||
    value === 'resume' ||
    value === 'turn_finished' ||
    value === 'checkpoint' ||
    value === 'verifier_accept' ||
    value === 'verifier_reject' ||
    value === 'complete' ||
    value === 'blocked' ||
    value === 'usage_limited' ||
    value === 'clear' ||
    value === 'migrated'
  );
}

function isBlockedAudit(
  value: unknown,
): value is GoalStateRecordPayloadV2['blockedAudit'] {
  return (
    value === undefined ||
    (isRecord(value) &&
      hasOnlyKeys(value, ['fingerprint', 'count', 'turnIds']) &&
      typeof value['fingerprint'] === 'string' &&
      value['fingerprint'].length > 0 &&
      isNonNegativeInteger(value['count']) &&
      value['count'] > 0 &&
      value['count'] <= MAX_BLOCKED_AUDIT_COUNT &&
      Array.isArray(value['turnIds']) &&
      value['turnIds'].length === value['count'] &&
      value['turnIds'].every(
        (turnId) => typeof turnId === 'string' && turnId.length > 0,
      ))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function assertNever(value: never, snapshot: GoalSnapshotV2): never {
  throw new GoalInvalidTransitionError(
    `Unsupported Goal control action: ${String(value)}`,
    snapshot,
  );
}
