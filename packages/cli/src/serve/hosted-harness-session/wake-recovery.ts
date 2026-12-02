/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型 Harness セッションの「ウェイク（wake）入力」に関する判定と、
// ウェイクターンがクラッシュした後始末（aftermath）を担う。
// - ウェイク入力: ユーザー入力以外で自動的にターンを起こす入力（モニター通知、チャネル入力、自動化、
//   子エージェント通知、セッションメッセージ、ループ、PR イベント）。wake-scheduler.ts の
//   「ウェイクポンプ（wake pump）」が順番に実行する。
// - ジャーナル（管理セッションの永続イベント列: input.accepted / turn.settled 等）を読んで、
//   未完了（unsettled）入力・保留中ウェイク入力・パーク（park: チェックポイントが待機状態で止まっている状態）を判定する。
// - settleCrashedWakeTurnAftermath(): クラッシュしたウェイクターンのツール実行停止・リース解放・
//   ターン結果の記録までを冪等（idempotent）に行う。
// 主な呼び出し元: wake-scheduler.ts、session-open.ts、session-suspension.ts、turn.ts、
//   takeover-routes.ts、automation-routes.ts、packages/cli/src/serve/hosted-harness-session.ts。
import { AUTOMATION_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import { CHANNEL_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { PR_EVENT_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-pr-watch-operations.js';
import {
  assertManagedSessionDurableRef,
  isChildNotificationSource,
  type ManagedSessionEvent,
  ManagedSessionRecordError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { SessionTranscriptChangedError } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { randomUUID } from 'node:crypto';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import { readHostedInput } from '../hosted-input.js';
import { LOOP_INPUT_SOURCE } from '../hosted-loop-session.js';
import { wakeHasPriorAttempt } from '../hosted-monitor-wake.js';
import {
  answerCommittedTurnCalls,
  isDurableBlockedVerdict,
  originalRuntimeBroker,
  RecoveryDeclined,
  settleParkedTurnCancelled,
  stopParkedRuntimeExecutions,
} from '../hosted-runtime-recovery.js';
import { SESSION_MESSAGE_INPUT_SOURCE } from '../hosted-session-message-session.js';
import { endHostedAction } from '../hosted-tool-approval.js';
import { excludedHostedPrompts } from '../hosted-turn-history.js';
import {
  enqueueHostedWakeContinuation,
  isHostedWakeContinuationId,
  readHostedWakeContinuation,
} from '../hosted-wake-continuation.js';
import {
  type PendingSessionInput,
  pendingSessionInputs,
} from '../hosted-wake-intake.js';
import {
  type HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
  HostedWorkspaceBrokerRejection,
} from '../hosted-workspace-broker.js';
import type { HostedSession } from './session-state.js';

/**
 * How long a route that settles a crashed wake input outside the pump (a
 * `reconcile_run` repair, a message stop) waits for a pump pass in
 * flight. The load's pass over a crashed input is its reads, its
 * transcript projection and the aftermath's Broker and Store calls. A
 * pass still running after this (a live turn, or a slow Store or Broker)
 * keeps the pump, and the route answers without settling. Well inside the
 * control plane's 30 s request timeout, which the settle itself still has
 * to fit in.
 *
 * 日本語
 * ポンプの外でクラッシュしたウェイク入力を決着させるルート（`reconcile_run` による修復、メッセージ停止）が、
 * 実行中のポンプのパスを待つ時間。クラッシュ入力に対する load のパスは、読み取り、トランスクリプトの
 * 投影（projection）、後始末での Broker と Store の呼び出しから成る。この時間を過ぎてもパスが続いている場合
 * （実行中のターン、または遅い Store/Broker）はポンプに任せ、ルートは決着させずに応答する。
 * コントロールプレーンの 30 秒の要求タイムアウトより十分短く、決着処理自体もその中に収める必要がある。
 * 【補足】automation-routes.ts と interaction-routes.ts で使われる。
 */
export const HOSTED_WAKE_PASS_WAIT_MS = 10_000;

// 【補足】ジャーナルから直近 40 件のユーザー系入力（hosted-harness / ループ）を取り出し、
// promptId → 本文テキスト の Map を返す。分類器（classifier: 自動承認判定など【推測】）が
// ユーザーの意図を参照するために使う。呼び出し元: turn.ts、takeover-routes.ts、hosted-harness-session.ts。
// Promise.all で各入力の本文読み込みを並列に行う。
export async function readHostedClassifierUserText(
  session: HostedSession,
): Promise<ReadonlyMap<string, string>> {
  const accepted = session.managed.authority
    .eventsInSequenceRange(1, session.managed.authority.committedSequence)
    .filter(
      (event) =>
        event.kind === 'input.accepted' &&
        (event.payload['source'] === 'hosted-harness' ||
          event.payload['source'] === LOOP_INPUT_SOURCE),
    )
    .slice(-40);
  return new Map(
    await Promise.all(
      accepted.map(async (event) => {
        const promptId = String(event.payload['inputId']);
        if (event.payload['source'] === LOOP_INPUT_SOURCE) {
          // A loop continuation's prompt lives in its input envelope, not the
          // hosted-harness parts format readHostedInput parses. Carry it so a
          // fired tick's successor arm is vetted against its own prompt.
          //
          // 日本語
          // ループ継続のプロンプトは入力エンベロープ内にあり、readHostedInput が解析する hosted-harness の
          // parts 形式ではない。これを持ち回ることで、発火したティックの後続アーム（次回予約）が
          // そのティック自身のプロンプトに照らして検査されるようにする。
          // 【補足】読めない/壊れている場合は空文字列にフォールバックする。
          let text = '';
          try {
            const ref = assertManagedSessionDurableRef(
              event.payload['contentRef'],
              'loop wakeup input',
            );
            const body = JSON.parse(
              (await session.managed.resources.read(ref)).toString('utf8'),
            ) as { text?: unknown };
            if (typeof body.text === 'string') text = body.text;
          } catch {
            text = '';
          }
          return [promptId, text] as const;
        }
        return [
          promptId,
          (await readHostedInput(session.managed, promptId, '')).text,
        ] as const;
      }),
    ),
  );
}

export function hasAcceptedInput(
  session: HostedSession,
  promptId: string,
): boolean {
  return acceptedInputSequence(session, promptId) !== undefined;
}

/** The journal sequence of the input's own admission event: the watermark
 * from which every event of that input's Turn follows.
 *
 * 日本語
 * その入力自身の受理イベント（input.accepted）のジャーナル連番。その入力のターンのイベントはすべて
 * この位置（ウォーターマーク）以降に続く。
 * 【補足】同じ inputId が複数回あれば最後のものを返す。無ければ undefined。 */
export function acceptedInputSequence(
  session: HostedSession,
  promptId: string,
): number | undefined {
  const authority = session.managed.authority;
  let sequence: number | undefined;
  for (const event of authority.eventsInSequenceRange(
    1,
    authority.committedSequence,
  )) {
    if (
      event.kind === 'input.accepted' &&
      event.payload['inputId'] === promptId
    )
      sequence = event.sequence;
  }
  return sequence;
}

// 【補足】ジャーナルとチャット記録（ChatRecord）を突き合わせ、応答済みでない（履歴から除外すべき）
// プロンプト ID の集合を返す。実体は hosted-turn-history.ts の excludedHostedPrompts()。
export function unansweredPrompts(
  session: HostedSession,
  records: readonly ChatRecord[],
): Set<string> {
  const authority = session.managed.authority;
  return excludedHostedPrompts(
    authority.eventsInSequenceRange(1, authority.committedSequence),
    records,
  );
}

/** Which input sources ride the wake pump — the one predicate the probe,
 * the park guard, the pump's pick and the wake-owned classifier share:
 * a monitor notification, a channel input, an H6 automation input, and a child
 * acceptance notification of either child Session kind alike (child
 * runs park as Turns, never here; #13803 widened the child source to
 * the record's own kind, `child_agent` or `workflow`).
 *
 * 日本語
 * どの入力ソースがウェイクポンプに乗るか。プローブ、パークガード、ポンプの選択、ウェイク所有の分類器が
 * 共有する唯一の判定: モニター通知、チャネル入力、H6 自動化入力、そしてどちらの種類の子セッションでも
 * 同様に子の受理通知（子の実行はターンとしてパークし、ここには来ない。#13803 で子のソースはレコード
 * 自身の種類 `child_agent` または `workflow` に広げられた）。
 * 【注意: 実装との差異】実装ではさらにセッションメッセージ・ループ・PR イベントも含む（英語コメントは列挙しきれていない）。 */
export function isWakeInputSource(source: string): boolean {
  return (
    source === 'monitor' ||
    source === CHANNEL_INPUT_SOURCE ||
    source === AUTOMATION_INPUT_SOURCE ||
    isChildNotificationSource(source) ||
    source === SESSION_MESSAGE_INPUT_SOURCE ||
    source === LOOP_INPUT_SOURCE ||
    source === PR_EVENT_INPUT_SOURCE
  );
}

/** The oldest pending wake input, as the pump's
 * own read order sees it.
 *
 * 日本語
 * ポンプ自身の読み取り順で見た、最も古い保留中ウェイク入力。
 * 【補足】戻り値の型は推論（PendingSessionInput | undefined）。呼び出し元: automation-routes.ts。 */
export function firstPendingWakeInput(session: HostedSession) {
  const authority = session.managed.authority;
  return pendingSessionInputs(
    authority.eventsInSequenceRange(1, authority.committedSequence),
  ).find((input) => isWakeInputSource(input.source));
}

/**
 * The pending wake input a crash aftermath should target: the one that
 * carries a prior attempt. The pump may have skipped an older not-yet-due
 * input to run a later due one, so the attempted wake is not necessarily the
 * first by journal order; recovering the wrong one leaves the real crash
 * blocked. Falls back to the first pending wake when none has an attempt.
 *
 * 日本語
 * クラッシュの後始末が対象にすべき保留中ウェイク入力、つまり過去の試行（attempt）を持つもの。
 * ポンプはまだ期限前の古い入力を飛ばして後の期限到来済み入力を実行することがあるので、試行済みの
 * ウェイクがジャーナル順で先頭とは限らない。違う入力を回復すると本当のクラッシュがブロックされたまま残る。
 * 試行を持つものが無ければ最初の保留ウェイクにフォールバックする。
 */
export async function attemptedPendingWakeInput(session: HostedSession) {
  const authority = session.managed.authority;
  const pending = pendingSessionInputs(
    authority.eventsInSequenceRange(1, authority.committedSequence),
  ).filter((input) => isWakeInputSource(input.source));
  if (pending.length === 0) return undefined;
  const projected = await session.managed.sink.project();
  return (
    pending.find((input) => wakeHasPriorAttempt(projected, input.turnId)) ??
    pending[0]
  );
}

/** H4f × H4d-b: a stopped run's message inputs never start a turn; the
 * relay's stop settles them.
 *
 * 日本語
 * 停止された実行のメッセージ入力はターンを開始しない。それらはリレーの停止処理が決着させる。
 * 【補足】`Pick<HostedSession, 'messagesStopped'>` は必要なプロパティだけを要求する型（テストで軽いオブジェクトを渡せる）。 */
export function isStoppedMessage(
  session: Pick<HostedSession, 'messagesStopped'>,
  source: string | undefined,
): boolean {
  return (
    session.messagesStopped === true && source === SESSION_MESSAGE_INPUT_SOURCE
  );
}

/**
 * The wake pump's pick over the committed prefix: the first deliverable wake
 * input due at `now` and the earliest future notBefore it skips. Deferral is
 * per input, not head-of-line.
 *
 * 日本語
 * 確定済みプレフィックス（committed prefix）に対するウェイクポンプの選択: `now` 時点で期限到来済みの
 * 配信可能な最初のウェイク入力と、飛ばした入力のうち最も早い将来の notBefore。延期は入力ごとであり、
 * 先頭の入力が後続を塞ぐ（head-of-line ブロッキング）ことはない。
 * 【補足】earliestDeferred は wake-scheduler.ts が次回タイマーを仕掛ける時刻として使う。
 * `first ??= input` は「first が未設定のときだけ代入」（最初の 1 件だけ記録）。
 */
export function pickWakeInputs(
  session: HostedSession,
  now: number,
): { first?: PendingSessionInput; earliestDeferred?: number } {
  const authority = session.managed.authority;
  let first: PendingSessionInput | undefined;
  let earliestDeferred: number | undefined;
  for (const input of pendingSessionInputs(
    authority.eventsInSequenceRange(1, authority.committedSequence),
  )) {
    if (
      !isWakeInputSource(input.source) ||
      isStoppedMessage(session, input.source)
    ) {
      continue;
    }
    if (input.notBefore !== null && input.notBefore > now) {
      if (earliestDeferred === undefined || input.notBefore < earliestDeferred)
        earliestDeferred = input.notBefore;
      continue;
    }
    first ??= input;
  }
  return { first, earliestDeferred };
}

/**
 * Where the control plane delivers wake inputs at their due time, it owns
 * only deferred, unattempted ones. A due input is the pump's to run now, a
 * stopped run's message waits for the relay's stop, and an attempted or
 * non-wake input keeps its existing recovery.
 *
 * 日本語
 * コントロールプレーンがウェイク入力を期限時刻に配信する構成では、コントロールプレーンが所有するのは
 * 延期中で未試行のものだけ。期限到来済みの入力は今ポンプが実行すべきもの、停止された実行のメッセージは
 * リレーの停止を待ち、試行済みまたはウェイク以外の入力は既存の回復手順に従う。
 * 【補足】true のとき、このプロセスはその入力のためにローカルのタイマーを持たずに休止（suspend）できる
 * （呼び出し元: session-suspension.ts、hosted-harness-session.ts）。
 */
export function wakeDispatchOwnsInput(
  session: Pick<HostedSession, 'messagesStopped'>,
  input: PendingSessionInput,
  projected: ReadonlyArray<{ readonly daemonPromptId?: string }>,
  now: number,
): boolean {
  return (
    isWakeInputSource(input.source) &&
    !isStoppedMessage(session, input.source) &&
    input.notBefore !== null &&
    input.notBefore > now &&
    !wakeHasPriorAttempt(projected, input.turnId)
  );
}

/**
 * Whether a still-pending wake input holds the Session's checkpoint
 * parked at `await_runtime` with in-progress Runtime executions: the
 * crash residue that makes every later turn die at "not a model-start
 * phase" until its aftermath runs. A queued input can never match (its
 * turnId only reaches the checkpoint once an attempt runs), so the read
 * alone is proof enough.
 *
 * 日本語
 * まだ保留中のウェイク入力が、セッションのチェックポイントを `await_runtime` でパークさせたまま、
 * 実行中（in_progress）のランタイム実行を抱えているか。これはクラッシュの残骸で、後始末が走るまで以降の
 * すべてのターンが "not a model-start phase" で失敗する。キュー待ちの入力は決して一致しない
 * （その turnId は試行が走って初めてチェックポイントに載る）ので、この読み取りだけで十分な証拠になる。
 * 【補足】手順: 1) 保留ウェイク入力の turnId 集合を作る 2) 実行許可（harnessRunAuthorization）を読む
 * 3) runnable でチェックポイントの turnId が集合に含まれ、runtime 由来の in_progress ツールがあれば true。
 * 呼び出し元: turn.ts（ターン開始前の判定）。
 */
export async function hasPendingWakePark(
  session: HostedSession,
): Promise<boolean> {
  const authority = session.managed.authority;
  const pending = new Set(
    pendingSessionInputs(
      authority.eventsInSequenceRange(1, authority.committedSequence),
    )
      .filter((input) => isWakeInputSource(input.source))
      .map((input) => input.turnId),
  );
  if (pending.size === 0) return false;
  const authorization = await authority.harnessRunAuthorization();
  if (authorization.status !== 'runnable') {
    // A durable blocked verdict is no park to this probe; an erased one
    // (a store fault read as `missing_state` with its message) read the
    // checkpoint NOT AT ALL — keep the retriable refusal instead of
    // answering "no park" over state nobody read.
    //
    // 日本語
    // 永続的な blocked 判定はこのプローブにとってパークではない。消去された判定（ストア障害が
    // メッセージ付きの `missing_state` として読まれたもの）はチェックポイントを「まったく」読めていない。
    // 誰も読んでいない状態について「パーク無し」と答える代わりに、再試行可能な拒否（例外）を維持する。
    if (
      authorization.status === 'blocked' &&
      !isDurableBlockedVerdict(authorization)
    ) {
      throw new ManagedSessionRecordError(
        `wake park probe read no durable checkpoint verdict: ${authorization.reason}${authorization.message === undefined ? '' : ` (${authorization.message})`}`,
      );
    }
    return false;
  }
  const parked = authorization.checkpoint.identity.turnId;
  if (parked === null || !pending.has(parked)) {
    return false;
  }
  return (authorization.checkpoint.tools?.items ?? []).some(
    (item) => item.state === 'in_progress' && item.outcomeSource === 'runtime',
  );
}

/**
 * The adopt refusals that mean the wake session is released or mid-release
 * (RELEASING), never a live one to stop: a cold Broker answers
 * `runtime_session_not_acquirable` from the persisted row, while the live
 * Broker that still holds the session in process answers
 * `runtime_session_not_ready`. Either way only an explicit release can
 * finish the lease, so neither may fail the aftermath before it.
 *
 * 日本語
 * ウェイクセッションが解放済みまたは解放途中（RELEASING）であり、停止すべき生きたセッションでは
 * ないことを意味する adopt（引き継ぎ）拒否。コールドな Broker は永続化された行から
 * `runtime_session_not_acquirable` を返し、まだプロセス内でセッションを保持している生きた Broker は
 * `runtime_session_not_ready` を返す。いずれにせよリースを終わらせられるのは明示的な解放だけなので、
 * どちらもそれより前に後始末を失敗させてはならない。
 */
function isReleasedOrReleasingAdoptRefusal(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    cause.status === 409 &&
    ['runtime_session_not_ready', 'runtime_session_not_acquirable'].includes(
      String(cause.code),
    )
  );
}

/**
 * The full aftermath of a wake turn that died inside its attempt, keyed
 * on the journal and the checkpoint — never on which settle ran before it:
 * its run fails with the execution unknown, a checkpoint parked at
 * `await_runtime` stops its Runtime executions and commits their results
 * cancelled, the wake session hands the Workspace lease back, and only
 * then the input's own `turn_result` consumes it, so a reload can never
 * re-classify the same crash. Retry-safe: every step reads the durable
 * state first, so a pass whose predecessor died halfway does only what
 * remains, and a surplus lease release is the idempotent direction — the
 * Broker answers an already-released session as released, while a skipped
 * release keeps the Workspace mount for every Session on it. 'pending'
 * means something could not be proved settled: the caller keeps what
 * blocks later turns rather than letting one run against the park.
 *
 * 日本語
 * 試行の途中で死んだウェイクターンの後始末一式。どの決着処理が先に走ったかではなく、ジャーナルと
 * チェックポイントだけを根拠にする: その実行（run）を「実行状況不明」で失敗にし、`await_runtime` で
 * パークしたチェックポイントはランタイム実行を停止してその結果をキャンセル済みとして確定し、ウェイク
 * セッションはワークスペースのリースを返し、その後で初めて入力自身の `turn_result` が入力を消費する。
 * これにより再ロードで同じクラッシュを再分類することは決してない。再試行安全: 各ステップはまず
 * 永続状態を読むので、前回のパスが途中で死んでいても残りだけを行う。余分なリース解放は冪等な方向
 * （Broker は解放済みセッションに「解放済み」と答える）であり、逆に解放を飛ばすとワークスペースの
 * マウントが、そのワークスペース上の全セッションのために残り続けてしまう。'pending' は何かが決着済みと証明できなかったことを意味し、
 * 呼び出し元はパークに逆らってターンを走らせるのではなく、後続ターンをブロックしているものを維持する。
 *
 * 【補足】処理の流れ:
 * 1. 試行の痕跡が無ければ（まだ走っていない入力）何もせず 'pending'。
 * 2. 自動化の実行を「失敗・結果不明」で決着させる。
 * 3. 実行許可を読み、消去された判定なら例外（フェイルクローズ）。
 * 4. Broker 設定があり、チェックポイントがこのターンなら:
 *    a. in_progress のランタイム実行があれば adopt → 停止 → キャンセル結果を確定（最大 3 回再試行）。
 *    b. ランタイム項目があれば毎回 adopt → release（held なら heldRuntimeTurns に登録）。
 * 5. 承認待ち（await_action）なら承認要求をキャンセルし、永続待機を進める。
 * 6. 確定済みだが未応答のツール呼び出しに応答を付ける。
 * 7. 必要なら継続入力（continuation）を積み、turn_result（error/cancelled）を書いて入力を消費する。
 * 呼び出し元: wake-scheduler.ts のポンプ、hosted-harness-session.ts。
 */
export async function settleCrashedWakeTurnAftermath(params: {
  session: HostedSession;
  sessionId: string;
  cwd: string;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
  turnId: string;
}): Promise<'settled' | 'pending'> {
  const { session, sessionId, cwd, brokerOptions, turnId } = params;
  try {
    // Only the aftermath of a turn that demonstrably died inside an
    // attempt: a queued input owes no recovery, and settling it now
    // would kill work that never ran.
    //
    // 日本語
    // 試行の中で死んだことが明らかなターンの後始末だけを行う。キュー待ちの入力に回復は不要であり、
    // 今それを決着させると一度も走っていない仕事を殺してしまう。
    if (!wakeHasPriorAttempt(await session.managed.sink.project(), turnId)) {
      return 'pending';
    }
    await session.automations?.settleRunFailedUnknown(turnId);
    const authorization =
      await session.managed.authority.harnessRunAuthorization();
    // An erased verdict read the checkpoint NOT AT ALL: settling this
    // crash over it would skip the stop/release or the wait's advance but
    // still consume the input, closing every retry channel the park has.
    // Fail closed — the caller's catch keeps the block and the input
    // pending.
    //
    // 日本語
    // 消去された判定はチェックポイントを「まったく」読めていない。その上でこのクラッシュを決着させると、
    // 停止/解放や待機の前進を飛ばしたまま入力だけを消費してしまい、パークが持つ再試行経路をすべて閉ざす。
    // フェイルクローズ（安全側に倒す）: 呼び出し元の catch がブロックと保留入力を維持する。
    if (
      authorization.status === 'blocked' &&
      !isDurableBlockedVerdict(authorization)
    ) {
      throw new ManagedSessionRecordError(
        `wake crash aftermath read no durable checkpoint verdict: ${authorization.reason}${authorization.message === undefined ? '' : ` (${authorization.message})`}`,
      );
    }
    if (brokerOptions !== undefined) {
      if (
        authorization.status === 'runnable' &&
        authorization.checkpoint.identity.turnId === turnId
      ) {
        const items = authorization.checkpoint.tools?.items ?? [];
        const runtimeItems = items.filter(
          (item) => item.outcomeSource === 'runtime',
        );
        let broker: HostedWorkspaceBroker | undefined;
        if (runtimeItems.some((item) => item.state === 'in_progress')) {
          // The same cross-retry honesty carry the takeover cancel drive
          // keeps: a stop that counted unobserved ids must hand them to the
          // settle, or a reclaimed record certifies as a witnessed
          // cancellation. Owned on the Session — a stop that throws after
          // counting is this channel's retry channel, and a per-pass local
          // would let the next pass certify the stop nobody observed.
          //
          // 日本語
          // テイクオーバーのキャンセル処理が保つのと同じ「再試行をまたいだ誠実さ」の持ち越し: 観測できなかった
          // ID を数えた停止は、それを決着処理に渡さなければならない。さもないと回収されたレコードが
          // 「目撃されたキャンセル」として証明されてしまう。セッション上で保持する理由: 数えた後に例外を
          // 投げた停止はこの経路の再試行経路であり、パスごとのローカル変数だと次のパスが誰も観測していない
          // 停止を証明してしまうため。
          const carried = new Set<string>(
            session.recoveryUnobserved?.get(turnId),
          );
          try {
            // A parked crash on a replacement Broker owns nothing until
            // adopted: status queries answer 404
            // runtime_session_not_found, a release 503
            // runtime_reconciliation_required. Adopt first, as the
            // passive takeover does — re-acquiring a READY session under
            // this same identity is idempotent server-side, and a 409
            // runtime_session_not_acquirable (a cold Broker) or
            // runtime_session_not_ready (a live Broker still holding the
            // session in process) refusal is exactly the already-released
            // (or mid-release) answer: nothing there remains to stop.
            //
            // 日本語
            // 代替 Broker 上のパークしたクラッシュは、adopt されるまで何も所有していない: 状態問い合わせは
            // 404 runtime_session_not_found、解放は 503 runtime_reconciliation_required を返す。
            // パッシブなテイクオーバーと同様にまず adopt する。同じ ID で READY のセッションを再取得するのは
            // サーバー側で冪等であり、409 runtime_session_not_acquirable（コールド Broker）または
            // runtime_session_not_ready（まだプロセス内でセッションを保持する生きた Broker）の拒否は、
            // まさに解放済み（または解放途中）という答えであり、停止すべきものは何も残っていない。
            const parkedBroker = await originalRuntimeBroker(
              session.managed,
              turnId,
              items,
              brokerOptions,
            );
            let adopted = true;
            try {
              await parkedBroker.acquire();
            } catch (cause) {
              if (!isReleasedOrReleasingAdoptRefusal(cause)) {
                throw cause;
              }
              adopted = false;
            }
            // The stop only makes sense on the session this pass
            // actually adopted: on a released (or mid-release) identity
            // every Broker read answers 404 runtime_session_not_found,
            // which is no RecoveryDeclined and would escape to the outer
            // catch as a failed pass — wedging the consume behind a poll
            // that can never answer. Skip it; the 409-aware release
            // block below still completes what the lease owes.
            //
            // 日本語
            // 停止はこのパスが実際に adopt したセッションに対してのみ意味がある: 解放済み（または解放途中）の
            // ID では Broker の読み取りはすべて 404 runtime_session_not_found を返し、これは RecoveryDeclined
            // ではないので外側の catch へ失敗パスとして抜け、決して応答しないポーリングの後ろに消費処理が
            // 詰まってしまう。だから飛ばす。下の 409 を考慮した解放ブロックが、リースに必要な処理を完了させる。
            if (adopted) {
              try {
                const stopped = await stopParkedRuntimeExecutions({
                  session: session.managed,
                  promptId: turnId,
                  brokerOptions,
                  carryUnobservedInto: carried,
                });
                broker = stopped.broker;
              } finally {
                persistRecoveryUnobserved(session, turnId, carried);
              }
            }
          } catch (cause) {
            // A decline is deterministic evidence read from the journal
            // (a shell under a hooks/MCP definition, a mismatched own
            // runtime route): retrying never changes it. Settle the
            // cancelled tool results and proceed to the consume anyway —
            // otherwise this Session wedges in an endless retry where a
            // user Turn's same park would get a typed terminal verdict.
            //
            // 日本語
            // 辞退（RecoveryDeclined）はジャーナルから読んだ決定的な証拠（hooks/MCP 定義下のシェル、
            // 不一致な自前ランタイムルートなど）であり、再試行しても変わらない。キャンセル済みツール結果を
            // 決着させ、そのまま消費へ進む。さもないと、ユーザーターンの同じパークなら型付きの最終判定を
            // 得られるところで、このセッションは終わりのない再試行に詰まってしまう。
            if (!(cause instanceof RecoveryDeclined)) throw cause;
            writeStderrLineSafe(
              `qwen serve: Hosted wake turn ${turnId} park is deterministically unrecoverable by the Broker; its cancelled tool results and run are settled anyway, and the wake session's lease stays the system's re-admitted kind: ${String(cause)}`,
            );
          }
          // The cancelled tool results journal like every route write: a
          // concurrent route claim can move the journal mid-write, and a
          // transcript-changed failure of one attempt is a retry, not a
          // drop, or the re-block loop this path exists to end comes back
          // with an unconsumed input.
          //
          // 日本語
          // キャンセル済みツール結果は他のルートの書き込みと同様にジャーナルに記録される: 並行するルートの
          // 請求が書き込み途中でジャーナルを動かすことがあり、ある試行の transcript-changed 失敗は破棄ではなく
          // 再試行とする。さもないと、この経路が終わらせるために存在する再ブロックのループが、未消費の入力とともに戻ってくる。
          // 【補足】最大 3 回、50ms・100ms と待ち時間を伸ばして再試行する。
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              const settleOutcome = await settleParkedTurnCancelled({
                session: session.managed,
                sessionId,
                cwd,
                promptId: turnId,
                unobserved: carried,
                broker,
                shell: session.shell,
              });
              // A settle that could not verify the park journaled nothing:
              // the release and the terminal record must not build on it —
              // the throw reaches the function catch, which answers
              // 'pending' for the retry.
              //
              // 日本語
              // パークを検証できなかった決着処理は何もジャーナルに記録していない: 解放と最終レコードは
              // それを前提にしてはならない。例外は関数の catch に届き、再試行のため 'pending' を返す。
              if (settleOutcome === 'not-runnable')
                throw new Error(
                  'Wake crash aftermath cannot verify the park (authorization not runnable).',
                );
              break;
            } catch (cause) {
              if (!(cause instanceof SessionTranscriptChangedError))
                throw cause;
              if (attempt === 2) throw cause;
              await new Promise((resolve) =>
                setTimeout(resolve, 50 * (attempt + 1)),
              );
            }
          }
        }
        // Release on every pass: the journal cannot say whether an
        // earlier pass's release landed after the checkpoint moved on.
        // A refused adopt is NOT proof of one — a session mid-release
        // (RELEASING) refuses it too: `runtime_session_not_acquirable` from
        // a cold Broker, `runtime_session_not_ready` from the live one that
        // still holds the session in process. Only the explicit release
        // below completes it; an already-released session answers that
        // same release idempotently as the released kind.
        //
        // 日本語
        // 解放は毎パス行う: 以前のパスの解放がチェックポイント移動後に届いたかどうかは、ジャーナルからは
        // 分からない。adopt が拒否されてもそれは解放済みの証拠ではない。解放途中（RELEASING）のセッションも
        // 拒否する（コールド Broker からは `runtime_session_not_acquirable`、まだセッションをプロセス内に
        // 持つ生きた Broker からは `runtime_session_not_ready`）。それを完了させるのは下の明示的な解放だけで、
        // 解放済みのセッションは同じ解放に冪等に「解放済み」と答える。
        if (runtimeItems.length > 0) {
          try {
            broker ??= await originalRuntimeBroker(
              session.managed,
              turnId,
              items,
              brokerOptions,
            );
            try {
              await broker.acquire();
            } catch (cause) {
              if (!isReleasedOrReleasingAdoptRefusal(cause)) {
                throw cause;
              }
            }
            await broker.release();
          } catch (cause) {
            // A wake turn that started a background run leaves that Runtime
            // held by design, so the routine release refuses
            // `runtime_session_held`. That is the designed hold, not an
            // aftermath failure: the run outlives the wake turn it started
            // on, and the Session's close owes the drain. Register the
            // obligation and go on settling the crashed wake's input. The
            // routine recovery is deliberately not turned into a drain, which
            // would stop a background run the user meant to keep (#13856
            // R1-28).
            //
            // 日本語
            // バックグラウンド実行を開始したウェイクターンは、設計上そのランタイムを保持したままにするので、
            // 通常の解放は `runtime_session_held` で拒否される。これは意図された保持であって後始末の失敗では
            // ない: その実行は開始元のウェイクターンより長生きし、セッションのクローズ時にドレインする義務がある。
            // その義務を登録して（heldRuntimeTurns）、クラッシュしたウェイク入力の決着を続ける。ユーザーが
            // 残すつもりのバックグラウンド実行を止めてしまうので、通常の回復をドレインにはあえて変えない。
            if (
              cause instanceof HostedWorkspaceBrokerRejection &&
              cause.status === 409 &&
              cause.code === 'runtime_session_held'
            ) {
              session.heldRuntimeTurns.add(turnId);
            } else if (cause instanceof RecoveryDeclined) {
              writeStderrLineSafe(
                `qwen serve: Hosted wake turn ${turnId} could not derive its wake session's Broker identity; its lease stays the system's re-admitted kind: ${String(cause)}`,
              );
            } else {
              throw cause;
            }
          }
        }
      }
    }
    // A turn that died waiting for a decision leaves the checkpoint at
    // await_action, where no later turn can start. The crash settles that
    // turn, so its ask ends cancelled and the wait advances, as a parked
    // prompt's cancellation takeover does.
    //
    // 日本語
    // 決定（承認）待ちの間に死んだターンは、チェックポイントを await_action に残し、以降のターンが開始
    // できなくなる。クラッシュがそのターンを決着させるので、その問い合わせはキャンセルで終わり、
    // パークしたプロンプトのキャンセル・テイクオーバーと同じく待機を前進させる。
    if (
      authorization.status === 'runnable' &&
      authorization.checkpoint.identity.turnId === turnId &&
      authorization.checkpoint.continuation.phase === 'await_action'
    ) {
      const requestId = authorization.checkpoint.approval?.requestId;
      if (
        requestId !== undefined &&
        session.managed.authority.action(requestId)?.state === 'requested'
      )
        await endHostedAction(
          session.managed,
          requestId,
          'cancelled',
          () => !session.managed.authority.writesStopped,
        );
      await createManagedHarnessHandle(session.managed).resolveDurableWait();
    }
    // The calls the dead attempt committed but never answered get their
    // answers by what committed before the Turn settles; core's orphan
    // repair would tell the next Turn's model to retry them.
    //
    // 日本語
    // 死んだ試行が確定したが応答しなかった呼び出しには、ターンが決着する前に、確定済みの内容に基づいて
    // 応答を付ける。さもないと core の孤児修復（orphan repair）が次のターンのモデルにそれらの再試行を指示してしまう。
    // 【補足】以下では、継続（continuation）ID なら元の通知ターン ID を引き、子エージェント側で通知が
    // キャンセル済みなら継続を積まずに 'cancelled' として記録する（v1 の公開子エージェント API の場合のみ）。
    await answerCommittedTurnCalls({
      session: session.managed,
      sessionId,
      cwd,
      promptId: turnId,
      children: session.childAgents,
      teams: session.teams,
      messages: session.messages,
      commands: session.commands,
    });
    const notificationId = isHostedWakeContinuationId(turnId)
      ? (await readHostedWakeContinuation(session.managed, turnId))
          .notificationTurnId
      : turnId;
    const sourceCancelled =
      session.publicChildAgentsVersion === 1 &&
      ((await session.childAgents?.cancelledNotification(turnId)) ||
        (await session.childAgents?.cancelledNotification(notificationId)));
    const continuationId = sourceCancelled
      ? undefined
      : await enqueueHostedWakeContinuation(session.managed, turnId);
    // Consume the crashed input: until its turnId settles, every reload
    // re-classifies it as recovery and re-blocks the Session over the
    // same crash (the journal-filter rule in the history builders then
    // keeps its prompt out of later turns). A concurrent route claim can
    // move the journal mid-write: the transcript-changed failure of one
    // attempt is a retry, not a drop, or the re-block loop this consumes
    // would come back.
    //
    // 日本語
    // クラッシュした入力を消費する: その turnId が決着するまで、再ロードのたびにそれを回復対象として
    // 再分類し、同じクラッシュでセッションを再ブロックしてしまう（その後は履歴ビルダーのジャーナル
    // フィルタ規則が、そのプロンプトを後続ターンから除外する）。並行するルートの請求が書き込み途中で
    // ジャーナルを動かすことがあり、ある試行の transcript-changed 失敗は破棄ではなく再試行とする。
    // さもないと、この消費が解消する再ブロックのループが戻ってくる。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await session.managed.sink.write({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId,
          timestamp: new Date().toISOString(),
          type: 'system',
          cwd,
          version: 'hosted-harness/1',
          subtype: 'turn_result',
          systemPayload: {
            promptId: turnId,
            state: sourceCancelled ? 'cancelled' : 'error',
            stopReason: sourceCancelled ? 'cancelled' : 'error',
            endedAt: Date.now(),
          },
        });
        break;
      } catch (cause) {
        if (!(cause instanceof SessionTranscriptChangedError)) throw cause;
        if (attempt === 2) throw cause;
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
    // The settle journaled durably, so retries re-derive the outcomes from
    // the journal and the carry has no more work.
    //
    // 日本語
    // 決着は永続的にジャーナルへ記録されたので、再試行はジャーナルから結果を導出し直せる。持ち越し集合にもう仕事はない。
    session.recoveryUnobserved?.delete(turnId);
    writeStderrLineSafe(
      `qwen serve: Hosted wake turn ${turnId} crash aftermath settled${continuationId === undefined ? '.' : `; continuation ${continuationId} is durable.`}`,
    );
    return 'settled';
  } catch (cause) {
    writeStderrLineSafe(
      `qwen serve: Hosted wake turn ${turnId} aftermath could not be settled: ${String(cause)}`,
    );
    return 'pending';
  }
}

