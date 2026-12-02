/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const GOAL_STATE_VERSION = 2 as const;
export const GOAL_PROPOSAL_REASON_MAX_CHARACTERS = 8_000;
export const GOAL_PROPOSAL_REASON_MAX_BYTES = 16_000;
/**
 * The two stops below can no longer happen: the verifier reads the transcript
 * tail, so there is no evidence catalog to exhaust and no checkpoint request
 * to overflow. Their reasons stay because a record an earlier build stopped
 * carries them, and `goalLimitKindForReason` recognises such a record by its
 * reason when it predates the `limitKind` field.
 *
 * 日本語
 * 下の2つの停止は、現在は起きません。検証者がトランスクリプトの末尾を読むので、使い切る証拠カタログも、上限を超えるチェックポイントのリクエストもありません。以前のビルドが停止したレコードに理由が残っているので、理由の定義は残します。レコードが `limitKind` の導入前なら、`goalLimitKindForReason` が理由から判定します。
 */
export const GOAL_EVIDENCE_CATALOG_EXHAUSTED_REASON =
  'The current Goal revision exceeded the bounded evidence catalog. Automatic retries cannot recover. Edit or replace the Goal before resuming it.';
export const GOAL_CHECKPOINT_REQUEST_TOO_LARGE_REASON =
  'The current Goal revision exceeded the checkpoint verifier request limit. Automatic retries cannot recover. Edit or replace the Goal before resuming it.';
/**
 * How many consecutive autonomous turns a Goal may make no progress on before
 * it stops. Three matches the thrash bounds elsewhere in this family of
 * runtimes: one quiet turn is a pause for thought, two is a pattern, three is
 * the loop.
 *
 * 日本語
 * ゴールが進捗を出さずに連続して実行できる自律ターン数です。この系列のランタイムの、無進捗で繰り返す処理の上限と同じく3回とします。1回は考える間、2回は繰り返しの兆候、3回はループと判断します。
 */
export const GOAL_NO_PROGRESS_TURN_LIMIT = 3;
/**
 * Default autonomous spend window armed on a newly created Goal, in model
 * tokens on the `tokensUsed` metric (`totalTokenCount` summed per model call,
 * so a call's full input context counts every time it is sent).
 *
 * The meter includes Goal-turn model calls, direct foreground subagents, and
 * the Goal's verifier checks. Nested/background agents and
 * unrelated side queries, cron and notification turns are not included.
 *
 * This is an authorization quantum, not a cost estimate: it bounds how much
 * autonomous continuation one explicit user action (create, or a later
 * resume) pays for before the Goal stops and asks again. Sized to a few hours
 * of continuous turn cadence -- the runaway session this bound exists for
 * burned ~8.6M tokens in half an hour before a human killed it, so a healthy
 * long run reaches this ceiling late and a stuck loop reaches it unattended.
 *
 * 日本語
 * 作成直後のゴールに設定する、既定の自律実行のトークン予算です。`tokensUsed` はモデル呼び出しごとの `totalTokenCount` の合計なので、入力コンテキスト全体を送信のたびに数えます。
 * ゴールターンのモデル呼び出し、直下のフォアグラウンドのサブエージェント、ゴールの検証を含めます。入れ子やバックグラウンドのエージェント、無関係なサイドクエリ、cron、通知のターンは含めません。
 * この量は費用の見積もりではなく、自律実行を許可する単位です。ユーザーの明示的な作成や再開の1操作で、ゴールが停止して次の入力を待つまでに継続できる量を制限します。通常のターンの間隔で数時間継続できる量にしています。この制限を導入するきっかけになった暴走セッションでは、人が停止する前の30分で約860万トークンを消費しました。正常な長時間の実行は上限に達するまで時間がかかりますが、停滞したループは無人でも上限に達します。
 */
export const GOAL_DEFAULT_TOKEN_BUDGET = 30_000_000;

/** The `lastReason` a Goal stops with when `tokensUsed` reaches its budget. （`tokensUsed` が予算に達して停止したゴールの `lastReason` です。） */
export function goalTokenBudgetReason(tokenBudget: number): string {
  return `The Goal spent its autonomous token budget (${tokenBudget.toLocaleString('en-US')} ${tokenBudget === 1 ? 'token' : 'tokens'}). Resume the Goal to authorize another budget window, or clear it.`;
}

