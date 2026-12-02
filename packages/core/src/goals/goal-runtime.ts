/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  buildGoalVerifierEvidenceWindow,
  VERIFIER_EVIDENCE_WINDOW_MIN_BYTES,
  type GoalEvidenceRecord,
  type GoalVerifierEvidenceWindow,
} from './goal-evidence.js';
import {
  GOAL_DEFAULT_TOKEN_BUDGET,
  GOAL_NO_PROGRESS_TURN_LIMIT,
  GOAL_PAUSE_REASON_NO_PROGRESS,
  goalPauseReasonForVerifierFailure,
  GOAL_STATE_VERSION,
  goalActiveTimeBudgetReason,
  goalTokenBudgetReason,
  goalTurnBudgetReason,
  isGoalActiveTimeBudgetSpent,
  isGoalTokenBudgetSpent,
  isGoalTurnBudgetSpent,
  isRepeatedBlockerProposal,
  type GoalBroadcastMeta,
  type GoalControlRequest,
  type GoalLimitKind,
  type GoalSnapshotV2,
  type GoalStateCause,
  type GoalStateRecordPayloadV2,
  type GoalStateResponse,
  type GoalTerminalProposal,
  type GoalTurnPermit,
  type TranscriptCursor,
  validateGoalProposalReason,
} from './goal-protocol.js';
import {
  elapsedActiveTime,
  GoalInvalidTransitionError,
  reduceGoalControl,
  reduceGoalSpend,
  reduceGoalTurnFinished,
} from './goal-reducer.js';
import {
  GOAL_VERIFIER_ENVELOPE_TOO_LARGE_REASON,
  GOAL_VERIFIER_REQUEST_BYTE_LIMIT,
  measureGoalVerifierEnvelopeBytes,
  type GoalVerificationResult,
  type GoalVerifier,
  type GoalVerifierInput,
} from './goal-verifier.js';
import {
  recoverGoalFromRecords,
  type GoalRecoveryRecord,
} from './goal-persistence.js';
import type {
  GoalContinuationTurn,
  GoalContinuationUsage,
} from './goal-continuation-prompt.js';

export const GOAL_RUNTIME_DISPOSED_MESSAGE = 'Goal runtime has been disposed';
export const STALE_GOAL_TURN_MESSAGE = 'Goal turn permit is no longer valid';

export interface GoalJournal {
  getTranscriptCursor(): TranscriptCursor;
  recordGoalState(
    recordUuid: string,
    payload: GoalStateRecordPayloadV2,
  ): Promise<unknown>;
}

export interface CreateGoalRuntimeOptions {
  journal: GoalJournal;
  evidenceSource?: GoalEvidenceSource;
  verifier?: GoalVerifier;
  ledger?: GoalTurnLedger;
  /**
   * The autonomous spend window one user action (create, edit of a spent
   * Goal, or resume of a Goal whose ceiling is spent) arms, in `tokensUsed`
   * tokens. Defaults to `GOAL_DEFAULT_TOKEN_BUDGET`; tests shrink it to
   * make the bound reachable. A non-finite grant (`Infinity`) opts out:
   * Goals are then created unbounded, exactly like Goals persisted before
   * budgets existed.
   *
   * 日本語
   * ユーザーの1操作で設定する、`tokensUsed` 単位の自律実行の予算です。作成のほか、上限を使い切ったゴールの編集や再開も該当します。既定は `GOAL_DEFAULT_TOKEN_BUDGET` で、テストでは上限に届くよう小さくします。`Infinity` など有限でない値で無効にすると、予算導入前に保存したゴールと同じく、上限なしで作成します。
   */
  tokenBudgetGrant?: number;
  /**
   * The autonomous turn window one user action arms, in finished Goal turns.
   * Defaults to unbounded: a turn budget is a cadence the user asks for, not
   * a guard every Goal needs.
   *
   * 日本語
   * ユーザーの1操作で設定する、自律実行のターン数の予算です。完了したターンを数えます。ターン予算はユーザーが指定する進行の区切りであり、すべてのゴールで必要な上限ではないため、既定では設定しません。
   */
  turnBudgetGrant?: number;
  /**
   * The autonomous active-time window one user action arms, in milliseconds.
   * Defaults to unbounded, for the same reason as `turnBudgetGrant`.
   *
   * 日本語
   * ユーザーの1操作で設定する、自律実行の作業時間予算です。ミリ秒で数えます。`turnBudgetGrant` と同じ理由で、既定では上限を設けません。
   */
  activeTimeBudgetGrantMs?: number;
}

/**
 * What a finished Goal turn spent and what it produced.
 *
 * Scoped to the turn rather than to the session: the ledger is fed by the
 * records the turn itself produced, so an interleaved user turn or a resumed
 * session's replayed history is never attributed to a Goal.
 *
 * 日本語
 * 完了したゴールターンの消費量と、そのターンが生んだ結果です。
 * 計測の範囲はセッション全体ではなくターンであり、記録にはそのターン自体が生成したレコードだけが入ります。途中に入ったユーザーターンや、セッション再開時に再生した履歴はゴールの計測に含めません。
 */
export interface GoalTurnLedger {
  /** Tokens billed to `turnId`, consumed so a turn is counted once. （`turnId` に計上したトークンです。取り出した値は消費済みとして、1ターンを一度だけ数えます。） */
  takeGoalTurnTokens(turnId: string): number;
  /**
   * Evidence-bearing tool results `turnId` recorded, consumed the same way.
   *
   * Optional: a ledger that cannot answer leaves the no-progress bound
   * switched off for the whole session rather than reporting every turn as
   * idle. "Nothing measured" is not "nothing happened".
   *
   * 日本語
   * `turnId` が記録した、証拠となるツール結果です。トークンと同様に取り出して消費します。
   * 任意の機能です。記録側が値を返せない場合は、毎ターンを進捗なしと報告せず、セッション全体で進捗なしの上限を無効にします。「未計測」は「何も起きなかった」とは意味が異なります。
   */
  takeGoalTurnToolResults?(turnId: string): number;
}

export interface GoalEvidenceSource {
  flush(): Promise<void>;
  readActiveTranscriptChain(): Promise<readonly GoalEvidenceRecord[]>;
}

export class GoalPersistenceUnavailableError extends Error {
  constructor(
    message = 'Goal persistence is unavailable for this session',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'GoalPersistenceUnavailableError';
  }
}

export interface GoalTurnHost {
  startGoalTurn(
    input: { permit: GoalTurnPermit } & GoalContinuationTurn,
  ): Promise<void>;
  preemptGoalTurn(reason: string): void;
}

export interface GoalProposalReceipt {
  recorded: boolean;
  readyForVerification: boolean;
}

export interface GoalWorkerView {
  goalId: string;
  revision: number;
  objective: string;
  evidenceCursor: TranscriptCursor;
  verifierFeedback?: string;
}

export interface GoalPendingProposal {
  permit: GoalTurnPermit;
  proposal: GoalTerminalProposal;
}

export interface GoalRuntime {
  getSnapshot(): GoalSnapshotV2;
  getSnapshotForPermit?(permit: GoalTurnPermit): GoalSnapshotV2;
  /**
   * The cause the last successful {@link restore} broadcast, or undefined if
   * nothing was recovered. Lets a subscriber that attached after restore —
   * the ACP resume path always does — republish the recovered state with the
   * cause the broadcast carried.
   *
   * 日本語
   * 最後に成功した {@link restore} が配信した原因です。復元した内容がなければ undefined です。復元後に購読を開始した処理が、配信時の原因を付けて復元済みの状態を再配信できます。ACP の再開経路では常に復元後に購読します。
   */
  getRecoveryCause?(): GoalStateCause | undefined;
  /**
   * `meta.replayed` is set on the one broadcast `restore()` makes to
   * republish recovered state; every other broadcast passes no `meta`.
   *
   * 日本語
   * 復元済みの状態を再配信する `restore()` の1回のイベントだけで `meta.replayed` を設定します。他の配信では `meta` を渡しません。
   */
  subscribe(
    listener: (
      snapshot: GoalSnapshotV2,
      cause?: GoalStateCause,
      meta?: GoalBroadcastMeta,
    ) => void,
  ): () => void;
  restore(records: readonly GoalRecoveryRecord[]): Promise<void>;
  prepareRestore(records: readonly GoalRecoveryRecord[]): Promise<void>;
  getPreparedRestore(): Promise<void>;
  activateRestoredWork(): Promise<void>;
  dispatch(
    request: GoalControlRequest,
    options?: { refuseIfActive?: boolean },
  ): Promise<GoalStateResponse>;
  bindHost(host: GoalTurnHost): () => void;
  beginTurn(turnKey: string): GoalTurnPermit | undefined;
  releaseTurn(
    turnKey: string,
    options?: { requeue?: boolean },
  ): Promise<boolean>;
  /**
   * Confirms the turn's prompt reached the model.
   *
   * Every host resolves `startGoalTurn` at enqueue time, before the model
   * sees the prompt, so acceptance is not delivery. A continuation dropped
   * after this call keeps its announcement; one dropped before it leaves
   * its notice owed to the replacement continuation.
   *
   * 日本語
   * ターンのプロンプトがモデルに届いたことを確認します。
   * どのホストでも、モデルがプロンプトを受け取る前に、待ち行列へ入れた時点で `startGoalTurn` が完了します。受付と配信は別です。この呼び出しの後で継続ターンを取り消しても、通知は届けた扱いになります。その前で取り消した場合は、代わりの継続ターンで通知が必要なままです。
   */
  markTurnDelivered(turnKey: string): void;
  permitForTurn(turnKey: string): GoalTurnPermit | undefined;
  getVerifierFeedback(permit: GoalTurnPermit): string | undefined;
  finishTurn(
    permit: GoalTurnPermit,
    settlement?: { interruptedForUserInput: boolean },
  ): Promise<void>;
  getGoalForWorker(permit: GoalTurnPermit): Promise<GoalWorkerView>;
  recordTerminalProposal(
    permit: GoalTurnPermit,
    proposal: GoalTerminalProposal,
  ): GoalProposalReceipt;
  takePendingTerminalProposal(): GoalPendingProposal | undefined;
  dispose(): void;
}