// H3: a monitor notification input is never a parked Turn — the wake pump
// owns its consumption, so reopen and takeover arithmetic skips it exactly
// like the close path settles it model-free. H4b: the child run's
// acceptance notification is the same shape — its consumption rides the
// wake turn, so exempting only `monitor` here wedges the Session: the
// pending notification counts as an unsettled Turn on every load while
// the pump that would deliver it can never run. H6: an automation input
// rides the same pump and the same rules; H5: so does a channel input.
//
// 日本語
// H3: モニター通知の入力は決してパークしたターンではない。その消費はウェイクポンプが所有するので、
// 再オープンとテイクオーバーの計算は、クローズ経路がモデルなしで決着させるのとまったく同じようにそれを飛ばす。
// H4b: 子の実行の受理通知も同じ形で、その消費はウェイクターンに乗る。だからここで `monitor` だけを
// 除外するとセッションが詰まる: 保留中の通知が毎回の load で未決着ターンとして数えられる一方、
// それを届けるはずのポンプは決して走れない。H6: 自動化入力も同じポンプと同じ規則に乗る。H5: チャネル入力も同様。
/** The wake sources whose interrupted approval wait the pump resumes, so
 * the only ones whose wait may park (#18149 S4, S4b). Session-message
 * Turns keep their own settlement.
 *
 * 日本語
 * 中断された承認待ちをポンプが再開するウェイクソース。つまり待機がパークしてよい唯一のもの
 * （#18149 S4, S4b）。セッションメッセージのターンは独自の決着方法を持つ（ここには含めない）。 */