/**
 * Whether `tokensUsed` has reached the armed ceiling. One predicate serves
 * both the runtime's stop condition and the reducer's re-arm condition, so
 * the stop/re-arm cycle cannot desynchronize.
 *
 * 日本語
 * `tokensUsed` が設定済みの上限に達したかどうかです。ランタイムの停止条件とリデューサーの予算の再設定条件で判定を共用し、停止と再設定が食い違わないようにします。
 */
export function isGoalTokenBudgetSpent(
  goal: Pick<GoalRecord, 'tokensUsed' | 'tokenBudget'>,
): goal is Pick<GoalRecord, 'tokensUsed' | 'tokenBudget'> & {
  tokenBudget: number;
} {
  return goal.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget;
}

/** The `lastReason` a Goal stops with when `turnCount` reaches its budget. （`turnCount` が予算に達して停止したゴールの `lastReason` です。） */
export function goalTurnBudgetReason(turnBudget: number): string {
  return `The Goal ran its Goal-turn budget (${turnBudget.toLocaleString('en-US')} ${turnBudget === 1 ? 'turn' : 'turns'}). Resume the Goal to authorize another window of turns, or clear it.`;
}

/**
 * Whether the Goal has finished as many turns as its budget allows. Shaped
 * like `isGoalTokenBudgetSpent` and used the same way: one predicate serves
 * the runtime's stop condition and the reducer's re-arm condition.
 *
 * 日本語
 * ゴールが予算で許されるターン数まで完了したかどうかです。`isGoalTokenBudgetSpent` と同じ形で、ランタイムの停止条件とリデューサーの予算の再設定条件に、同じ判定を使います。
 */
export function isGoalTurnBudgetSpent(
  goal: Pick<GoalRecord, 'turnCount' | 'turnBudget'>,
): goal is Pick<GoalRecord, 'turnCount' | 'turnBudget'> & {
  turnBudget: number;
} {
  return goal.turnBudget !== undefined && goal.turnCount >= goal.turnBudget;
}

/**
 * The budget as the setting spells it. Minutes are the unit the setting takes
 * and the unit a stop is worth reporting in; a sub-minute budget only arises
 * in tests, and reporting one as `0 minutes` would read as unbounded.
 *
 * 日本語
 * 設定で使う単位で予算を示します。設定が受け取る単位も停止時に報告する単位も分です。1分未満の予算が生じるのはテストだけで、それを `0 minutes` と報告すると上限がないように見えます。
 */
function formatGoalActiveTimeBudget(activeTimeBudgetMs: number): string {
  const minutes = activeTimeBudgetMs / 60_000;
  if (minutes >= 1) {
    const rounded = Math.round(minutes);
    return `${rounded.toLocaleString('en-US')} ${rounded === 1 ? 'minute' : 'minutes'}`;
  }
  const seconds = Math.max(1, Math.round(activeTimeBudgetMs / 1_000));
  return `${seconds.toLocaleString('en-US')} ${seconds === 1 ? 'second' : 'seconds'}`;
}

/** The `lastReason` a Goal stops with when its active time reaches its budget. （作業時間が予算に達して停止したゴールの `lastReason` です。） */
export function goalActiveTimeBudgetReason(activeTimeBudgetMs: number): string {
  return `The Goal ran its active-time budget (${formatGoalActiveTimeBudget(activeTimeBudgetMs)}). Resume the Goal to authorize another window of time, or clear it.`;
}

/**
 * Whether the Goal has been active for as long as its budget allows.
 *
 * Takes the elapsed figure rather than computing it: active time keeps
 * accruing while the Goal is `active`, so the caller holds the clock (see
 * `elapsedActiveTime`). A stopped Goal's elapsed time is its committed
 * `activeTimeMs`, which is what makes the re-arm on resume well defined.
 *
 * 日本語
 * ゴールが予算で許された作業時間に達したかどうかです。
 * `active` の間は作業時間が増え続けるので、ここでは計算せず、呼び出し元が時計を管理して経過時間を渡します（`elapsedActiveTime` を参照）。停止したゴールの経過時間は確定済みの `activeTimeMs` で、これを基準に再開時の予算を再設定できます。
 */
export function isGoalActiveTimeBudgetSpent(
  goal: Pick<GoalRecord, 'activeTimeBudgetMs'>,
  elapsedActiveMs: number,
): goal is Pick<GoalRecord, 'activeTimeBudgetMs'> & {
  activeTimeBudgetMs: number;
} {
  return (
    goal.activeTimeBudgetMs !== undefined &&
    elapsedActiveMs >= goal.activeTimeBudgetMs
  );
}