function normalizeRecoveredBlockedAudit(
  audit: NonNullable<GoalStateRecordPayloadV2['blockedAudit']>,
): NonNullable<GoalStateRecordPayloadV2['blockedAudit']> {
  return {
    ...structuredClone(audit),
    fingerprint: audit.fingerprint.startsWith('\n')
      ? `repeated${audit.fingerprint}`
      : audit.fingerprint,
  };
}

export function createGoalRuntime(
  options: CreateGoalRuntimeOptions,
): GoalRuntime & {
  getSnapshotForPermit(permit: GoalTurnPermit): GoalSnapshotV2;
} {
  if (Boolean(options.evidenceSource) !== Boolean(options.verifier)) {
    throw new Error(
      'Goal evidence source and verifier must be configured together',
    );
  }

  let snapshot: GoalSnapshotV2 = {
    v: GOAL_STATE_VERSION,
    goal: null,
    activity: 'idle',
  };
  const listeners = new Set<
    (
      value: GoalSnapshotV2,
      cause?: GoalStateCause,
      meta?: GoalBroadcastMeta,
    ) => void
  >();
  let dispatchTail = Promise.resolve();
  let host: GoalTurnHost | undefined;
  let currentPermit: GoalTurnPermit | undefined;
  let currentPermitHost: GoalTurnHost | undefined;
  let currentTurnKey: string | undefined;
  let queuedTurnKey: string | undefined;
  let continuationQueued = false;
  /**
   * The objective text the model last received in a continuation prompt.
   *
   * Committed when a continuation is delivered (`markTurnDelivered`) or finishes,
   * not when it is merely accepted: every host resolves `startGoalTurn` at
   * enqueue time, and a turn dropped before the model sees it must leave
   * its notice owed to the replacement. Keyed on content rather than the
   * (goalId, revision) pair because an edit that bumps the revision without
   * changing the text hands the model nothing new. Only continuations
   * count: a user turn carries the user's own text, not the objective, so
   * it neither announces nor stales one. Held in memory rather than on the
   * record because the consequence of losing it across a restart is one
   * missing prompt line -- the objective itself still travels in the data
   * block on every turn, and `get_goal` stays authoritative.
   *
   * 日本語
   * モデルが継続プロンプトで最後に受け取った目的のテキストです。
   * ホストは待ち行列に追加した時点で `startGoalTurn` を完了するため、受理しただけでは確定せず、継続ターンがモデルに届いた（`markTurnDelivered`）か、完了した時点で確定します。モデルが見る前に取り消したターンの通知は、代わりのターンに持ち越します。目的を編集してリビジョンだけが増えても新しいテキストは届かないため、(goalId, revision) ではなく本文で追跡します。ユーザーターンが運ぶのは本人のテキストなので、目的を通知した扱いにも、通知を古くした扱いにもなりません。対象は継続ターンだけです。再起動で失うのはプロンプトの通知1行だけなので、レコードではなくメモリに保持します。目的自体は毎ターンのデータブロックにあり、`get_goal` が正式な情報を返します。
   */
  let announcedObjective: string | undefined;
  /**
   * The announcement the in-flight continuation carries, committed or
   * discarded as a whole when the turn settles: delivered turns commit it,
   * released or invalidated undelivered turns discard it.
   *
   * 日本語
   * 実行中の継続ターンが含む通知です。ターンの確定時に全体を確定するか破棄します。モデルへ届いた場合は確定し、届かずに解放されたり無効になったりした場合は破棄します。
   */
  let currentTurnAnnouncement: string | undefined;
  let currentTurnDelivered = false;
  let currentProposal:
    | {
        proposal: GoalTerminalProposal;
        readyForVerification: boolean;
        blockedAuditCandidate?: {
          fingerprint: string;
          count: number;
          turnIds: string[];
        };
      }
    | undefined;
  let pendingProposal: GoalPendingProposal | undefined;
  let verificationAttempt:
    | {
        permit: GoalTurnPermit;
        proposal: GoalTerminalProposal;
        goal: NonNullable<GoalSnapshotV2['goal']>;
        controller: AbortController;
      }
    | undefined;
  let blockedAudit: GoalStateRecordPayloadV2['blockedAudit'];
  let nextVerifierFeedback: string | undefined;
  let currentTurnFeedback: string | undefined;
  let restored = false;
  let restoreActivationPending = false;
  /**
   * The permit turn of the wind-down continuation now in flight, if any.
   * In memory only: a wind-down the host dropped undelivered must be minted
   * again, and only a wind-down turn that finishes delivered stamps the
   * record; one finished under someone else's text leaves the hand-off owed.
   *
   * 日本語
   * 処理中の終了前の引き継ぎターンがあれば、その実行許可のターンです。メモリだけに保持します。ホストがモデルに届けず取り消した場合は引き継ぎをもう一度発行し、モデルに届いて完了した場合だけレコードに印を付けます。別の人のテキストで完了した場合は、引き継ぎが必要なままです。
   */
  let windDownTurnId: string | undefined;
  let restorePreparation: Promise<void> | undefined;
  let restoreActivation: Promise<void> | undefined;
  let preparedRestoreCause: GoalStateCause | undefined;
  let preparedRestoreHasSnapshot = false;
  let disposed = false;
  let recoveryError: Error | undefined;
  /**
   * The cause `restore()` broadcast. Retained because that broadcast can fire
   * before anything has subscribed — the ACP resume path constructs its
   * Session well after the Config constructor kicks restore off — and the
   * `migrated -> paused` projection is only correct if the client sees the
   * cause, not just the snapshot.
   *
   * 日本語
   * `restore()` が配信した原因です。購読が始まる前に配信する場合があるため保持します。ACP の再開経路は Config のコンストラクターが復元を開始した後に Session を構築します。`migrated -> paused` が正しく変換されるには、スナップショットに加えて原因もクライアントが読む必要があります。
   */
  let recoveryCause: GoalStateCause | undefined;
  type VerificationAttempt = NonNullable<typeof verificationAttempt>;
  /**
   * The finishing turn's spend, or zero when nothing can answer.
   *
   * Goal accounting is bookkeeping: a ledger that is absent or that throws
   * costs the Goal its spend figure for this turn, never the turn itself.
   *
   * 日本語
   * 完了するターンの消費量です。取得できなければゼロです。
   * ゴールの消費量の集計は記録のために行います。記録がないか取得時に例外が出た場合も、そのターンの消費量が分からなくなるだけで、ターン自体は失いません。
   */
  const takeTurnTokens = (turnId: string): number => {
    if (!options.ledger) return 0;
    try {
      const tokens = options.ledger.takeGoalTurnTokens(turnId);
      return Number.isFinite(tokens) ? Math.max(0, tokens) : 0;
    } catch {
      return 0;
    }
  };

  /**
   * The finishing turn's evidence-bearing tool results, or `undefined` when
   * nothing can answer.
   *
   * `undefined` is load-bearing here in a way the spend's zero is not: it
   * switches the no-progress bound off instead of asserting that the turn
   * produced nothing. A ledger that throws says the same thing, and so does
   * one that answers with something that is not a count: reading `NaN` as
   * zero would spend one of the three turns on a measurement that never
   * happened.
   *
   * 日本語
   * 完了するターンの証拠となるツール結果の件数です。取得できなければ `undefined` です。
   * 消費量におけるゼロとは異なり、ここでの `undefined` は重要です。ターンが何も生成しなかったと判定せず、進捗なしの上限を無効にします。件数の取得で例外が出た場合も、件数ではない値を返した場合も同じです。`NaN` をゼロとして扱うと、計測できていないのに3回のうち1回を消費します。
   */
  const takeTurnToolResults = (turnId: string): number | undefined => {
    const take = options.ledger?.takeGoalTurnToolResults;
    if (!take) return undefined;
    try {
      const results = take.call(options.ledger, turnId);
      return Number.isFinite(results)
        ? Math.max(0, Math.floor(results))
        : undefined;
    } catch {
      return undefined;
    }
  };

  const tokenBudgetGrant =
    options.tokenBudgetGrant ?? GOAL_DEFAULT_TOKEN_BUDGET;
  const turnBudgetGrant = options.turnBudgetGrant ?? Number.POSITIVE_INFINITY;
  const activeTimeBudgetGrantMs =
    options.activeTimeBudgetGrantMs ?? Number.POSITIVE_INFINITY;

  /**
   * The budget this Goal has spent, if any, and the stop it earns.
   *
   * One reader for every ceiling, so the continuation gate, the settle and
   * the no-progress bound cannot disagree about whether a Goal is out of
   * allowance. Ordered token, turns, time: when a turn crosses more than one
   * ceiling at once the Goal stops with a single reason, and the token budget
   * is the one that is armed by default and so the one a user is likeliest to
   * be asking about.
   *
   * 日本語
   * ゴールが使い切った予算があれば、その予算と対応する停止理由を返します。
   * すべての上限を一か所で確認するため、継続の判定、終了時の確定、進捗なしの判定で、許可量を使い切ったかどうかが食い違いません。優先順はトークン、ターン数、時間です。同じターンで複数の上限に達しても、停止理由は1つです。トークン予算は既定で設定されるため、ユーザーが最も確認しやすい理由として優先します。
   */
  const spentBudget = (
    goal: NonNullable<GoalSnapshotV2['goal']>,
    now: number,
  ): { kind: GoalLimitKind; reason: string } | undefined => {
    if (isGoalTokenBudgetSpent(goal)) {
      return {
        kind: 'token_budget',
        reason: goalTokenBudgetReason(goal.tokenBudget),
      };
    }
    if (isGoalTurnBudgetSpent(goal)) {
      return {
        kind: 'turn_budget',
        reason: goalTurnBudgetReason(goal.turnBudget),
      };
    }
    const elapsed = elapsedActiveTime(goal, now);
    if (isGoalActiveTimeBudgetSpent(goal, elapsed)) {
      return {
        kind: 'time_budget',
        reason: goalActiveTimeBudgetReason(goal.activeTimeBudgetMs),
      };
    }
    return undefined;
  };

  /**
   * The snapshot a runtime-driven stop settles on, built once so the
   * journalled record and the in-memory state cannot drift, and shared by
   * every stop class so the settled shape is maintained in one place.
   *
   * 日本語
   * ランタイムが停止するときに確定するスナップショットです。履歴へ書いたレコードとメモリ上の状態が食い違わないよう一度だけ組み立て、すべての停止処理で共用し、確定時の形式を一か所で管理します。
   */
  const settledSnapshot = (
    goal: NonNullable<GoalSnapshotV2['goal']>,
    status: 'paused' | 'usage_limited',
    reason: string,
    limitKind?: GoalLimitKind,
  ): GoalSnapshotV2 => {
    const now = Date.now();
    return {
      v: GOAL_STATE_VERSION,
      goal: {
        ...goal,
        status,
        activeTimeMs: elapsedActiveTime(goal, now),
        updatedAt: now,
        lastReason: reason,
        ...(limitKind === undefined ? {} : { limitKind }),
      },
      activity: 'idle',
    };
  };

  /**
   * The shared `usage_limited` settle: every stop builds the same limited
   * snapshot, journals it, then commits it in memory and broadcasts. Each
   * settling site keeps its own re-entry guard and flag resets around this.
   *
   * 日本語
   * 共通の `usage_limited` 確定処理です。各停止処理は同じ制限状態のスナップショットを作って履歴に書き、メモリ上の状態として確定し、配信します。各呼び出し箇所で再入防止とフラグのリセットを行います。
   */
  const usageLimitedSnapshot = (
    goal: NonNullable<GoalSnapshotV2['goal']>,
    reason: string,
    limitKind?: GoalLimitKind,
  ): GoalSnapshotV2 =>
    settledSnapshot(goal, 'usage_limited', reason, limitKind);

  const journalUsageLimitedSettle = async (
    goal: NonNullable<GoalSnapshotV2['goal']>,
    reason: string,
    limitKind?: GoalLimitKind,
  ): Promise<GoalSnapshotV2> => {
    const limitedSnapshot = usageLimitedSnapshot(goal, reason, limitKind);
    await options.journal.recordGoalState(randomUUID(), {
      v: GOAL_STATE_VERSION,
      cause: 'usage_limited',
      snapshot: limitedSnapshot,
    });
    return limitedSnapshot;
  };

  /**
   * The paused snapshot the no-progress bound stops on.
   *
   * A pause rather than a `usage_limited` stop: nothing was spent and no
   * limit was reached, the Goal simply stopped producing anything to judge.
   * Resuming is the whole remedy, and `/goal resume` is what a pause invites.
   *
   * 日本語
   * 進捗なしの上限に達して停止する場合の、一時停止状態のスナップショットです。
   * 許可量を使い切ったり予算の上限に達したりしたわけではなく、ゴールが判定対象を出さなくなったため、`usage_limited` ではなく一時停止にします。対処は再開であり、一時停止では `/goal resume` を案内します。
   */
  const noProgressPausedSnapshot = (
    goal: NonNullable<GoalSnapshotV2['goal']>,
  ): GoalSnapshotV2 =>
    settledSnapshot(goal, 'paused', GOAL_PAUSE_REASON_NO_PROGRESS);

  const commitUsageLimitedSettle = (limitedSnapshot: GoalSnapshotV2): void => {
    continuationQueued = false;
    currentTurnFeedback = undefined;
    snapshot = structuredClone(limitedSnapshot);
    broadcast('usage_limited');
  };

  /**
   * Settle a spent budget instead of minting a continuation.
   *
   * Runs from `queueContinuation`, the single point every autonomous
   * continuation passes through, so one gate bounds every continuation loop
   * at once -- turn cadence, verifier-rejection retries,
   * and families not yet discovered. User-driven turns never pass through
   * here and are never blocked by the budget.
   *
   * 日本語
   * 継続ターンを発行せず、予算を使い切った状態を確定します。
   * すべての自律継続が通る `queueContinuation` から実行します。通常のターン進行、検証者の拒否後の再試行、まだ把握していない種類の継続を、同じ判定で制限します。ユーザーが進めるターンはここを通らず、予算で拒否しません。
   */
  const stopForSpentBudget = () => {
    void enqueue(async () => {
      const goal = snapshot.goal;
      const spent = goal ? spentBudget(goal, Date.now()) : undefined;
      if (
        !goal ||
        goal.status !== 'active' ||
        !spent ||
        currentPermit ||
        pendingProposal ||
        verificationAttempt
      ) {
        return;
      }
      const { kind, reason } = spent;
      let limitedSnapshot: GoalSnapshotV2;
      try {
        limitedSnapshot = await journalUsageLimitedSettle(goal, reason, kind);
      } catch {
        // A lost settle write must not strand an "active" Goal the gate will
        // never continue: the window is spent either way, so show the stop
        // and let the user's next action surface the persistence loss.
        //
        // 日本語
        // 確定の書き込みに失敗しても、継続の判定が先へ進めないゴールを
        // 「進行中」の状態で取り残してはいけません。書き込みの成否にかかわらず予算は使い切ったため、
        // 停止を示し、永続化の失敗は次のユーザー操作で伝えます。
        limitedSnapshot = usageLimitedSnapshot(goal, reason, kind);
      }
      if (
        snapshot.goal?.goalId !== goal.goalId ||
        snapshot.goal.revision !== goal.revision ||
        snapshot.goal.status !== 'active' ||
        currentPermit
      ) {
        return;
      }
      commitUsageLimitedSettle(limitedSnapshot);
    }).catch(() => undefined);
  };

  const assertAvailable = () => {
    if (disposed) throw new Error(GOAL_RUNTIME_DISPOSED_MESSAGE);
  };

  const assertOperational = () => {
    assertAvailable();
    if (recoveryError) throw recoveryError;
  };

  const getSnapshot = (): GoalSnapshotV2 => structuredClone(snapshot);

  const broadcast = (cause?: GoalStateCause, meta?: GoalBroadcastMeta) => {
    for (const listener of listeners) {
      try {
        listener(getSnapshot(), cause, meta);
      } catch {
        // Subscribers cannot roll back a committed runtime transition.
        //
        // 日本語
        // 購読側は、確定したランタイムの状態遷移を取り消せません。
      }
    }
  };

  const preemptHost = (reason: string, target = host) => {
    try {
      target?.preemptGoalTurn(reason);
    } catch {
      // The lifecycle is already committed before host preemption begins.
      //
      // 日本語
      // ホストによる割り込みが始まる前に、ライフサイクルの状態は確定しています。
    }
  };

  /**
   * Settles the in-flight continuation's announcement: delivered turns
   * commit it (the model holds that objective now), anything else discards
   * it so a later continuation re-derives the notice it carried.
   *
   * 日本語
   * 実行中の継続ターンの通知を確定する処理です。モデルに届いた場合は、モデルがその目的を知ったので確定します。それ以外は破棄し、後の継続ターンで通知を改めて求めます。
   */
  const settleCurrentTurnAnnouncement = (delivered: boolean) => {
    if (delivered && currentTurnAnnouncement !== undefined) {
      announcedObjective = currentTurnAnnouncement;
    }
    currentTurnAnnouncement = undefined;
    currentTurnDelivered = false;
  };

  const flushContinuation = (cause?: GoalStateCause, windDown = false) => {
    if (
      !continuationQueued ||
      !host ||
      currentPermit ||
      pendingProposal ||
      verificationAttempt ||
      snapshot.activity !== 'idle' ||
      snapshot.goal?.status !== 'active'
    ) {
      return;
    }
    continuationQueued = false;
    const scheduledHost = host;
    const continuationContext = snapshot.goal.objective;
    // Read here, before the broadcast below hands listeners a snapshot they
    // may act on: these figures describe the turn being scheduled.
    //
    // 日本語
    // 下の配信がリスナーにスナップショットを渡し、リスナーがそれに応じて動く前に、
    // ここで数値を読みます。数値はこれから設定するターンを説明するためです。
    const usage: GoalContinuationUsage = {
      tokensUsed: snapshot.goal.tokensUsed,
      ...(snapshot.goal.tokenBudget === undefined
        ? {}
        : { tokenBudget: snapshot.goal.tokenBudget }),
      turnCount: snapshot.goal.turnCount,
      ...(snapshot.goal.turnBudget === undefined
        ? {}
        : { turnBudget: snapshot.goal.turnBudget }),
      // Elapsed rather than committed: an active Goal's clock is running, and
      // the figure only ships alongside the ceiling it is measured against.
      //
      // 日本語
      // すでに確定した値ではなく、経過値を使います。進行中のゴールでは時計が動いており、
      // 比較の基準になる上限がある場合だけ数値を送ります。
      ...(snapshot.goal.activeTimeBudgetMs === undefined
        ? {}
        : {
            activeTimeMs: elapsedActiveTime(snapshot.goal, Date.now()),
            activeTimeBudgetMs: snapshot.goal.activeTimeBudgetMs,
          }),
    };
    const verifierFeedback = nextVerifierFeedback;
    nextVerifierFeedback = undefined;
    currentTurnFeedback = verifierFeedback;
    currentPermit = {
      goalId: snapshot.goal.goalId,
      revision: snapshot.goal.revision,
      turnId: randomUUID(),
    };
    currentPermitHost = scheduledHost;
    currentTurnKey = `goal-runtime:${currentPermit.turnId}`;
    const startedPermit = structuredClone(currentPermit);
    // The model is about to be handed objective text different from the one
    // it last received. Content is the key, not the (goalId, revision) pair:
    // a no-op edit bumps the revision without changing what the model gets,
    // and firing the notice for a change that did not happen would make the
    // model stop work for nothing. No previous announcement means this is
    // the model's first continuation, which supersedes nothing.
    //
    // 日本語
    // モデルが最後に受け取ったものと異なる目的のテキストを、これから渡します。
    // 判定に使うのは (goalId, revision) の組ではなく本文です。
    // 内容を変えない編集ではリビジョンだけが進み、モデルに渡す文は変わりません。
    // 変更がないのに通知すると、
    // モデルが理由なく作業を停止します。以前の通知がなければ、
    // モデルにとって最初の継続なので、置き換える前の目的はありません。
    const objectiveUpdated =
      announcedObjective !== undefined &&
      announcedObjective !== continuationContext;
    currentTurnAnnouncement = continuationContext;
    currentTurnDelivered = false;
    windDownTurnId = windDown ? startedPermit.turnId : undefined;
    snapshot = { ...snapshot, activity: 'running' };
    broadcast(cause);
    const handleStartFailure = () => {
      void enqueue(async () => {
        if (isCurrentPermit(startedPermit)) {
          // The prompt never reached a host: discard the announcement
          // whole so the retry re-derives the notice it carried.
          //
          // 日本語
          // プロンプトがホストに一度も届いていないため、通知全体を破棄し、
          // 再試行でその通知を改めて求めます。
          settleCurrentTurnAnnouncement(false);
          const nextTurnKey = queuedTurnKey;
          currentPermit = undefined;
          currentPermitHost = undefined;
          currentTurnKey = undefined;
          currentProposal = undefined;
          if (currentTurnFeedback !== undefined) {
            nextVerifierFeedback ??= currentTurnFeedback;
          }
          currentTurnFeedback = undefined;
          if (host === scheduledHost) host = undefined;
          if (nextTurnKey && snapshot.goal?.status === 'active') {
            currentPermit = {
              goalId: snapshot.goal.goalId,
              revision: snapshot.goal.revision,
              turnId: randomUUID(),
            };
            currentPermitHost = host;
            currentTurnKey = nextTurnKey;
            currentTurnFeedback = nextVerifierFeedback;
            nextVerifierFeedback = undefined;
            queuedTurnKey = undefined;
            continuationQueued = false;
            snapshot = { ...snapshot, activity: 'running' };
          } else {
            snapshot = { ...snapshot, activity: 'idle' };
          }
          broadcast();
          if (!currentPermit) queueContinuation();
        }
      }).catch(() => undefined);
    };
    let started: Promise<void>;
    try {
      started = scheduledHost.startGoalTurn({
        permit: startedPermit,
        continuationContext,
        ...(objectiveUpdated ? { objectiveUpdated } : {}),
        ...(windDown ? { windDown } : {}),
        usage,
        ...(verifierFeedback ? { verifierFeedback } : {}),
      });
    } catch {
      handleStartFailure();
      return;
    }
    void started.catch(handleStartFailure);
  };

  const queueContinuation = (cause?: GoalStateCause) => {
    if (
      restoreActivationPending ||
      snapshot.goal?.status !== 'active' ||
      currentPermit ||
      pendingProposal ||
      verificationAttempt
    ) {
      return;
    }
    if (spentBudget(snapshot.goal, Date.now())) {
      // A spent window buys one hand-off before it stops. The record marks
      // the hand-off that was delivered and finished; until then -- never
      // granted, dropped before the model saw it, or finished under someone
      // else's text -- grant it.
      //
      // 日本語
      // 予算を使い切っても、停止の前に1回の引き継ぎを許可します。
      // レコードは、モデルに届き完了した引き継ぎを記録します。
      // まだ許可していない、モデルに届く前に取り消した、
      // または別の人のテキストで完了した場合は、引き継ぎを許可します。
      if (snapshot.goal.windDownTurnId !== undefined) {
        stopForSpentBudget();
        return;
      }
      continuationQueued = true;
      flushContinuation(cause, true);
      return;
    }
    continuationQueued = true;
    flushContinuation(cause);
  };

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = dispatchTail.then(operation, operation);
    dispatchTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const isCurrentPermit = (permit: GoalTurnPermit) =>
    snapshot.goal?.goalId === permit.goalId &&
    snapshot.goal.revision === permit.revision &&
    currentPermit?.goalId === permit.goalId &&
    currentPermit.revision === permit.revision &&
    currentPermit.turnId === permit.turnId;

  const getSnapshotForPermit = (permit: GoalTurnPermit): GoalSnapshotV2 => {
    assertOperational();
    if (!isCurrentPermit(permit) || !snapshot.goal) {
      throw new Error(STALE_GOAL_TURN_MESSAGE);
    }
    return getSnapshot();
  };

  const isCurrentVerificationAttempt = (attempt: VerificationAttempt) =>
    verificationAttempt === attempt &&
    snapshot.goal?.goalId === attempt.permit.goalId &&
    snapshot.goal.revision === attempt.permit.revision &&
    snapshot.goal.status === 'active' &&
    snapshot.activity === 'verifying';

  const invalidateAttempts = (reason: string) => {
    const attempt = verificationAttempt;
    verificationAttempt = undefined;
    pendingProposal = undefined;
    if (attempt && !attempt.controller.signal.aborted) {
      attempt.controller.abort(new Error(reason));
    }
  };

  const verifierInput = (
    attempt: VerificationAttempt,
    window: GoalVerifierEvidenceWindow,
  ): GoalVerifierInput => {
    const base = {
      goal: {
        goalId: attempt.goal.goalId,
        revision: attempt.goal.revision,
        objective: attempt.goal.objective,
      },
      currentTurnId: attempt.permit.turnId,
      evidence: window.evidence,
      evidenceTurnIds: window.turnIds,
      ...(window.omitted > 0 ? { omitted: window.omitted } : {}),
    };
    if (attempt.proposal.status === 'complete') {
      return {
        ...base,
        proposal: { ...attempt.proposal, status: 'complete' },
      };
    }
    return {
      ...base,
      proposal: { ...attempt.proposal, status: 'blocked' },
      blockedPolicy:
        'A blocked Goal is resumable. It may be accepted immediately only when the evidence shows that new user authority or a material user choice is required, or that an external state change is required, and no meaningful in-scope work remains. An infeasible blocker may also be accepted immediately, only when external_fact evidence in the window shows the objective cannot be satisfied as written: it contradicts itself, it names a target that verifiably does not exist, or it requires an action outside what the tools can perform; reject it when the obstacle is difficulty, uncertainty, information the model could still obtain, or a preference to ask. An ordinary technical blocker requires evidence of the same cause from the current and two immediately preceding Goal turns. Difficulty, uncertainty, incomplete work, or a preference for clarification do not by themselves justify blocked.',
    };
  };

  const promoteQueuedUserTurn = (): boolean => {
    const nextTurnKey = queuedTurnKey;
    if (!nextTurnKey || currentPermit || snapshot.goal?.status !== 'active') {
      return false;
    }
    queuedTurnKey = undefined;
    continuationQueued = false;
    currentPermit = {
      goalId: snapshot.goal.goalId,
      revision: snapshot.goal.revision,
      turnId: randomUUID(),
    };
    currentPermitHost = host;
    currentTurnKey = nextTurnKey;
    currentTurnFeedback = nextVerifierFeedback;
    nextVerifierFeedback = undefined;
    snapshot = { ...snapshot, activity: 'running' };
    return true;
  };

  const admitAfterRejection = (): boolean => {
    continuationQueued = false;
    if (promoteQueuedUserTurn()) return false;
    const activityBefore = snapshot.activity;
    queueContinuation('verifier_reject');
    return activityBefore !== snapshot.activity;
  };

  const recordVerificationOutcome = async (
    attempt: VerificationAttempt,
    outcome:
      | { kind: 'decision'; result: GoalVerificationResult }
      | {
          kind: 'usage_limited';
          reason: string;
          limitKind?: GoalLimitKind;
        }
      | { kind: 'paused'; reason: string },
  ): Promise<void> =>
    enqueue(async () => {
      if (!isCurrentVerificationAttempt(attempt) || !snapshot.goal) return;

      const now = Date.now();
      const meteredGoal = reduceGoalSpend(
        snapshot.goal,
        outcome.kind === 'decision'
          ? (outcome.result.usage?.totalTokenCount ?? 0)
          : 0,
        now,
      );
      if (outcome.kind === 'decision' && outcome.result.decision === 'accept') {
        const acceptedGoal = {
          ...meteredGoal,
          activeTimeMs: elapsedActiveTime(snapshot.goal, now),
          updatedAt: now,
          // The reason stays exactly what the verifier wrote: for an accepted
          // infeasible blocker its prompt already spells the next step into the
          // (localized) reason, so the runtime appends nothing of its own.
          //
          // 日本語
          // 理由は、検証者が書いた内容をそのまま維持します。
          // infeasible の阻害要因を認めた場合は、プロンプトがすでに、
          // 次の手順を理由と同じ言語で示すよう求めるため、ランタイムは追加しません。
          lastReason: outcome.result.reason,
        };
        const acceptedSnapshot: GoalSnapshotV2 = {
          v: GOAL_STATE_VERSION,
          goal: acceptedGoal,
          activity: 'idle',
        };
        const terminalSnapshot: GoalSnapshotV2 = {
          v: GOAL_STATE_VERSION,
          goal: {
            ...acceptedGoal,
            status: attempt.proposal.status,
          },
          activity: 'idle',
        };
        await options.journal.recordGoalState(randomUUID(), {
          v: GOAL_STATE_VERSION,
          cause: 'verifier_accept',
          snapshot: acceptedSnapshot,
        });
        if (!isCurrentVerificationAttempt(attempt) || !snapshot.goal) return;
        await options.journal.recordGoalState(randomUUID(), {
          v: GOAL_STATE_VERSION,
          cause: attempt.proposal.status,
          snapshot: terminalSnapshot,
        });
        if (!isCurrentVerificationAttempt(attempt) || !snapshot.goal) return;
        verificationAttempt = undefined;
        pendingProposal = undefined;
        if (attempt.proposal.status === 'complete') queuedTurnKey = undefined;
        continuationQueued = false;
        nextVerifierFeedback = undefined;
        currentTurnFeedback = undefined;
        // A completed Goal ended holding the objective the model has; a
        // fresh Goal after it is a new work item, not a replacement. A
        // blocked Goal is suspended, not ended: it resumes with the objective
        // the model already holds, so its announcement stays, exactly as a
        // usage-limited Goal's does -- otherwise blocked -> edit -> resume
        // would send no notice for a real change.
        //
        // 日本語
        // 完了したゴールは、モデルが目的を保持した状態で終了しました。
        // 完了後の新しいゴールは、新しい作業であって以前の目的の置き換えではありません。
        // ブロックされたゴールは終了せず一時的に止まり、再開時に
        // モデルがすでに把握している目的を使うため、予算で停止したゴールと同様に通知の記録を残します。
        // 残さないと、ブロック後に編集して再開したとき、
        // 実際に目的が変更されても通知されません。
        if (attempt.proposal.status === 'complete') {
          announcedObjective = undefined;
        }
        snapshot = structuredClone(terminalSnapshot);
        broadcast(attempt.proposal.status);
        return;
      }

      if (outcome.kind === 'usage_limited') {
        const limitedSnapshot = await journalUsageLimitedSettle(
          snapshot.goal,
          outcome.reason,
          outcome.limitKind,
        );
        if (!isCurrentVerificationAttempt(attempt) || !snapshot.goal) return;
        verificationAttempt = undefined;
        pendingProposal = undefined;
        nextVerifierFeedback = undefined;
        commitUsageLimitedSettle(limitedSnapshot);
        return;
      }

      if (outcome.kind === 'paused') {
        // The verifier gave no verdict, so nothing was decided about the
        // proposal and no limit was reached. The Goal pauses with the
        // failure as its reason; a resume continues the work, and the model
        // proposes again once it has something to show.
        //
        // 日本語
        // 検証者が判定を返さなかったため、提案について何も決まらず、
        // 上限にも達していません。ゴールは失敗を理由に一時停止します。
        // 再開すると作業を継続し、モデルは証拠を示せるようになった段階で
        // 再度提案します。
        const pausedSnapshot = settledSnapshot(
          snapshot.goal,
          'paused',
          outcome.reason,
        );
        await options.journal.recordGoalState(randomUUID(), {
          v: GOAL_STATE_VERSION,
          cause: 'pause',
          snapshot: pausedSnapshot,
        });
        if (!isCurrentVerificationAttempt(attempt) || !snapshot.goal) return;
        verificationAttempt = undefined;
        pendingProposal = undefined;
        nextVerifierFeedback = undefined;
        continuationQueued = false;
        currentTurnFeedback = undefined;
        snapshot = structuredClone(pausedSnapshot);
        broadcast('pause');
        return;
      }

      const rejectedSnapshot: GoalSnapshotV2 = {
        v: GOAL_STATE_VERSION,
        goal: {
          ...meteredGoal,
          activeTimeMs: elapsedActiveTime(snapshot.goal, now),
          updatedAt: now,
          lastReason: outcome.result.reason,
        },
        activity: 'idle',
      };
      await options.journal.recordGoalState(randomUUID(), {
        v: GOAL_STATE_VERSION,
        cause: 'verifier_reject',
        snapshot: rejectedSnapshot,
        ...(blockedAudit
          ? { blockedAudit: structuredClone(blockedAudit) }
          : {}),
      });
      if (!isCurrentVerificationAttempt(attempt) || !snapshot.goal) return;
      verificationAttempt = undefined;
      pendingProposal = undefined;
      snapshot = structuredClone(rejectedSnapshot);
      nextVerifierFeedback = outcome.result.reason;
      const continuationBroadcast = admitAfterRejection();
      if (!continuationBroadcast) broadcast('verifier_reject');
    });

  const runVerification = async (
    attempt: VerificationAttempt,
  ): Promise<void> => {
    const evidenceSource = options.evidenceSource;
    const verifier = options.verifier;
    if (!evidenceSource || !verifier) return;

    let outcome:
      | { kind: 'decision'; result: GoalVerificationResult }
      | {
          kind: 'usage_limited';
          reason: string;
          limitKind?: GoalLimitKind;
        }
      | { kind: 'paused'; reason: string };
    let verifierCalled = false;
    try {
      await evidenceSource.flush();
      if (attempt.controller.signal.aborted) return;
      const records = await evidenceSource.readActiveTranscriptChain();
      if (attempt.controller.signal.aborted) return;
      // The window gets whatever the request has left once the objective,
      // the reason and the policy are in it, measured on the real payload
      // with the largest omitted count standing in for the real one. The
      // window counts its own turn-id list against the budget.
      //
      // 日本語
      // 目的、理由、ポリシーを入れた後にリクエストに残る容量を、証拠ウィンドウに割り当てます。
      // 実際に送るデータで測り、
      // 省略数には実際の値の代わりに最大値を入れて計算します。
      // ウィンドウ自身が持つターン ID の一覧も予算に含めます。
      const budgetBytes =
        GOAL_VERIFIER_REQUEST_BYTE_LIMIT -
        measureGoalVerifierEnvelopeBytes(
          verifierInput(attempt, {
            evidence: [],
            turnIds: [],
            omitted: Number.MAX_SAFE_INTEGER,
          }),
        );
      if (budgetBytes < VERIFIER_EVIDENCE_WINDOW_MIN_BYTES) {
        // Not a verifier failure a resume could get past: the objective or
        // the reason leaves no room for even one full record, so every
        // proposal would be rejected for what the window left out.
        //
        // 日本語
        // 再開で解消できる検証の失敗ではありません。目的や理由が大きく、
        // 完全なレコードを1件も収められないため、
        // すべての提案が証拠の省略を理由に拒否されます。
        await recordVerificationOutcome(attempt, {
          kind: 'paused',
          reason: GOAL_VERIFIER_ENVELOPE_TOO_LARGE_REASON,
        });
        return;
      }
      const window = buildGoalVerifierEvidenceWindow(
        { records, goal: attempt.goal, permit: attempt.permit },
        { budgetBytes },
      );
      verifierCalled = true;
      const result = await verifier(
        verifierInput(attempt, window),
        attempt.controller.signal,
      );
      if (attempt.controller.signal.aborted) return;
      outcome = { kind: 'decision', result };
    } catch (error) {
      if (attempt.controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      // A verifier that timed out, failed, or answered with something that
      // is not a verdict has decided nothing: pause, so a resume retries.
      // A transcript the window cannot be anchored in is a different
      // failure, and keeps the stop it has always had.
      //
      // 日本語
      // 検証者がタイムアウトした、失敗した、判定にならない応答を返した場合は
      // 何も決定していません。一時停止して、再開時に再試行します。
      // トランスクリプトからウィンドウの起点を確定できない場合は別の失敗で、
      // 従来の停止方法を維持します。
      outcome = verifierCalled
        ? { kind: 'paused', reason: goalPauseReasonForVerifierFailure(message) }
        : { kind: 'usage_limited', reason: message };
    }
    await recordVerificationOutcome(attempt, outcome);
  };

  return {
    getSnapshot,
    getSnapshotForPermit,
    getRecoveryCause(): GoalStateCause | undefined {
      return recoveryCause;
    },
    subscribe(
      listener: (
        value: GoalSnapshotV2,
        cause?: GoalStateCause,
        meta?: GoalBroadcastMeta,
      ) => void,
    ): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prepareRestore(records: readonly GoalRecoveryRecord[]): Promise<void> {
      if (restorePreparation) return restorePreparation;
      restoreActivationPending = true;
      const preparation = enqueue(async (): Promise<void> => {
        assertAvailable();
        if (restored) return;
        const recovery = recoverGoalFromRecords(records);
        if (recovery.kind === 'unsupported') {
          recoveryError = new GoalPersistenceUnavailableError(recovery.reason);
          throw recoveryError;
        }
        // Nothing below waits, so the availability checked above holds to
        // the end: a restore reads the transcript and writes nothing.
        //
        // 日本語
        // 以下に待機する処理はないため、上で確認した利用可否は最後まで維持されます。
        // 復元はトランスクリプトを読み取るだけで、書き込みません。
        let recoveredSnapshot: GoalSnapshotV2 | undefined;
        let recoveredCause: GoalStateCause | undefined;
        if (recovery.kind === 'v2') {
          recoveredSnapshot = {
            ...structuredClone(recovery.payload.snapshot),
            activity: 'idle',
          };
          if (recoveredSnapshot.goal?.status === 'active') {
            recoveredSnapshot.goal.updatedAt = Date.now();
          }
          blockedAudit = recovery.payload.blockedAudit
            ? normalizeRecoveredBlockedAudit(recovery.payload.blockedAudit)
            : undefined;
          recoveredCause = recovery.payload.cause;
          if (recoveredCause === 'verifier_reject') {
            nextVerifierFeedback = recoveredSnapshot.goal?.lastReason;
          }
        }
        if (recoveredSnapshot) snapshot = recoveredSnapshot;
        recoveryError = undefined;
        restored = true;
        if (recoveredSnapshot) {
          recoveryCause = recoveredCause;
        }
        preparedRestoreHasSnapshot = recoveredSnapshot !== undefined;
        preparedRestoreCause = recoveredCause;
      });
      restorePreparation = preparation;
      return preparation.then(
        () => undefined,
        (error) => {
          if (!restored && restorePreparation === preparation) {
            restorePreparation = undefined;
            restoreActivation = undefined;
            restoreActivationPending = false;
          }
          throw error;
        },
      );
    },
    getPreparedRestore(): Promise<void> {
      if (!restorePreparation) {
        return Promise.reject(
          new GoalPersistenceUnavailableError(
            'Goal restore preparation has not started',
          ),
        );
      }
      return restorePreparation;
    },
    activateRestoredWork(): Promise<void> {
      try {
        assertAvailable();
      } catch (error) {
        return Promise.reject(error);
      }
      if (!restorePreparation) {
        return Promise.reject(
          new GoalPersistenceUnavailableError(
            'Goal restore preparation has not started',
          ),
        );
      }
      if (restoreActivation) return restoreActivation;
      restoreActivation = restorePreparation.then(async () => {
        assertAvailable();
        restoreActivationPending = false;
        // The cause is the recovered record's: the transition it names was
        // published by the session that made it, so mark this one a replay.
        //
        // 日本語
        // 原因には復元元のレコードの値を使います。その遷移は発生時のセッションがすでに配信したため、
        // 今回の配信には再生であることを示す印を付けます。
        if (preparedRestoreHasSnapshot) {
          broadcast(preparedRestoreCause, { replayed: true });
        }
        await enqueue(async () => {
          assertAvailable();
          queueContinuation();
        });
      });
      return restoreActivation;
    },
    async restore(records: readonly GoalRecoveryRecord[]): Promise<void> {
      await this.prepareRestore(records);
      await this.activateRestoredWork();
    },
    bindHost(nextHost: GoalTurnHost): () => void {
      assertOperational();
      host = nextHost;
      queueContinuation();
      return () => {
        if (host === nextHost) host = undefined;
      };
    },
    beginTurn(turnKey: string): GoalTurnPermit | undefined {
      assertOperational();
      if (snapshot.goal?.status !== 'active') return undefined;
      if (
        snapshot.activity === 'verifying' ||
        pendingProposal ||
        verificationAttempt
      ) {
        queuedTurnKey ??= turnKey;
        continuationQueued = false;
        return undefined;
      }
      if (currentPermit) {
        if (currentTurnKey === turnKey) return structuredClone(currentPermit);
        queuedTurnKey ??= turnKey;
        continuationQueued = false;
        return undefined;
      }
      continuationQueued = false;
      currentPermit = {
        goalId: snapshot.goal.goalId,
        revision: snapshot.goal.revision,
        turnId: randomUUID(),
      };
      currentPermitHost = host;
      currentTurnKey = turnKey;
      currentTurnFeedback = nextVerifierFeedback;
      nextVerifierFeedback = undefined;
      snapshot = { ...snapshot, activity: 'running' };
      broadcast();
      return structuredClone(currentPermit);
    },
    releaseTurn(
      turnKey: string,
      options?: { requeue?: boolean },
    ): Promise<boolean> {
      return enqueue(async () => {
        assertOperational();
        let released = false;
        if (queuedTurnKey === turnKey) {
          queuedTurnKey = undefined;
          released = true;
        }
        if (currentPermit && currentTurnKey === turnKey) {
          if (currentTurnFeedback !== undefined) {
            nextVerifierFeedback ??= currentTurnFeedback;
          }
          settleCurrentTurnAnnouncement(currentTurnDelivered);
          currentPermit = undefined;
          currentPermitHost = undefined;
          currentTurnKey = undefined;
          currentTurnFeedback = undefined;
          currentProposal = undefined;
          snapshot = { ...snapshot, activity: 'idle' };
          // Promote a waiting reservation instead of minting a continuation,
          // exactly as `finishTurn` does. A continuation only reaches the
          // model once the host drains it, and the host that owns the drain
          // is blocked by the very caller waiting on `queuedTurnKey` -- so
          // scheduling one here strands that caller in `claimGoalTurn`
          // forever.
          //
          // 日本語
          // `finishTurn` と同様に、新しい継続ターンを発行せず、待機中の予約を実行に移します。
          // 継続ターンがモデルに届くのは、ホストがキューを処理した後です。
          // その処理を担当するホストは `queuedTurnKey` を待っている呼び出し元に
          // ブロックされているため、ここで継続ターンを設定すると、
          // その呼び出し元が `claimGoalTurn` で
          // 永久に待つことになります。
          const nextTurnKey = queuedTurnKey;
          if (
            nextTurnKey &&
            snapshot.goal?.status === 'active' &&
            !pendingProposal &&
            !verificationAttempt
          ) {
            queuedTurnKey = undefined;
            continuationQueued = false;
            currentPermit = {
              goalId: snapshot.goal.goalId,
              revision: snapshot.goal.revision,
              turnId: randomUUID(),
            };
            currentPermitHost = host;
            currentTurnKey = nextTurnKey;
            currentTurnFeedback = nextVerifierFeedback;
            nextVerifierFeedback = undefined;
            snapshot = { ...snapshot, activity: 'running' };
          }
          broadcast();
          released = true;
        }
        if (released && !currentPermit && options?.requeue !== false) {
          queueContinuation();
        }
        return released;
      });
    },
    markTurnDelivered(turnKey: string): void {
      assertOperational();
      if (currentPermit && currentTurnKey === turnKey) {
        currentTurnDelivered = true;
      }
    },
    permitForTurn(turnKey: string): GoalTurnPermit | undefined {
      assertOperational();
      return currentPermit && currentTurnKey === turnKey
        ? structuredClone(currentPermit)
        : undefined;
    },
    getVerifierFeedback(permit: GoalTurnPermit): string | undefined {
      assertOperational();
      if (!isCurrentPermit(permit)) {
        throw new Error(STALE_GOAL_TURN_MESSAGE);
      }
      return currentTurnFeedback;
    },
    finishTurn(permit, settlement): Promise<void> {
      const finish = enqueue(
        async (): Promise<{ verification?: VerificationAttempt }> => {
          assertOperational();
          if (!isCurrentPermit(permit) || !snapshot.goal) {
            throw new Error(STALE_GOAL_TURN_MESSAGE);
          }
          // Finishing proves the permit was used, not that the continuation
          // prompt was sent under it: a system message or a direct user
          // query can claim a queued continuation's permit and send its own
          // text instead. Only the host's delivery mark says the model saw
          // the objective; without it the notice stays owed.
          //
          // 日本語
          // ターンの終了は、実行許可を使ったことを示します。ただし継続プロンプトが
          // その実行許可で送られたことまでは証明しません。システムメッセージやユーザーの直接の問い合わせが、
          // 待機中の継続ターンの実行許可を取得し、
          // 独自のテキストを送る場合があります。モデルが目的を受け取ったと確認できるのは、
          // ホストの配信の印がある場合だけです。印がなければ通知が必要なままです。
          const delivered = currentTurnDelivered;
          settleCurrentTurnAnnouncement(delivered);
          const recordUuid = randomUUID();
          // The same rule decides the hand-off. The record's marker means
          // "the user got the hand-off", and the budget gate stops the Goal
          // on it -- so a wind-down permit that finished under someone
          // else's text leaves no marker, and the next continuation grants
          // the hand-off again instead of stopping cold.
          //
          // 日本語
          // 引き継ぎも同じ規則で判断します。レコードの印は
          // 「ユーザーに引き継ぎが届いた」ことを示し、予算の判定はそれを見てゴールを停止します。
          // そのため、別のテキストを送って完了した引き継ぎ用の実行許可には
          // 印を残しません。次の継続ターンではその場で停止せず、
          // 引き継ぎを再び許可します。
          const heldWindDown = windDownTurnId === permit.turnId;
          const finishedWindDown = heldWindDown && delivered;
          // What this turn produced, and so whether it moved the Goal along.
          // A turn is idle only when it was the runtime's own continuation
          // (a turn carrying the user's text is the user steering, and the
          // streak restarts from there), recorded no evidence-bearing tool
          // result, and proposed no terminal state. The hand-off turn is
          // exempt: it is asked to hand off, not to work. Send now can cut
          // work short before the host can submit the queued input.
          //
          // 日本語
          // このターンが何を生成し、ゴールを進めたかどうかを判定します。
          // 進捗なしとするのは、ランタイム自身の継続ターンであり、
          // ユーザーのテキストで進めたターンではない場合です。ユーザーが指示したターンでは
          // 連続回数をリセットします。また、証拠となるツール結果を記録せず、
          // 終端状態も提案していないことが条件です。引き継ぎターンは
          // 作業ではなく引き継ぎを求めるため対象外です。即時送信では、
          // ホストが待機中の入力を送信する前に、作業を中断できます。
          const turnToolResults = takeTurnToolResults(permit.turnId);
          let noProgressTurns: number | undefined;
          if (turnToolResults !== undefined && !heldWindDown) {
            if (!delivered || turnToolResults > 0 || currentProposal) {
              noProgressTurns = 0;
            } else if (!settlement?.interruptedForUserInput) {
              noProgressTurns = (snapshot.goal.noProgressTurns ?? 0) + 1;
            }
          }
          const nextGoal = reduceGoalTurnFinished(snapshot.goal, {
            now: Date.now(),
            tokensUsed: takeTurnTokens(permit.turnId),
            ...(finishedWindDown ? { windDownTurnId: permit.turnId } : {}),
            ...(noProgressTurns === undefined ? {} : { noProgressTurns }),
          });
          // Measured on this turn, not read off the record: a restored
          // streak must not stop a Goal whose ledger cannot see the turn
          // that would have relieved it.
          //
          // The bound yields to the limits that describe the Goal better. A
          // spent budget is an allowance that was used up, and the
          // continuation gate owes that Goal its wind-down hand-off before
          // the matching stop; pausing here would skip both.
          //
          // 日本語
          // 保存済みのレコードから値を読む代わりに、今回のターンで計測します。
          // 復元した連続回数に達していても、記録側がその回数を解消し得た今回のターンを
          // 計測できないなら、ゴールを停止してはいけません。
          //
          // この上限より、ゴールの状況を的確に表す他の上限を優先します。
          // 予算を使い切った場合は許可量を消費したため、
          // 継続の判定は該当する停止の前に、終了前の引き継ぎを許可する必要があります。
          // ここで一時停止すると、引き継ぎと理由に対応する停止を両方飛ばします。
          const noProgressLimitReached =
            noProgressTurns !== undefined &&
            noProgressTurns >= GOAL_NO_PROGRESS_TURN_LIMIT &&
            nextGoal.status === 'active' &&
            !spentBudget(nextGoal, Date.now());
          if (heldWindDown) windDownTurnId = undefined;
          const persistedSnapshot: GoalSnapshotV2 = {
            v: GOAL_STATE_VERSION,
            goal: nextGoal,
            activity: 'idle',
          };
          const persistedBlockedAudit = currentProposal?.blockedAuditCandidate;
          const proposal = currentProposal;
          const activeProposal =
            proposal && persistedSnapshot.goal?.status === 'active'
              ? proposal
              : undefined;
          await options.journal.recordGoalState(recordUuid, {
            v: GOAL_STATE_VERSION,
            cause: 'turn_finished',
            snapshot: persistedSnapshot,
            ...(persistedBlockedAudit
              ? { blockedAudit: structuredClone(persistedBlockedAudit) }
              : {}),
          });
          assertAvailable();
          let nextTurnKey = queuedTurnKey;
          // A user turn reserved while this one ran outranks the bound: the
          // user is steering right now, and that turn restarts the streak
          // anyway. Stopping in front of it would strand the caller waiting
          // on the reservation.
          //
          // 日本語
          // このターンの実行中に予約したユーザーターンは上限より優先します。
          // ユーザーがその時点で操作しており、そのターンで連続回数がリセットされるためです。
          // その前で停止すると、予約が実行されるのを待っている
          // 呼び出し元が取り残されます。
          let noProgressSnapshot: GoalSnapshotV2 | undefined;
          if (noProgressLimitReached && !nextTurnKey) {
            noProgressSnapshot = noProgressPausedSnapshot(nextGoal);
            try {
              await options.journal.recordGoalState(randomUUID(), {
                v: GOAL_STATE_VERSION,
                cause: 'pause',
                snapshot: noProgressSnapshot,
              });
            } catch {
              // A lost settle write must not strand an "active" Goal that
              // nothing will continue: the streak is spent either way, so
              // show the stop and let the user's next action surface the
              // persistence loss.
              //
              // 日本語
              // 確定の書き込みに失敗しても、継続する処理のないゴールを
              // 「進行中」の状態で取り残してはいけません。書き込みに失敗しても連続回数は上限に達したため、
              // 停止を示し、永続化の失敗は
              // 次のユーザー操作で伝えます。
            }
            assertAvailable();
            // `beginTurn` is synchronous and does not queue, so a reservation
            // can land during the write above. Re-read it, as
            // `stopForSpentBudget` re-validates after its own write, and let
            // it win: the pause is not committed and the reservation is
            // served below, exactly as one that arrived before the write.
            // The journal may then hold a `pause` record the runtime never
            // adopted. That is the same shape `stopForSpentBudget` leaves
            // when its re-validation fails after journalling, and it is the
            // conservative side to land on: a restart recovers a paused Goal
            // with its reason, and resume is the whole remedy.
            //
            // 日本語
            // `beginTurn` は同期処理でキューに入れないため、
            // 上の書き込みの間に予約が届くことがあります。
            // `stopForSpentBudget` が書き込み後に再検証するのと同様に、予約を読み直し、
            // 予約を優先します。一時停止は確定せず、
            // 書き込み前に来た場合と同じように、以下で予約を処理します。
            // この場合、履歴にランタイムが採用しなかった `pause` のレコードが残り得ます。
            // `stopForSpentBudget` が履歴の書き込み後の再検証に失敗した場合と
            // 同じ形であり、安全側の結果です。
            // 再起動すると理由付きの一時停止として復元し、
            // 再開すれば回復できます。
            nextTurnKey = queuedTurnKey;
            if (nextTurnKey) noProgressSnapshot = undefined;
          }
          if (activeProposal?.blockedAuditCandidate) {
            blockedAudit = activeProposal.blockedAuditCandidate;
          } else if (persistedSnapshot.goal?.status === 'active') {
            blockedAudit = undefined;
          }
          pendingProposal =
            activeProposal?.readyForVerification && !options.verifier
              ? {
                  permit: structuredClone(permit),
                  proposal: structuredClone(activeProposal.proposal),
                }
              : undefined;
          verificationAttempt =
            activeProposal?.readyForVerification && options.verifier
              ? {
                  permit: structuredClone(permit),
                  proposal: structuredClone(activeProposal.proposal),
                  goal: structuredClone(nextGoal),
                  controller: new AbortController(),
                }
              : undefined;
          const verifying = Boolean(pendingProposal || verificationAttempt);
          snapshot = {
            ...structuredClone(noProgressSnapshot ?? persistedSnapshot),
            activity: verifying ? 'verifying' : 'idle',
          };
          currentPermit = undefined;
          currentPermitHost = undefined;
          currentTurnKey = undefined;
          currentTurnFeedback = undefined;
          queuedTurnKey = verifying ? nextTurnKey : undefined;
          continuationQueued = false;
          currentProposal = undefined;
          if (!verifying && nextTurnKey && snapshot.goal?.status === 'active') {
            currentPermit = {
              goalId: snapshot.goal.goalId,
              revision: snapshot.goal.revision,
              turnId: randomUUID(),
            };
            currentPermitHost = host;
            currentTurnKey = nextTurnKey;
            currentTurnFeedback = nextVerifierFeedback;
            nextVerifierFeedback = undefined;
            snapshot = { ...snapshot, activity: 'running' };
          }
          // The paused snapshot is what the surfaces must render, and the
          // card that renders it is keyed to the `pause` cause. Nothing
          // continues a paused Goal, so the continuation gate is skipped
          // rather than left to decline.
          //
          // 日本語
          // 各表示先では一時停止状態のスナップショットを描画します。
          // そのカードは `pause` の原因に対応します。一時停止中のゴールは
          // どの処理も継続しないため、継続の判定に拒否させる代わりに
          // 判定自体を飛ばします。
          broadcast(noProgressSnapshot ? 'pause' : 'turn_finished');
          if (!noProgressSnapshot && !verifying && !currentPermit) {
            queueContinuation();
          }
          return verificationAttempt
            ? { verification: verificationAttempt }
            : {};
        },
      );
      return finish.then(async (attempts) => {
        if (attempts.verification) {
          await runVerification(attempts.verification);
        }
      });
    },
    async getGoalForWorker(permit: GoalTurnPermit): Promise<GoalWorkerView> {
      assertOperational();
      if (!isCurrentPermit(permit) || !snapshot.goal) {
        throw new Error(STALE_GOAL_TURN_MESSAGE);
      }
      const goal = snapshot.goal;
      const verifierFeedback = currentTurnFeedback;
      return {
        goalId: goal.goalId,
        revision: goal.revision,
        objective: goal.objective,
        evidenceCursor: structuredClone(goal.evidenceCursor),
        ...(verifierFeedback ? { verifierFeedback } : {}),
      };
    },
    recordTerminalProposal(
      permit: GoalTurnPermit,
      proposal: GoalTerminalProposal,
    ): GoalProposalReceipt {
      assertOperational();
      if (!isCurrentPermit(permit)) {
        throw new Error(STALE_GOAL_TURN_MESSAGE);
      }
      const reasonError = validateGoalProposalReason(proposal.reason);
      if (reasonError) throw new Error(reasonError);
      if (currentProposal) {
        return {
          recorded: false,
          readyForVerification: currentProposal.readyForVerification,
        };
      }
      let readyForVerification = true;
      let blockedAuditCandidate:
        | { fingerprint: string; count: number; turnIds: string[] }
        | undefined;
      if (isRepeatedBlockerProposal(proposal)) {
        const fingerprint = `${proposal.blockerKind ?? 'repeated'}\n${proposal.reason}`;
        blockedAuditCandidate = {
          fingerprint,
          count:
            blockedAudit?.fingerprint === fingerprint
              ? Math.min(blockedAudit.count + 1, 3)
              : 1,
          turnIds:
            blockedAudit?.fingerprint === fingerprint
              ? [...blockedAudit.turnIds, permit.turnId].slice(-3)
              : [permit.turnId],
        };
        readyForVerification = blockedAuditCandidate.count >= 3;
      }
      currentProposal = {
        proposal: structuredClone(proposal),
        readyForVerification,
        ...(blockedAuditCandidate ? { blockedAuditCandidate } : {}),
      };
      return { recorded: true, readyForVerification };
    },
    takePendingTerminalProposal(): GoalPendingProposal | undefined {
      assertOperational();
      const proposal = pendingProposal;
      pendingProposal = undefined;
      return proposal ? structuredClone(proposal) : undefined;
    },
    dispatch(
      request: GoalControlRequest,
      dispatchOptions?: { refuseIfActive?: boolean },
    ): Promise<GoalStateResponse> {
      const execute = async (): Promise<GoalStateResponse> => {
        assertOperational();
        if (
          dispatchOptions?.refuseIfActive &&
          request.action === 'replace' &&
          snapshot.goal?.status === 'active'
        ) {
          throw new GoalInvalidTransitionError(
            'An active Goal cannot be replaced by an approved proposal',
            getSnapshot(),
          );
        }
        const recordUuid = randomUUID();
        const nextGoal = reduceGoalControl(snapshot.goal, {
          request,
          now: Date.now(),
          nextGoalId: randomUUID(),
          cursor:
            request.action === 'create' ||
            request.action === 'replace' ||
            request.action === 'edit'
              ? { recordId: recordUuid }
              : options.journal.getTranscriptCursor(),
          tokenBudgetGrant,
          turnBudgetGrant,
          activeTimeBudgetGrantMs,
        });
        const nextSnapshot: GoalSnapshotV2 = {
          v: GOAL_STATE_VERSION,
          goal: nextGoal,
          activity: 'idle',
          ...(request.action === 'clear' && snapshot.goal
            ? {
                clearedGoal: {
                  goalId: snapshot.goal.goalId,
                  revision: snapshot.goal.revision,
                  updatedAt: snapshot.goal.updatedAt,
                },
              }
            : {}),
        };
        try {
          await options.journal.recordGoalState(recordUuid, {
            v: GOAL_STATE_VERSION,
            cause: request.action,
            snapshot: nextSnapshot,
          });
        } catch (error) {
          // A lost session writer surfaces here as `SessionWriterUnavailableError`
          // or as the raw latched write failure, neither of which callers can
          // tell apart from a bug by class. Speak the same error `restore` uses
          // for its migration write, so "this session cannot persist goals"
          // stays one type: `/goal status` and `/goal clear` degrade to the
          // empty snapshot instead of failing the caller's whole request.
          //
          // 日本語
          // セッションの書き込み処理を失った場合は、`SessionWriterUnavailableError` か、
          // 保存を阻む確定済みの書き込みエラーがそのまま伝わります。呼び出し元は、どちらも
          // クラスだけでは不具合と区別できません。`restore` が移行時の書き込みで
          // 使うものと同じエラーを返し、「このセッションではゴールを保存できない」ことを
          // 1種類のエラーにします。`/goal status` と `/goal clear` は
          // 要求全体を失敗させず、空のスナップショットを返します。
          throw error instanceof GoalPersistenceUnavailableError
            ? error
            : new GoalPersistenceUnavailableError(
                error instanceof Error ? error.message : String(error),
                { cause: error },
              );
        }
        assertAvailable();
        const invalidatesPermit =
          request.action === 'create' ||
          request.action === 'replace' ||
          request.action === 'edit' ||
          request.action === 'pause' ||
          request.action === 'clear';
        const invalidatedHost = currentPermitHost ?? host;
        if (invalidatesPermit) {
          invalidateAttempts(`Goal ${request.action}`);
        }
        if (invalidatesPermit) {
          settleCurrentTurnAnnouncement(currentTurnDelivered);
          currentPermit = undefined;
          currentPermitHost = undefined;
          currentTurnKey = undefined;
          queuedTurnKey = undefined;
          currentProposal = undefined;
          pendingProposal = undefined;
          blockedAudit = undefined;
          nextVerifierFeedback = undefined;
          currentTurnFeedback = undefined;
          continuationQueued = false;
          if (request.action === 'clear') announcedObjective = undefined;
        } else if (request.action === 'resume') {
          blockedAudit = undefined;
        }
        snapshot = {
          ...structuredClone(nextSnapshot),
          activity:
            currentPermit && request.action === 'resume' ? 'running' : 'idle',
        };
        if (request.action === 'resume') promoteQueuedUserTurn();
        broadcast(request.action);
        if (invalidatesPermit) {
          preemptHost(`Goal ${request.action}`, invalidatedHost);
        }
        if (
          request.action === 'resume' ||
          (request.action !== 'clear' && snapshot.goal?.status === 'active')
        ) {
          queueContinuation();
        }
        return { snapshot: getSnapshot() };
      };

      return enqueue(execute);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      const invalidatedHost = currentPermitHost ?? host;
      currentPermit = undefined;
      currentPermitHost = undefined;
      currentTurnKey = undefined;
      queuedTurnKey = undefined;
      continuationQueued = false;
      currentProposal = undefined;
      pendingProposal = undefined;
      invalidateAttempts('Goal runtime disposed');
      blockedAudit = undefined;
      nextVerifierFeedback = undefined;
      currentTurnFeedback = undefined;
      currentTurnAnnouncement = undefined;
      currentTurnDelivered = false;
      preemptHost('Goal runtime disposed', invalidatedHost);
      host = undefined;
      listeners.clear();
    },
  };
}