export function isResumableWakeSource(source: unknown): boolean {
  return (
    source === 'monitor' ||
    source === AUTOMATION_INPUT_SOURCE ||
    source === LOOP_INPUT_SOURCE ||
    source === CHANNEL_INPUT_SOURCE ||
    source === PR_EVENT_INPUT_SOURCE ||
    isChildNotificationSource(source)
  );
}

// 【補足】ジャーナルイベントがウェイクポンプ所有の入力受理かを判定する。ウェイクソースに加え、
// turnId が ':accept:notify' で終わる子通知も含める。unsettledInputsThrough() でこれらを除外する
// ことで、ポンプ所有の入力が「未決着のユーザーターン」と誤認されるのを防ぐ。
export function isWakeOwnedInput(event: ManagedSessionEvent): boolean {
  if (event.kind !== 'input.accepted') return false;
  if (isWakeInputSource(event.payload['source'] as string)) return true;
  const turnId = event.payload['turnId'];
  const source = event.payload['source'];
  return (
    isChildNotificationSource(source) &&
    typeof turnId === 'string' &&
    turnId.endsWith(':accept:notify')
  );
}

// H5/F5 follow-up: a channel input's parked turn is the wake pump's own,
// exactly like the unsettled-input arithmetic above treats it — including
// the file-history obligation the turn left behind. Naming this once
// keeps the load gate's exception aligned with the pump's ownership.
//
// 日本語
// H5/F5 フォローアップ: チャネル入力のパークしたターンは、上の未決着入力の計算と同じく、ウェイク
// ポンプ自身のものである（そのターンが残したファイル履歴の義務も含む）。これを一か所で定義することで、
// load ゲートの例外をポンプの所有範囲と一致させておける。【補足】PR イベント入力も同様に扱う。
export function isPumpOwnedToolTurn(
  session: HostedSession,
  turnId: string,
): boolean {
  const authority = session.managed.authority;
  return authority
    .eventsInSequenceRange(1, authority.committedSequence)
    .some(
      (event) =>
        event.kind === 'input.accepted' &&
        event.payload['turnId'] === turnId &&
        (event.payload['source'] === CHANNEL_INPUT_SOURCE ||
          event.payload['source'] === PR_EVENT_INPUT_SOURCE),
    );
}