/**
 * Which bound a `usage_limited` Goal ran into.
 *
 * Only the enumerated bounds are typed: they are the ones a caller has to
 * branch on. The budget kinds mark a spent authorization that a resume
 * re-arms. The two evidence kinds are legacy values: nothing writes them any
 * more, and they stay in the union so a record an earlier build stopped still
 * parses and still resumes from a fresh evidence window.
 * Every other route to `usage_limited` is an operational failure that carries
 * prose in `lastReason` and nothing to key off.
 *
 * 日本語
 * `usage_limited` になったゴールが達した制限の種類です。
 * 型で列挙するのは、呼び出し元が条件分岐で使う制限だけです。予算の種類は許可された量を使い切ったことを示し、再開時に予算を設定し直します。証拠に関する2種類は、現在は書き込まれない旧形式の値です。以前のビルドが停止したレコードを引き続き読み取り、新しい証拠ウィンドウから再開できるように型に残します。
 * ほかの `usage_limited` への経路は運用上の失敗であり、`lastReason` の説明文だけを持ちます。
 */
export type GoalLimitKind =
  | 'evidence_catalog'
  | 'checkpoint_request'
  | 'token_budget'
  | 'turn_budget'
  | 'time_budget';

export function isGoalLimitKind(value: unknown): value is GoalLimitKind {
  return (
    value === 'evidence_catalog' ||
    value === 'checkpoint_request' ||
    isGoalBudgetLimitKind(value)
  );
}

/**
 * Whether the bound is a spent authorization rather than a wall the Goal ran
 * into. Resuming a Goal stopped by one of these is the user granting another
 * window, so the resume clears the stop prose and re-arms the ceiling; the
 * evidence kinds instead need a fresh evidence window to make progress.
 *
 * 日本語
 * 許可予算を使い切ったことによる制限かどうかです。該当する制限で停止したゴールの再開は、ユーザーが次の量を許可したことを意味します。再開時に停止理由を消去し、上限を設定し直します。証拠に関する制限の場合は、作業を進めるために新しい証拠ウィンドウが必要です。
 */
export function isGoalBudgetLimitKind(
  value: unknown,
): value is 'token_budget' | 'turn_budget' | 'time_budget' {
  return (
    value === 'token_budget' ||
    value === 'turn_budget' ||
    value === 'time_budget'
  );
}

/** The limit a `usage_limited` reason denotes, for reasons that denote one. （`usage_limited` の理由が特定の制限を示す場合に、その制限を返します。） */
export function goalLimitKindForReason(
  reason: string,
): GoalLimitKind | undefined {
  if (reason === GOAL_EVIDENCE_CATALOG_EXHAUSTED_REASON) {
    return 'evidence_catalog';
  }
  if (reason === GOAL_CHECKPOINT_REQUEST_TOO_LARGE_REASON) {
    return 'checkpoint_request';
  }
  return undefined;
}

export const PAUSED_GOAL_SYSTEM_REMINDER =
  '<system-reminder>\nThe Goal is paused. Do not continue its objective unless the user resumes it. Treat this message as ordinary conversation.\n</system-reminder>';

export type GoalStatus =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'usage_limited'
  | 'complete';

export type GoalActivity = 'idle' | 'running' | 'verifying';

export interface TranscriptCursor {
  recordId: string | null;
}

export interface GoalExpectedVersion {
  goalId: string;
  revision: number;
}

export interface GoalTurnPermit extends GoalExpectedVersion {
  turnId: string;
}

export type GoalEvidenceProofKind =
  | 'user_input'
  | 'delivered_output'
  | 'execution_output'
  | 'external_fact';

export interface GoalRecord {
  goalId: string;
  revision: number;
  objective: string;
  status: GoalStatus;
  evidenceCursor: TranscriptCursor;
  turnCount: number;
  activeTimeMs: number;
  /**
   * Model tokens billed to this Goal so far, summed across its turn windows.
   *
   * Includes Goal-turn model calls, direct foreground subagents, and the Goal's
   * verifier checks. Nested/background agents, other side
   * queries, cron and notification turns are excluded.
   * Zero on Goals recovered from a transcript written before the field existed.
   *
   * 日本語
   * 今までにこのゴールに計上したモデルのトークン数です。ターンごとの計測区間を合計します。
   * ゴールターンのモデル呼び出し、直下のフォアグラウンドのサブエージェント、ゴールの検証を含めます。入れ子やバックグラウンドのエージェント、その他のサイドクエリ、cron、通知のターンは除外します。このフィールドの導入前に書いたトランスクリプトから復元した場合はゼロです。
   */
  tokensUsed: number;
  /**
   * The ceiling `tokensUsed` may reach before autonomous continuation stops
   * and the Goal waits for the user. Armed at creation from the runtime's
   * grant; a resume or edit of a Goal whose ceiling is spent moves it forward
   * (`tokensUsed + grant`) -- the spent meter itself is never reset. Absent
   * on Goals persisted before budgets existed: those stay unbounded.
   *
   * 日本語
   * 自律継続を停止してユーザーの入力を待つまでに、`tokensUsed` が到達できる上限です。作成時にランタイムの許可量から設定します。上限を使い切ったゴールを再開または編集すると、上限を `tokensUsed + grant` に進めます。消費量そのものはリセットしません。予算の導入前に保存したゴールではこの値がなく、上限なしのままです。
   */
  tokenBudget?: number;
  /**
   * The count `turnCount` may reach before autonomous continuation stops and
   * the Goal waits for the user. Every finished Goal turn contributes to the
   * count, including user-driven turns, although those turns are not rejected
   * at the ceiling. Armed and re-armed exactly like `tokenBudget` (`turnCount
   * + grant` on the resume of a spent Goal), and absent by default.
   *
   * 日本語
   * 自律継続を停止してユーザーの入力を待つまでに、`turnCount` が到達できる数です。ユーザーが進めたターンも含め、完了したゴールターンをすべて数えます。ただしユーザーが進めるターンは上限で拒否しません。`tokenBudget` と同じ方法で初期設定と再設定を行います。予算を使い切ったゴールの再開時は `turnCount + grant` で、既定では上限を設定しません。
   */
  turnBudget?: number;
  /**
   * The ceiling on `activeTimeMs` -- wall time while this Goal stays `active`,
   * including waits and idle time between turns -- before autonomous
   * continuation stops. Armed and re-armed like the other budgets, and absent
   * by default. Time paused, blocked, stopped, or outside a running process
   * does not count against it.
   *
   * 日本語
   * 自律継続を停止するまでの `activeTimeMs` の上限です。`active` の間に実際に経過した時間を、待ち時間やターン間のアイドル時間も含めて測ります。他の予算と同様に設定と再設定を行い、既定では上限を設定しません。一時停止中、ブロック中、停止中、またはプロセスが動作していない時間は数えません。
   */
  activeTimeBudgetMs?: number;
  /**
   * The turn that delivered this spend window's wind-down hand-off. A spent
   * budget grants one more continuation before it stops the Goal, so the
   * model can hand off instead of being cut mid-thought; this marks that
   * turn as finished. Stamped by the turn's own `turn_finished` record, so a
   * restart mid-hand-off (marker absent, hand-off never delivered) grants the
   * hand-off again, while a restart after it (marker present) does not.
   * Cleared whenever the budget is re-armed.
   *
   * 日本語
   * 今回の予算区間で、終了前の引き継ぎを届けたターンです。予算を使い切っても、考えている途中で打ち切らず引き継げるよう、ゴールを停止する前に1回だけ継続できます。この印がそのターンの完了を示します。
   * ターン自身の `turn_finished` レコードで記録するため、引き継ぎの途中で再起動した場合は印がなく、まだ引き継いでいないので再度許可します。引き継ぎ後の再起動では印があるため、再度は許可しません。予算を再設定するたびに消去します。
   */
  windDownTurnId?: string;
  createdAt: number;
  updatedAt: number;
  /**
   * Consecutive autonomous turns that recorded neither a tool result nor a
   * terminal proposal. A model that only restates status never reaches the
   * verifier, so nothing else bounds it short of the token budget. Persisted
   * on the record so a restart cannot launder the count; absent means zero. Reset by any turn that
   * records a tool result or a proposal, by a turn the user's own text
   * drove, and by edit, replace, and resume.
   *
   * 日本語
   * ツール結果も終端への遷移の提案も記録しない自律ターンの連続回数です。状態を言い直すだけのモデルは検証に達しないため、これがなければトークン予算まで継続します。再起動で回数が消えないように記録に保存し、未設定はゼロとします。ツール結果や提案を記録したターン、ユーザー本人のテキストで進んだターン、または編集、置き換え、再開でリセットします。
   */
  noProgressTurns?: number;
  lastReason?: string;
  /**
   * Set alongside `lastReason` whenever the runtime stops a Goal at one of the
   * enumerated bounds. `lastReason` stays the human-readable half; this is the
   * half state transitions are allowed to read.
   *
   * 日本語
   * ランタイムが列挙済みの制限でゴールを停止するたび、`lastReason` と一緒に設定します。`lastReason` は人が読む説明で、このフィールドは状態遷移が参照できる値です。
   */
  limitKind?: GoalLimitKind;
}