// 【補足】連番 throughSequence までのジャーナルを走査し、受理されたがまだ turn.settled になっていない
// （ウェイク所有でない）入力の turnId 集合を返す。セッションオープン時の回復判定などに使う。
export function unsettledInputsThrough(
  session: HostedSession,
  throughSequence: number,
): Set<string> {
  const accepted = new Set<string>();
  const authority = session.managed.authority;
  for (const event of authority.eventsInSequenceRange(1, throughSequence)) {
    if (event.kind === 'input.accepted' && !isWakeOwnedInput(event))
      accepted.add(event.payload['turnId'] as string);
    if (event.kind === 'turn.settled')
      accepted.delete(event.payload['turnId'] as string);
  }
  return accepted;
}

export function hasUnsettledInput(
  session: HostedSession,
  throughSequence: number,
): boolean {
  return unsettledInputsThrough(session, throughSequence).size > 0;
}

export function unsettledInputs(session: HostedSession): Set<string> {
  return unsettledInputsThrough(
    session,
    session.managed.authority.committedSequence,
  );
}

// Recovery needs one unambiguous parked Turn; more than one fails closed.
// 回復には曖昧さのないパーク済みターンが 1 つだけ必要。2 つ以上ならフェイルクローズ（undefined を返す）。
export function unsettledPromptId(session: HostedSession): string | undefined {
  const unsettled = unsettledInputs(session);
  return unsettled.size === 1 ? [...unsettled][0] : undefined;
}

// A pruned-to-empty carry must persist as a delete, not as no write at
// all: an upsert-only write leaves the previous pass's stale set behind,
// and the next pass would journal a positively witnessed stop as
// unobservable.
//
// 日本語
// 空に刈り込まれた持ち越し集合は「書き込み無し」ではなく削除として永続化しなければならない: 上書き
// 追加のみの書き込みだと前回パスの古い集合が残り、次のパスが確かに目撃された停止を観測不能として
// ジャーナルに記録してしまう。
// 【補足】`??=` は左辺が null/undefined のときだけ代入する（Map を遅延生成）。
export function persistRecoveryUnobserved(
  session: HostedSession,
  turnId: string,
  carried: Set<string>,
): void {
  if (carried.size > 0)
    (session.recoveryUnobserved ??= new Map()).set(turnId, carried);
  else session.recoveryUnobserved?.delete(turnId);
}