export interface GoalSnapshotV2 {
  v: typeof GOAL_STATE_VERSION;
  goal: GoalRecord | null;
  activity: GoalActivity;
  clearedGoal?: GoalOrder;
}

export interface GoalOrder {
  goalId: string;
  revision: number;
  updatedAt: number;
}

/**
 * What a session with no reachable Goal runtime looks like.
 *
 * `getGoalRuntimeReady()` rejects when goal persistence is unavailable —
 * permanently, once a malformed transcript record has set a sticky recovery
 * error. For anything that only reads or reduces goal state, the honest
 * answer is "no goal", not a failed request: the caller asked what the goal
 * is, and the answer is nothing.
 *
 * 日本語
 * ゴールのランタイムに到達できないセッションの状態です。
 * ゴールの永続化が利用できない場合、`getGoalRuntimeReady()` は拒否します。不正なトランスクリプトのレコードで回復エラーが固定されると、その後も拒否します。ただしゴール状態を読み取るか状態を更新するだけの処理は、要求失敗ではなく「ゴールがない」と返します。呼び出し元が尋ねた現在のゴールは存在しないためです。
 */
export function emptyGoalSnapshot(): GoalSnapshotV2 {
  return { v: GOAL_STATE_VERSION, goal: null, activity: 'idle' };
}

/** True while any new model send must carry the runtime's exact turn permit. （新しいモデル送信に、ランタイムが発行した正確なターンの実行許可が必要な間は true です。） */
export function goalRequiresExactPermit(snapshot: GoalSnapshotV2): boolean {
  return (
    snapshot.goal !== null &&
    (snapshot.goal.status === 'active' || snapshot.activity === 'running')
  );
}

export type GoalControlRequest =
  | { action: 'create'; objective: string }
  | {
      action: 'replace';
      objective: string;
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'edit';
      objective: string;
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'pause';
      expectedGoalId: string;
      expectedRevision: number;
      /**
       * Why the Goal is being paused, in the user's words rather than the
       * model's. A pause without one clears `lastReason`: a stopped Goal
       * showing the previous turn's verifier rejection reads as the reason
       * it stopped, which it is not.
       *
       * 日本語
       * モデルではなくユーザー自身の言葉で記された、一時停止の理由です。理由を指定せずに停止する場合は `lastReason` を消去します。直前のターンで検証者が拒否した理由が画面に残ると、誤って今回停止した理由に見えるためです。
       */
      reason?: string;
    }
  | {
      action: 'resume';
      expectedGoalId: string;
      expectedRevision: number;
    }
  | {
      action: 'clear';
      expectedGoalId: string;
      expectedRevision: number;
    };

export interface GoalStateResponse {
  snapshot: GoalSnapshotV2;
}

/**
 * Why a Goal is blocked.
 *
 * `authority` and `external` stop immediately on cited user or external
 * evidence. `repeated` (the default) needs the same evidenced blocker on
 * three consecutive turns. `infeasible` also stops immediately: the cited
 * external fact shows the objective cannot be satisfied as written, so no
 * amount of retrying would help -- waiting three turns to say so is the
 * runaway this kind exists to end.
 *
 * 日本語
 * ゴールがブロックされた理由です。
 * `authority` と `external` は、参照したユーザーの発言や外部の証拠があれば即座に停止します。既定の `repeated` では、同じ証拠に基づく阻害要因が3ターン連続で示される必要があります。`infeasible` も即座に停止します。参照する外部の事実から、記述された目的をそのままでは達成できないと分かり、何度試しても解決しません。この種類は、そう伝えるまで3ターン待って作業が繰り返されるのを防ぎます。
 */
export type GoalBlockerKind =
  | 'authority'
  | 'external'
  | 'repeated'
  | 'infeasible';

export interface GoalTerminalProposal {
  status: 'complete' | 'blocked';
  reason: string;
  /**
   * @deprecated The verifier judges a proposal from the tail of the Goal's
   * transcript, not from references the model cites. Accepted and ignored so
   * a model still following the older contract is not refused.
   *
   * 検証者はモデルが指定した参照先ではなく、ゴールのトランスクリプトの末尾から提案を判定します。以前の仕様に従うモデルを拒否しないため、この値は受け付けて無視します。
   */
  evidenceRefs?: string[];
  blockerKind?: GoalBlockerKind;
}

export function isRepeatedBlockerProposal(
  proposal: GoalTerminalProposal,
): boolean {
  return (
    proposal.status === 'blocked' &&
    proposal.blockerKind !== 'authority' &&
    proposal.blockerKind !== 'external' &&
    proposal.blockerKind !== 'infeasible'
  );
}

/**
 * The next-step guidance for a stopped Goal whose `infeasible` blocker was
 * accepted, so the Goal tells the user what to do rather than only what went
 * wrong. The verifier's reason says why the objective cannot hold; this says
 * that resuming as-is will not change that. The verifier's system prompt asks
 * for a next-step note in the reason's own language rather than spelling this
 * fixed English sentence into it, so the stored `lastReason` stays in one
 * language; this is the reference wording for the guidance.
 *
 * 日本語
 * `infeasible` の阻害要因を認めて停止したゴールの、次の行動を示す案内です。何が問題かに加えて、ユーザーが取る行動を伝えます。検証者の理由は目的を達成できない根拠を示し、この案内はそのまま再開しても状況が変わらないことを伝えます。保存する `lastReason` を1つの言語に揃えるため、検証者のシステムプロンプトは、この英語の固定文を埋め込まず、理由と同じ言語で次の手順を書くよう求めます。この文は案内の参考表現です。
 */
export const GOAL_INFEASIBLE_NEXT_STEP =
  'The objective cannot be satisfied as written; edit or replace the Goal with an objective the evidence allows before resuming it.';

export function validateGoalProposalReason(reason: string): string | null {
  if (!reason.trim()) return 'Goal proposal reason must not be empty';
  if ([...reason].length > GOAL_PROPOSAL_REASON_MAX_CHARACTERS) {
    return `Goal proposal reason exceeds ${GOAL_PROPOSAL_REASON_MAX_CHARACTERS} characters`;
  }
  if (
    new TextEncoder().encode(reason).byteLength > GOAL_PROPOSAL_REASON_MAX_BYTES
  ) {
    return `Goal proposal reason exceeds ${GOAL_PROPOSAL_REASON_MAX_BYTES} UTF-8 bytes`;
  }
  return null;
}

/** Upper bound on a pause reason, which a user reads in a card. （ユーザーがカードで読む、一時停止の理由の長さの上限です。） */
export const GOAL_PAUSE_REASON_MAX_CHARACTERS = 500;

export function validateGoalPauseReason(reason: string): string | null {
  if (!reason.trim()) return 'Goal pause reason must not be empty';
  // The bound is in code points, but UTF-16 length is an upper bound on the
  // code-point count, so a short string is legal without counting at all.
  // Only a candidate that could still be over gets walked, and the walk stops
  // one past the limit -- this route is network-reachable and synchronous on
  // the CLI's event loop, so the work has to scale with the limit rather than
  // with whatever the caller sent.
  //
  // 日本語
  // 上限はコードポイント単位です。UTF-16 の長さはコードポイントの数の上限になるので、
  // 十分短い文字列は、コードポイントを数えず受け入れられます。
  // まだ上限を超えている可能性がある候補だけを走査し、上限を1つ超えた時点で止めます。
  // この経路はネットワークから到達でき、CLI のイベントループで同期的に実行します。
  // そのため処理量は、呼び出し元が送った文字列全体の長さではなく、
  // 上限に比例する必要があります。
  if (reason.length > GOAL_PAUSE_REASON_MAX_CHARACTERS) {
    let codePoints = 0;
    for (const _codePoint of reason) {
      if (++codePoints > GOAL_PAUSE_REASON_MAX_CHARACTERS) {
        return `Goal pause reason exceeds ${GOAL_PAUSE_REASON_MAX_CHARACTERS} characters`;
      }
    }
  }
  return null;
}

/**
 * The pause reasons every host shares.
 *
 * They are constants rather than per-host prose so that the same event reads
 * the same way in the TUI card, `/goal`, an ACP client, and a headless
 * `goal_state` event -- and so a test can assert on the event rather than on
 * one host's wording.
 *
 * 日本語
 * 全ホストで共用する一時停止の理由です。
 * ホスト別の文言にせず定数化します。同じ事象を TUI のカード、`/goal`、ACP クライアント、ヘッドレスの `goal_state` イベントで同じ表現にし、テストが特定のホストの文言ではなく事象自体を検証できるようにします。
 */
export const GOAL_PAUSE_REASON_USER_INTERRUPT =
  'Interrupted by the user. Run /goal resume to continue.';
export const GOAL_PAUSE_REASON_COMMAND = 'Paused with /goal pause.';
export const GOAL_PAUSE_REASON_SESSION_TOKEN_LIMIT =
  'The session token limit was exceeded before the model request. Start a new session or increase sessionTokenLimit in settings.json before resuming the Goal.';
export const GOAL_PAUSE_REASON_STOP_HOOK_CAP =
  'A Stop hook blocked this session too many times in a row. Run /goal resume to continue.';
/**
 * A session that began closing while its Goal turn was in flight. The close
 * can still be abandoned -- a drain timeout or a failed flush releases the
 * gate and the session keeps serving -- so this states what is durably true
 * at the moment of the stop rather than asserting the session is gone.
 *
 * 日本語
 * ゴールのターンを実行中に終了処理を始めたセッションです。処理の待機がタイムアウトしたり、書き出しに失敗して制限を解除したりすると、終了を断念してセッションが引き続き要求を扱う場合があります。ここではセッションがすでに消えたとはせず、停止時点で確実な状態を示します。
 */
export const GOAL_PAUSE_REASON_SESSION_DISPOSED =
  'The session started closing before the turn finished. Run /goal resume to continue.';
/**
 * A Managed session blocked after a Runtime tool call ended without a known
 * outcome. It refuses every later turn, including a `/goal` slash command,
 * and a Goal resumed another way pauses again at once, so this names no
 * command to resume with.
 *
 * 日本語
 * Runtime のツール呼び出しが結果不明のまま終了し、ブロックされた Managed セッションです。`/goal` スラッシュコマンドも含めて後続ターンをすべて拒否します。別経路でゴールを再開してもすぐ一時停止するため、ここでは再開用のコマンドを示しません。
 */
export const GOAL_PAUSE_REASON_MANAGED_SESSION_BLOCKED =
  'The session is blocked because a Runtime tool call ended without a known outcome, so no Goal turn can run in it.';
/**
 * A headless run that ended while its Goal was still going. It is not a
 * failure, and it must not tell the reader to run a slash command in a
 * process that has already exited.
 *
 * 日本語
 * ゴールが進行中のまま終了したヘッドレス実行です。失敗として扱わず、すでに終了したプロセスでスラッシュコマンドを実行するよう案内しません。
 */
export const GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED =
  'The headless run finished before the Goal did. Resume the Goal in a later run.';
/**
 * A Goal whose autonomous turns stopped producing anything to judge. The
 * next step is the user's: resume to try the same objective again, or edit
 * it into one the model can act on and then resume it -- editing alone
 * leaves a paused Goal paused.
 *
 * Runtime-emitted and headless-reachable, so it names no slash command; and
 * it says "nothing to judge" rather than "no tool results", because
 * `get_goal` and `update_goal` results are recorded but deliberately do not
 * count as progress.
 *
 * 日本語
 * 自律ターンで判定対象を出さなくなったゴールです。次の行動はユーザーが選びます。同じ目的で再開するか、モデルが行動できる形に目的を直したうえで再開します。編集するだけでは一時停止のままです。
 * ランタイムが発行し、ヘッドレス実行でも到達するので、スラッシュコマンドは案内しません。`get_goal` と `update_goal` の結果は記録するものの、意図的に進捗として数えないため、「ツール結果がない」ではなく「判定する内容がない」と説明します。
 */
export const GOAL_PAUSE_REASON_NO_PROGRESS =
  'Three Goal turns in a row recorded nothing to judge and no proposal. Resume the Goal to try again, or edit its objective into one the model can act on and then resume it.';

function truncateGoalPauseReason(reason: string): string {
  const codePoints = [...reason];
  return codePoints.length <= GOAL_PAUSE_REASON_MAX_CHARACTERS
    ? reason
    : `${codePoints.slice(0, GOAL_PAUSE_REASON_MAX_CHARACTERS - 1).join('')}\u2026`;
}

/** The pause reason for a Goal turn that failed rather than being stopped. （停止されたのではなく、失敗したゴールターンの一時停止理由です。） */
export function goalPauseReasonForFailure(message: string): string {
  const detail = message.trim();
  return truncateGoalPauseReason(
    detail
      ? `The Goal turn could not finish: ${detail}. Run /goal resume to continue.`
      : 'The Goal turn could not finish. Run /goal resume to continue.',
  );
}

/**
 * The pause reason for a terminal proposal the verifier gave no verdict on:
 * it timed out, the side query failed, or its answer was not a verdict.
 *
 * 日本語
 * 検証者が終端への遷移の提案を判定できなかった場合の一時停止理由です。タイムアウト、サイドクエリの失敗、または回答が判定の形式でない場合です。
 */
export function goalPauseReasonForVerifierFailure(message: string): string {
  const detail = message.trim();
  return truncateGoalPauseReason(
    detail
      ? `The Goal verifier could not judge the proposal: ${detail}. Run /goal resume to continue.`
      : 'The Goal verifier could not judge the proposal. Run /goal resume to continue.',
  );
}

/**
 * The pause reason for a headless Goal turn that died with an error. Same
 * register as `GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED` -- it names the failure
 * without claiming the run ended cleanly, and without pointing at a slash
 * command in a process that has already exited.
 *
 * 日本語
 * エラーで終了したヘッドレスのゴールターンの一時停止理由です。`GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED` と文体を揃えます。正常終了とせず失敗を示し、すでに終了したプロセスでスラッシュコマンドを実行するよう案内しません。
 */
export function goalPauseReasonForHeadlessFailure(message: string): string {
  const detail = message.trim();
  return truncateGoalPauseReason(
    detail
      ? `The headless run stopped: ${detail}. Resume the Goal in a later run.`
      : 'The headless run stopped before the Goal turn finished. Resume the Goal in a later run.',
  );
}

/** The pause reason for a headless run that hit one of its own budgets. （ヘッドレス実行自体のいずれかの予算に達した場合の一時停止理由です。） */
export function goalPauseReasonForRunBudget(budget: string): string {
  const detail = budget.trim();
  return truncateGoalPauseReason(
    detail
      ? `The headless run stopped at its ${detail} budget. Resume the Goal in a later run.`
      : 'The headless run stopped at a budget. Resume the Goal in a later run.',
  );
}

export type GoalStateCause =
  | 'create'
  | 'replace'
  | 'edit'
  | 'pause'
  | 'resume'
  | 'turn_finished'
  /**
   * @deprecated Legacy value: written by builds that compressed evidence into
   * checkpoints. Nothing writes it any more; it stays so their records parse
   * and so replay can still fold their bookkeeping rewrites away.
   *
   * 証拠をチェックポイントに圧縮していたビルドが書いた旧形式の値です。現在は書き込みません。当時のレコードを解析し、履歴再生で管理用の書き直しを省けるように残します。
   */
  | 'checkpoint'
  | 'verifier_accept'
  | 'verifier_reject'
  | 'complete'
  | 'blocked'
  | 'usage_limited'
  | 'clear'
  | 'migrated';

/**
 * What a runtime broadcast carries beyond the snapshot and its cause.
 *
 * `restore()` republishes recovered state with the cause of the record it was
 * recovered from, so a subscriber that counts transitions cannot otherwise
 * tell that broadcast from the live one that first produced it, and would
 * count the same `create` or `usage_limited` again on every resume.
 *
 * 日本語
 * スナップショットと原因に加えて、ランタイムの配信イベントに含まれる情報です。
 * `restore()` は、復元元のレコードが持つ原因と一緒に、復元した状態を再配信します。この情報がなければ、遷移を数える購読側は発生時の配信と復元後の配信を区別できず、再開のたびに同じ `create` や `usage_limited` を重複して数えます。
 */
export interface GoalBroadcastMeta {
  /** True only on the broadcast that republishes restored state. （復元した状態を再配信するイベントでのみ true です。） */
  replayed: boolean;
}

export interface GoalStateRecordPayloadV2 {
  v: typeof GOAL_STATE_VERSION;
  cause: GoalStateCause;
  snapshot: GoalSnapshotV2;
  blockedAudit?: {
    fingerprint: string;
    count: number;
    turnIds: string[];
  };
}
