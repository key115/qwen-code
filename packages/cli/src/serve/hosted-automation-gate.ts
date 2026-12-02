/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The hosted Harness's side of a managed automation gate: before the
// funnel claims a run of a gated definition, the probe runs in the
// Workspace Runtime as one Tool v2 execution whose every identity is
// derived from the occurrence — the Runtime Session, the call id and the
// reservation reference — so a lost reply, a scanner re-drive or a Harness
// restart meets the Broker's receipt of the first execution instead of
// running the command again. See
// docs/design/2026-10-22-managed-automation-gate.md.
//
// 日本語
// Managed オートメーションのゲート（gate）の、Hosted ハーネス側の実装。ファネル（funnel）がゲート付き定義の
// 実行（run）を確保する前に、プローブ（probe: ゲート用のシェルコマンド）を Workspace Runtime 上で
// Tool v2 の 1 回の実行として走らせる。その実行の識別子 — Runtime セッション、呼び出し ID、予約参照 — は
// すべて発生（occurrence）から導出されるので、応答の喪失、スキャナーによる再駆動（re-drive）、ハーネスの
// 再起動が起きても、コマンドを再実行するのではなく、Broker が持つ最初の実行のレシート（receipt）に行き着く。
// docs/design/2026-10-22-managed-automation-gate.md を参照。
//
// 【補足】このファイルの役割（まとめ）: cron で起動される Managed オートメーションの各発生ごとに、
// 「モデルの Turn を起こすべきか」を判断するプローブを Runtime Broker 経由で「発生あたり厳密に 1 回」実行し、
// その結果（quiet / output / failed / blocked / unknown）を返すランナーと、派生 Runtime セッションの解放関数を作る。
// 呼び出し元: ./hosted-harness-session/session-open.ts でセッションごとに
// createHostedAutomationGateRunner() / createHostedAutomationGateRelease() が生成され、
// ./hosted-automation-session.ts の fire 処理から使われる。HostedAutomationGateHeld が投げられると
// スキャナー（制御面の AutomationScanner）が後で再試行する。
// 鍵となる考え方: 「一度でも開始（start）したかもしれないプローブは二度と開始しない」。分からない場合は
// 'unknown' と答えるか、HostedAutomationGateHeld で再試行させる。

import { createHash } from 'node:crypto';
import type { ManagedSessionKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { CronGateResult } from '@qwen-code/qwen-code-core/services/cron-gate.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerExecutionUnresolved,
  HostedWorkspaceBrokerRejection,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { isHostedWorkspaceShellProfile } from './hosted-workspace-profiles.js';
import {
  MANAGED_AUTOMATION_GATE_TIMEOUT_MS,
  MANAGED_AUTOMATION_GATE_TOOL,
  parseManagedAutomationGateResult,
} from './managed-automation-gate-tool.js';

/** The Runtime's answer, or `unknown` when it could not say either way. （Runtime の答え。どちらとも言えないときは `unknown`。） */
// 【補足】CronGateResult（packages/core/src/services/cron-gate.ts）は quiet（出力なし→発火スキップ）/
// output（出力あり→セッションを起こす）/ failed / blocked のユニオン。これに unknown を足している。
export type HostedAutomationGateResult =
  | CronGateResult
  | { kind: 'unknown'; reason: string };

export interface HostedAutomationGateRequest {
  readonly automationRunId: string;
  /** The definition revision the occurrence is pinned to. （その発生がピン留めされている定義リビジョン。） */
  readonly definitionRevision: number;
  readonly gate: string;
  readonly signal: AbortSignal;
}

/** A fire whose occurrence's Session is mid-flight: the scanner retries it. （発生のセッションが処理途中にある発火。スキャナーが再試行する。） */
// 【補足】中身の無いサブクラスだが、instanceof で「結果が未確定なので後で再試行」を判別するための目印になる。
export class HostedAutomationGateHeld extends Error {}

export type HostedAutomationGateRunner = (
  request: HostedAutomationGateRequest,
) => Promise<HostedAutomationGateResult>;

/** Probe starts remembered at most, oldest forgotten first. （記憶しておくプローブ開始の最大件数。古いものから忘れる。） */
const STARTED_CALLS_LIMIT = 1024;

// 【補足】Map は挿入順を保持するので、delete → set で「最新」に移動し、上限を超えたら先頭（最古）を消す。
// 登録（書き込み）順で古いものから捨てる上限付きの記憶（読み取りでは順序は変わらない）。値は Runtime 上の実行呼び出し ID。
function rememberStart(
  started: Map<string, string>,
  callId: string,
  executionCallId: string,
): void {
  started.delete(callId);
  started.set(callId, executionCallId);
  if (started.size > STARTED_CALLS_LIMIT) {
    started.delete(started.keys().next().value!);
  }
}

/**
 * The derived call id of one occurrence's probe under one definition
 * revision; path-safe for the Broker. A revision gets its own Session and
 * reservation, so an occurrence whose definition changed before it was
 * answered probes the command the definition now names, and the attempt
 * that finds its revision stale knows which Session to release.
 *
 * 日本語
 * ある定義リビジョンの下での、ある発生のプローブに対する導出済み呼び出し ID。Broker にとってパスとして
 * 安全な文字列。リビジョンごとに専用のセッションと予約を持つので、回答前に定義が変わった発生は、
 * 定義が今指しているコマンドをプローブする。また、自分のリビジョンが古くなったと気づいた試行は、
 * どのセッションを解放すべきかが分かる。
 *
 * 【補足】例: automationRunId が "run_abc"、リビジョン 3 なら "run_abc:gate:3"。
 * この ID から hostedRuntimeSessionId() で Runtime セッション ID も決定的に導出される（derivedBroker）。
 */
export function automationGateCallId(
  automationRunId: string,
  definitionRevision: number,
): string {
  return `${automationRunId}:gate:${definitionRevision}`;
}

export interface HostedAutomationGateRunnerOptions {
  readonly broker: HostedWorkspaceBrokerOptions;
  readonly sessionKey: ManagedSessionKey;
  /** The Session's tool profile as it stands when the probe is asked for. （プローブが要求された時点でのセッションのツールプロファイル。） */
  readonly toolProfile: () => unknown;
  /**
   * Probes started and not yet answered by a receipt, by derived call id,
   * with their execution. One map serves a Session's runner and release, so
   * a release can ask the Runtime about a record its probe left UNKNOWN.
   *
   * 日本語
   * 開始済みでまだレシートによる回答が無いプローブを、導出済み呼び出し ID ごとに、その実行 ID と共に保持する。
   * 1 つの Map をセッションのランナーと解放処理で共有するので、解放処理はプローブが UNKNOWN のまま
   * 残した記録について Runtime に問い合わせられる。
   */
  readonly startedProbes?: Map<string, string>;
}

// 【補足】発生の呼び出し ID から決定的に導出した Runtime セッション ID 用の Broker クライアントを作る。
// 同じ発生・同じリビジョンなら、何度試行しても同じ Runtime セッションを指す（冪等性の基盤）。
function derivedBroker(
  options: HostedAutomationGateRunnerOptions,
  callId: string,
): HostedWorkspaceBroker {
  return new HostedWorkspaceBroker(
    options.broker,
    options.sessionKey,
    hostedRuntimeSessionId(callId),
  );
}

/**
 * Releases the derived Runtime Session of an occurrence's probe under one
 * revision, for a fire that ends without asking the runner again: the
 * revision went stale, or the definition retired or is gone. A failed
 * attempt left that release to the next attempt, which now never comes
 * back through the runner. Throws when the release fails, so the fire is
 * retried; a Session the Broker does not know is gone.
 *
 * 日本語
 * ある発生のプローブが、あるリビジョンの下で使った派生 Runtime セッションを解放する。ランナーを再度
 * 呼ばずに終わる発火のためのもの: リビジョンが古くなった、または定義が退役・削除された場合。失敗した試行は
 * その解放を次の試行に委ねていたが、その次の試行はもうランナー経由では戻ってこない。解放に失敗したら例外を
 * 投げ、発火を再試行させる。Broker が知らないセッションは既に消えたものとみなす。
 */
export function createHostedAutomationGateRelease(
  options: HostedAutomationGateRunnerOptions,
): (automationRunId: string, definitionRevision: number) => Promise<void> {
  const startedCalls = options.startedProbes ?? new Map<string, string>();
  return async (automationRunId, definitionRevision) => {
    const callId = automationGateCallId(automationRunId, definitionRevision);
    const broker = derivedBroker(options, callId);
    const executionCallId = startedCalls.get(callId);
    if (executionCallId !== undefined) {
      // A probe this process started may have left its record UNKNOWN,
      // which holds the Session, and no runner asks about it now: ask its
      // Runtime first. A record it settles or fences releases at once; one
      // it still cannot settle keeps the release refused, and the fire is
      // retried.
      // このプロセスが開始したプローブは、記録を UNKNOWN のまま残している可能性がある。UNKNOWN の記録は
      // セッションを保持し続け、今それを問い合わせるランナーもいない: まずその Runtime に尋ねる。
      // Runtime が記録を確定（settle）または遮断（fence）すれば解放はすぐ通る。まだ確定できない記録なら
      // 解放は拒否されたままとなり、発火は再試行される。
      await broker
        .status(executionCallId, { reconcile: true })
        .catch(() => undefined);
    }
    // The start stays remembered: this may be the owed release after an
    // answer the runner gave without a receipt, and a re-drive of the same
    // revision must still answer unknown. Only a receipt forgets it.
    // 開始の記憶は残す: これはランナーがレシート無しで答えた後の、借りになっていた解放かもしれず、
    // 同じリビジョンの再駆動は依然として unknown と答えなければならない。記憶を消すのはレシートだけ。
    await releaseDerivedSession(broker, {
      notFoundIsFinal: true,
      reconciliationIsFinal: true,
    });
  };
}

/** The observation window: the probe's own timeout plus Runtime slack. （観測ウィンドウ: プローブ自身のタイムアウトに Runtime 側の余裕を足したもの。） */
const GATE_OBSERVATION_MS = MANAGED_AUTOMATION_GATE_TIMEOUT_MS + 40_000;

// 【補足】ゲートランナーを作る。返す関数は 1 回の発火試行ぶんの処理で、概略は:
//   1. セッションのツールプロファイルが Shell を持たなければ blocked（プローブを実行できない）。
//   2. 呼び出し ID・派生 Broker・ペイロードとダイジェストを決定的に作る。
//   3. reservationAnswer() で「既存のレシート/予約」を先に問い合わせる（取得 acquire より前）。
//      - 'held' → 別試行が進行中なので HostedAutomationGateHeld（再試行）。
//      - 'unknown'/'superseded' → 実行済みかもしれないが読めない。可能なら Runtime に照会し、
//        無理なら unknown を答える。
//      - レシートあり → 再生（replayed）としてその結果を返す。
//      - 予約なし/未確定 → Runtime セッションを acquire し、必要なら再度予約を問い合わせて settle() で実行。
//   4. 例外時は「開始したかどうか」で結果を分ける: 開始済み（またはその可能性）なら unknown、
//      未開始が確実なら failed（could not start）。二度目の開始は決してしない。
//   5. セッションを保持している可能性（mayHold）や再生の場合は、回答前に必ず派生セッションを解放する。
//   6. 本物の回答（レシート由来）が得られたときだけ、開始の記憶を消す。
export function createHostedAutomationGateRunner(
  options: HostedAutomationGateRunnerOptions,
): HostedAutomationGateRunner {
  // Probes an attempt of this process started and no receipt has answered
  // yet: a later attempt that cannot read the probe back may say it is
  // unknown, never that it could not start. Kept after such an answer too,
  // since the answer can be lost and the fire driven again; bounded, oldest
  // first, for occurrences that never come back. Each names its execution,
  // so a later attempt can ask the Runtime about a record left UNKNOWN.
  // このプロセスの試行が開始し、まだレシートで回答されていないプローブ: プローブを読み戻せない後続の試行は
  // 「unknown」と言ってよいが、「開始できなかった」とは決して言ってはならない。そうした回答の後も保持する
  // （回答が失われて発火が再駆動され得るため）。二度と戻ってこない発生のために、古い順に上限付きで保持する。
  // 各エントリは実行 ID を持つので、後続の試行は UNKNOWN のまま残った記録について Runtime に問い合わせられる。
  const startedCalls = options.startedProbes ?? new Map<string, string>();
  return async ({ automationRunId, definitionRevision, gate, signal }) => {
    if (!isHostedWorkspaceShellProfile(options.toolProfile())) {
      return {
        kind: 'blocked',
        reason: "the Session's tool profile declares no Shell",
      };
    }
    const callId = automationGateCallId(automationRunId, definitionRevision);
    const broker = derivedBroker(options, callId);
    const payloadJson = JSON.stringify({
      toolName: MANAGED_AUTOMATION_GATE_TOOL,
      input: { gate },
    });
    const digest = `sha256:${createHash('sha256').update(payloadJson).digest('hex')}`;
    // Whether this attempt may hold the derived Runtime Session, so owes its
    // release: an acquisition, one whose answer never arrived, or a Session
    // the Broker already holds live for the occurrence.
    // この試行が派生 Runtime セッションを保持している可能性があり、よって解放の責任を負うか: 取得した場合、
    // 取得の応答が届かなかった場合、または Broker がこの発生用のセッションを既に生きた状態で持っている場合。
    let mayHold = false;
    // An acquisition whose answer never arrived may still be admitted after
    // a release finds nothing: until a later attempt sees the Broker settle
    // it, "not found" proves nothing.
    // 応答が届かなかった取得は、解放が何も見つけなかった後に受理されることがある: 後続の試行が
    // Broker による確定を見るまでは、「見つからない」は何の証明にもならない。
    let unconfirmed = false;
    // 【補足】replayed: 既存のレシートを再生した（自分では実行していない）。started: この試行で実行を開始した。
    let replayed = false;
    let started = false;
    // Whether the answer is the probe's own (its receipt) rather than a
    // guess; only then is the start forgotten.
    // 回答が推測ではなくプローブ自身のもの（レシート）か。その場合に限り開始の記憶を消す。
    let answered = false;
    let result: HostedAutomationGateResult;
    try {
      // The occurrence's receipt is asked for before anything is acquired:
      // the Broker answers a terminal receipt under the derived key after
      // the Runtime Session that ran the probe was released — a release is
      // final, so re-acquiring that Session would be refused — and only
      // the absence of a receipt costs an acquisition.
      // 何かを取得する前に、発生のレシートを問い合わせる: Broker は、プローブを実行した Runtime セッションが
      // 解放された後でも、導出キーの下で終端レシートを返す — 解放は最終的なので、そのセッションを再取得しようと
      // しても拒否される — そして取得のコストを払うのはレシートが無い場合だけ。
      const answer = await reservationAnswer(broker, callId, digest);
      if (answer === 'held') throw heldByAnotherAttempt();
      if (answer === 'unknown' || answer === 'superseded') {
        // The probe may have run under this Session and its outcome cannot
        // be read back; the Session is released before the answer. A probe
        // this process started is asked of its Runtime first: until then the
        // record stays UNKNOWN, and the Broker refuses the release.
        // プローブはこのセッションの下で実行された可能性があるが、結果を読み戻せない。回答の前にセッションを
        // 解放する。このプロセスが開始したプローブなら先にその Runtime に尋ねる: それまで記録は UNKNOWN のままで、
        // Broker は解放を拒否する。
        mayHold = true;
        const executionCallId = startedCalls.get(callId);
        const read =
          answer === 'unknown' && executionCallId !== undefined
            ? await reconciledReceipt(broker, callId, digest, executionCallId)
            : undefined;
        answered = read !== undefined;
        result = read ?? unreadable(answer);
      } else {
        let prepared: Reservation | 'unknown' | 'superseded' | undefined =
          answer;
        // A live reservation means the Session exists: whatever this
        // attempt's own acquire answers, the Session is released at the end.
        // 生きた予約があるならセッションは存在する: この試行自身の acquire が何と答えようと、最後にセッションを解放する。
        if (prepared !== undefined && prepared.settled === undefined) {
          mayHold = true;
        }
        if (prepared?.settled === undefined) {
          try {
            await broker.acquire();
          } catch (cause) {
            // Even a refusal may leave the Session's row behind (the Broker
            // records the acquisition before the Workspace refuses it), so
            // the attempt releases whatever the answer. Only the Broker's own
            // refusal proves nothing was acquired; a lost or unreadable
            // answer may follow a committed acquisition still being admitted.
            // 拒否であってもセッションの行が残ることがある（Broker は Workspace が拒否する前に取得を記録する）ので、
            // 応答が何であれこの試行は解放する。何も取得されていないと証明できるのは Broker 自身の拒否（5xx 以外の
            // HostedWorkspaceBrokerRejection）だけ。失われた・読めない応答の裏では、コミット済みの取得がまだ受理処理中かもしれない。
            mayHold = true;
            if (
              !(cause instanceof HostedWorkspaceBrokerRejection) ||
              cause.status >= 500
            ) {
              unconfirmed = true;
            }
            throw cause;
          }
          mayHold = true;
          if (prepared === undefined) {
            // Asked again under the acquired Session, the key may now name
            // an earlier attempt's execution (a Broker that restarted knew
            // no Session at the first ask): read it like the first answer.
            // 取得したセッションの下で改めて尋ねると、キーが以前の試行の実行を指していることがある（再起動した Broker は
            // 最初の問い合わせ時点でセッションを知らなかった）: 最初の回答と同じように読む。
            const again = await reservationAnswer(broker, callId, digest);
            if (again === 'held') throw heldByAnotherAttempt();
            if (again === undefined) {
              throw new Error(
                "the Broker knows no Runtime Session for the occurrence's probe after acquiring it",
              );
            }
            prepared = again;
          }
        } else {
          replayed = true;
        }
        if (prepared === 'unknown' || prepared === 'superseded') {
          result = unreadable(prepared);
        } else {
          const reservation = prepared;
          try {
            result = await settle(
              broker,
              reservation,
              payloadJson,
              signal,
              () => {
                started = true;
                rememberStart(
                  startedCalls,
                  callId,
                  reservation.executionCallId,
                );
              },
            );
            answered = true;
          } catch (cause) {
            if (
              !started ||
              cause instanceof HostedWorkspaceBrokerExecutionUnresolved
            ) {
              throw cause;
            }
            result = await afterLostWatch(
              broker,
              callId,
              digest,
              reservation.executionCallId,
              cause,
            );
            // A receipt, or a cancel that proved the probe never started.
            // レシート、またはプローブが一度も開始しなかったことを証明した取消。
            answered = result.kind !== 'unknown';
          }
        }
      }
    } catch (cause) {
      if (cause instanceof HostedAutomationGateHeld) throw cause;
      // A Workspace refusal may also come back on a prepare that joined an
      // acquisition still being provisioned: that acquisition's row may
      // exist, so it is released like a refused acquire's.
      // まだプロビジョニング中の取得に合流した prepare でも、Workspace の拒否が返ることがある: その取得の行が
      // 存在し得るので、拒否された acquire と同様に解放する。
      if (
        cause instanceof HostedWorkspaceBrokerRejection &&
        cause.status === 409 &&
        (cause.code === 'workspace_busy' ||
          cause.code === 'workspace_unavailable')
      ) {
        mayHold = true;
      }
      const message = cause instanceof Error ? cause.message : String(cause);
      // Once the start left, the command may have run: only a settled
      // answer could say; everything else is unknown, never a second start.
      // 開始要求が出た時点でコマンドは実行されたかもしれない: それを言えるのは確定した回答だけで、
      // それ以外はすべて unknown とし、二度目の開始は決してしない。
      // 【補足】3 分岐: (a) この試行で開始済み/実行状態が未解決 → unknown、(b) 以前の試行が開始済み → unknown、
      // (c) どの試行も開始していないことが確か → failed（could not start）。
      result =
        started || cause instanceof HostedWorkspaceBrokerExecutionUnresolved
          ? { kind: 'unknown', reason: message }
          : startedCalls.has(callId)
            ? {
                kind: 'unknown',
                reason: `an earlier attempt started the probe, and this one cannot read it back: ${message}`,
              }
            : {
                kind: 'failed',
                detail: `could not start: ${message}`,
                stderr: '',
                durationMs: 0,
              };
    }
    // A replayed receipt may be all that is left of an attempt that settled
    // the probe and then failed to release, or died before it could: this
    // attempt inherits that release. A Broker that restarted may leave a
    // Session to its cascade, unless this attempt's own acquisition is
    // unconfirmed: then the Broker is still sorting the Runtime out, and a
    // later attempt reads the receipt it settles.
    // 再生したレシートは、プローブを確定させた後に解放に失敗した、または解放前に死んだ試行の唯一の名残かもしれない:
    // この試行がその解放を引き継ぐ。再起動した Broker はセッションをカスケード処理に任せてよいが、この試行自身の取得が
    // 未確認の場合は別: そのとき Broker はまだ Runtime の状態を整理中であり、後続の試行がそれによって確定したレシートを読む。
    if (mayHold || replayed) {
      await releaseDerivedSession(broker, {
        notFoundIsFinal: !unconfirmed,
        reconciliationIsFinal: !unconfirmed,
      });
    }
    if (answered) startedCalls.delete(callId);
    return result;
  };
}

/** The probe's answer from a reservation: its receipt, or a start. （予約からプローブの答えを得る: 既存のレシート、または新たな開始。） */
// 【補足】prepared.settled（確定済みの結果）があればそれを使い、無ければ onStart() で開始を記録してから
// broker.execute() でプローブを実行する。実行結果（executionStatus）を CronGateResult に変換する:
// cancelled / not_started / error は failed、success ならレスポンスをゲート結果としてパースする。
async function settle(
  broker: HostedWorkspaceBroker,
  prepared: Awaited<ReturnType<HostedWorkspaceBroker['prepareReplayable']>>,
  payloadJson: string,
  signal: AbortSignal,
  onStart: () => void,
): Promise<HostedAutomationGateResult> {
  let result = prepared.settled;
  if (result === undefined) {
    onStart();
    // A record left UNKNOWN (the Broker lost its worker's answer) is asked
    // of the original Runtime once: a Tool v2 record is not refreshed
    // otherwise, and the Session cannot be released while it is UNKNOWN.
    // UNKNOWN のまま残った記録（Broker がワーカーの応答を失った）については、元の Runtime に 1 回だけ問い合わせる:
    // そうしないと Tool v2 の記録は更新されず、UNKNOWN の間はセッションを解放できないため。
    // 【補足】execute の後ろ 2 つの真偽値は ./hosted-workspace-broker.ts の execute() の
    // waitForUnknown=false（UNKNOWN を待ち続けない）と reconcileUnknownOnce=true（UNKNOWN なら 1 回だけ照会）。
    result = await broker.execute(
      prepared.executionCallId,
      payloadJson,
      signal,
      GATE_OBSERVATION_MS,
      false,
      true,
    );
  }
  if (result.executionStatus === 'cancelled') {
    return {
      kind: 'failed',
      detail: 'was cancelled',
      stderr: '',
      durationMs: 0,
    };
  }
  if (result.executionStatus !== 'success') {
    const message = result.error?.message ?? result.executionStatus;
    return {
      kind: 'failed',
      // `not_started` never ran; an error may have come from a run, or
      // from a worker that refused the call before running it.
      // `not_started` は一度も実行されていない。error は実行から来たかもしれないし、実行前に呼び出しを拒否した
      // ワーカーから来たかもしれない。
      detail:
        result.executionStatus === 'not_started'
          ? `could not start: ${message}`
          : `the Runtime reported an error: ${message}`,
      stderr: '',
      durationMs: 0,
    };
  }
  return (
    parseManagedAutomationGateResult(result.responseParts) ?? {
      kind: 'failed',
      detail: 'could not start: the Runtime answered no gate result',
      stderr: '',
      durationMs: 0,
    }
  );
}

/**
 * Releases the occurrence's derived Runtime Session before the answer goes
 * out. A Session left behind stays a member of the Workspace execution and
 * blocks its rewind, and once the scanner settles the occurrence nothing
 * comes back for it: a release that fails therefore fails the fire, so the
 * scanner re-drives it and the replay, which reads the settled receipt and
 * runs nothing, releases again. A Session the Broker does not know is gone,
 * except after an acquisition whose answer was lost: the Broker may still be
 * admitting it, so the fire is retried and the next attempt finds it.
 *
 * 日本語
 * 回答を返す前に、発生の派生 Runtime セッションを解放する。残されたセッションは Workspace の実行のメンバーのままで、
 * その巻き戻し（rewind）を妨げる。また、スキャナーが発生を確定させた後は、それのために戻ってくるものは何も無い:
 * したがって解放に失敗したら発火自体を失敗させ、スキャナーに再駆動させる。再生は確定済みレシートを読むだけで
 * 何も実行せず、改めて解放する。Broker が知らないセッションは消えたものとみなす。ただし応答が失われた取得の
 * 後は別で、Broker がまだそれを受理中かもしれないので、発火を再試行し次の試行がそれを見つける。
 *
 * 【補足】notFoundIsFinal: 404 runtime_session_not_found を「解放済み」とみなしてよいか。
 * reconciliationIsFinal: 503 runtime_reconciliation_required（再起動した Broker）を「カスケードに任せて完了」とみなしてよいか。
 * どちらも、この試行の取得が未確認（unconfirmed）のときは false にして再試行させる。
 */
async function releaseDerivedSession(
  broker: HostedWorkspaceBroker,
  {
    notFoundIsFinal,
    reconciliationIsFinal,
  }: { notFoundIsFinal: boolean; reconciliationIsFinal: boolean },
): Promise<void> {
  try {
    await broker.release();
  } catch (cause) {
    if (
      notFoundIsFinal &&
      cause instanceof HostedWorkspaceBrokerRejection &&
      cause.status === 404 &&
      cause.code === 'runtime_session_not_found'
    ) {
      return;
    }
    // A Broker that restarted holds the Session only on record and cannot
    // prove its release; as on the Harness's close path, the Workspace-level
    // cascade owns that Runtime from here. Acquiring it to release it could
    // provision a Runtime nobody asked for.
    // 再起動した Broker はセッションを記録上でしか保持しておらず、その解放を証明できない。ハーネスの close 経路と同様に、
    // ここから先はその Runtime を Workspace レベルのカスケードが所有する。解放するために取得すると、誰も求めていない
    // Runtime をプロビジョニングしてしまうおそれがある。
    if (
      reconciliationIsFinal &&
      cause instanceof HostedWorkspaceBrokerRejection &&
      cause.status === 503 &&
      cause.code === 'runtime_reconciliation_required'
    ) {
      return;
    }
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `The gate's Runtime Session was not released, so the fire is retried to release it: ${message}`,
    );
  }
}

// 【補足】`Awaited<ReturnType<C['m']>>` は「クラス C のメソッド m が返す Promise の中身の型」を取り出す型演算。
// Broker の prepareReplayable() の戻り値（executionCallId と、確定済みなら settled を持つ）を指す。
type Reservation = Awaited<
  ReturnType<HostedWorkspaceBroker['prepareReplayable']>
>;

/**
 * What an attempt answers once it lost sight of an execution it started (a
 * poll that failed, an observation window that ran out): the reservation as
 * the Broker now holds it. A settled receipt is the probe's answer; an
 * execution still running or a Broker that cannot say is retried, so a
 * later attempt reads the real receipt; a reservation still only prepared
 * means the start never arrived, so it is cancelled — it cannot run after
 * this answer — and the probe did not run.
 *
 * 日本語
 * 開始した実行を見失った（ポーリングが失敗した、観測ウィンドウが尽きた）試行が答える内容: Broker が現在保持している予約の状態に基づく。
 * 確定したレシートがあればそれがプローブの答え。実行中、または Broker が答えられない場合は再試行させ、後続の試行が
 * 本物のレシートを読む。予約がまだ prepared のままなら開始要求は届かなかったということなので、それを取り消す —
 * この回答の後に実行されることはなくなる — そしてプローブは実行されなかったと答える。
 */
async function afterLostWatch(
  broker: HostedWorkspaceBroker,
  callId: string,
  digest: string,
  executionCallId: string,
  cause: unknown,
): Promise<HostedAutomationGateResult> {
  const now = await reservationAnswer(broker, callId, digest).catch(
    () => 'held' as const,
  );
  if (now === 'held') {
    throw new HostedAutomationGateHeld(
      `the occurrence's probe has not settled: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
  if (now === 'unknown') {
    return (
      (await reconciledReceipt(broker, callId, digest, executionCallId)) ??
      unreadable(now)
    );
  }
  if (now === 'superseded') return unreadable(now);
  if (now === undefined || now.executionCallId !== executionCallId) {
    // A Broker that restarted knows no live Session yet still holds the
    // probe's record: a later attempt acquires, which reconciles it, and
    // reads how it ended.
    // 再起動した Broker は生きたセッションを知らないが、プローブの記録はまだ持っている: 後続の試行が取得すると
    // それが照合（reconcile）され、どう終わったかを読める。
    throw new HostedAutomationGateHeld(
      "the Broker no longer holds the occurrence's Session live",
    );
  }
  if (now.settled !== undefined) return fromReceipt(broker, now);
  const after = await broker
    .cancelReading(executionCallId)
    .catch(() => undefined);
  if (after === undefined) {
    // The cancel's answer is unknown: a late start may have run the probe
    // to its end meanwhile, so a later attempt reads it.
    // 取消の応答が不明: その間に遅れて届いた開始でプローブが最後まで実行されたかもしれないので、後続の試行が読む。
    throw new HostedAutomationGateHeld(
      "the cancel of the occurrence's prepared probe went unanswered",
    );
  }
  if (after.settled === undefined) {
    // The start landed after all, and the probe was running when the
    // cancel reached it: a later attempt reads how it ended.
    // 結局開始は届いており、取消が届いたときプローブは実行中だった: 後続の試行がどう終わったかを読む。
    throw new HostedAutomationGateHeld(
      "the occurrence's probe started late and has not settled",
    );
  }
  if (
    after.settled.executionStatus !== 'cancelled' &&
    after.settled.executionStatus !== 'not_started'
  ) {
    // The start landed after all and the probe settled first: the cancel
    // left its receipt as it was, and that is the answer.
    // 結局開始は届いており、プローブが先に確定した: 取消はそのレシートをそのまま残したので、それが答え。
    return fromReceipt(broker, { executionCallId, settled: after.settled });
  }
  return {
    kind: 'failed',
    detail: 'could not start: the Runtime never started the probe',
    stderr: '',
    durationMs: 0,
  };
}

/**
 * The receipt of an UNKNOWN probe this process started, once its original
 * Runtime is asked: the Broker leaves a Tool v2 record UNKNOWN until someone
 * asks, and refuses to release its Session meanwhile. Undefined only when
 * the Broker answers that the record is still UNKNOWN, or fenced for good;
 * the release then fails, or the answer is honestly unknown. This ask may
 * itself settle the record, so a reply or a read that goes missing after
 * it retries the fire: the receipt is there for the next attempt to read.
 *
 * 日本語
 * このプロセスが開始した UNKNOWN のプローブについて、元の Runtime に尋ねた後のレシート: Broker は誰かが尋ねるまで
 * Tool v2 の記録を UNKNOWN のままにし、その間はセッションの解放を拒否する。undefined を返すのは、記録がまだ UNKNOWN だと
 * Broker が答えた場合か、恒久的に遮断（fence）された場合だけ。そのときは解放が失敗するか、答えが正直に unknown となる。
 * この問い合わせ自体が記録を確定させ得るので、その後に応答や読み取りが失われたら発火を再試行する:
 * 次の試行が読めるようにレシートは残っている。
 */
async function reconciledReceipt(
  broker: HostedWorkspaceBroker,
  callId: string,
  digest: string,
  executionCallId: string,
): Promise<HostedAutomationGateResult | undefined> {
  const status = await broker
    .status(executionCallId, { reconcile: true })
    .catch((cause: unknown) => {
      // The Runtime generation that ran it is gone, or its records disagree:
      // no retry gets an answer, so the probe's outcome is unknown.
      // それを実行した Runtime の世代（generation）が消えた、または記録が食い違っている: 再試行しても答えは得られない
      // ので、プローブの結果は unknown。
      if (
        cause instanceof HostedWorkspaceBrokerRejection &&
        cause.status === 409 &&
        (cause.code === 'runtime_execution_evidence_unavailable' ||
          cause.code === 'runtime_execution_conflict')
      ) {
        return { state: 'unknown' as const };
      }
      throw new HostedAutomationGateHeld(
        `the Runtime was asked how the occurrence's probe ended and the answer was lost: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      );
    });
  if (status?.state === 'unknown' || status?.state === 'abandoned') {
    return undefined;
  }
  if (status?.state !== 'settled') {
    throw new HostedAutomationGateHeld(
      "the occurrence's probe has not settled after its Runtime was asked",
    );
  }
  const now = await reservationAnswer(broker, callId, digest).catch(
    () => 'held' as const,
  );
  if (
    typeof now !== 'object' ||
    now.settled === undefined ||
    now.executionCallId !== executionCallId
  ) {
    throw new HostedAutomationGateHeld(
      "the occurrence's probe settled, but its receipt could not be read yet",
    );
  }
  return fromReceipt(broker, now);
}

// 【補足】確定済みレシートを settle() に通して CronGateResult に変換する。settled があるので onStart は
// 呼ばれないはずで、万一呼ばれたら（＝確定済みなのに開始しようとした）バグとして例外にする。
function fromReceipt(
  broker: HostedWorkspaceBroker,
  receipt: Reservation,
): Promise<HostedAutomationGateResult> {
  return settle(broker, receipt, '', new AbortController().signal, () => {
    throw new Error('a settled receipt never starts');
  });
}

function heldByAnotherAttempt(): HostedAutomationGateHeld {
  // The Session exists but is not ready: an attempt still running, or an
  // acquisition whose answer was lost still being admitted. Neither outcome
  // is known yet, and settling the occurrence now would leave a late
  // acquisition with nobody to release it: retry instead.
  // セッションは存在するが準備ができていない: まだ実行中の試行があるか、応答が失われた取得がまだ受理処理中である。
  // どちらの結果もまだ分からず、今発生を確定させると、遅れて成立した取得を解放する者がいなくなる: 代わりに再試行する。
  return new HostedAutomationGateHeld(
    "the occurrence's Runtime Session is held by another attempt",
  );
}

// 【補足】読み戻せない状態（unknown / superseded）を、理由付きの unknown 結果に変換する。
function unreadable(
  answer: 'unknown' | 'superseded',
): HostedAutomationGateResult {
  return {
    kind: 'unknown',
    reason:
      answer === 'unknown'
        ? "the Runtime lost the occurrence's probe before it settled"
        : 'this occurrence was already probed under another request',
  };
}

/**
 * The occurrence's reservation as the Broker answers it: the settled
 * receipt of an earlier attempt, a fresh reservation when the derived
 * Session is live in the Broker, `undefined` when the Session is not active
 * there (the first attempt, or one whose predecessor never reserved),
 * `held` when the outcome is not known yet (a Session not ready, an
 * execution not settled, a Broker fault), `unknown` when the Runtime lost
 * an execution that may have run, or `superseded` when the key holds
 * another request's execution.
 *
 * 日本語
 * Broker が答える、その発生の予約の状態: 以前の試行の確定済みレシート、派生セッションが Broker 内で生きていれば
 * 新しい予約、セッションがそこで有効でなければ `undefined`（最初の試行、または前任が予約しなかった試行）、
 * 結果がまだ分からないとき（セッション未準備、実行未確定、Broker の障害）は `held`、実行されたかもしれない実行を
 * Runtime が失った場合は `unknown`、キーが別リクエストの実行を保持している場合は `superseded`。
 *
 * 【補足】HTTP エラー（HostedWorkspaceBrokerRejection）の status/code をこれらの答えに対応付ける:
 *   非 Rejection または 5xx → held / 404 runtime_session_not_found → undefined /
 *   409 runtime_session_not_ready → held / 409 runtime_broker_execution_unknown・runtime_admission_closed → unknown /
 *   409 runtime_idempotency_conflict → superseded / それ以外 → そのまま再送出。
 */
async function reservationAnswer(
  broker: HostedWorkspaceBroker,
  callId: string,
  digest: string,
): Promise<
  | Awaited<ReturnType<HostedWorkspaceBroker['prepareReplayable']>>
  | 'held'
  | 'unknown'
  | 'superseded'
  | undefined
> {
  try {
    return await broker.prepareReplayable(callId, digest);
  } catch (cause) {
    // An execution under the key that has not settled (the client throws a
    // plain error for it), a transport failure or a Broker fault: the probe
    // may still be running, or a Session may still be held. A later attempt
    // reads the settled receipt and releases.
    // キーの下の実行がまだ確定していない（クライアントはその場合に素の Error を投げる）、通信障害、または Broker の障害:
    // プローブはまだ実行中かもしれず、セッションもまだ保持されているかもしれない。後続の試行が確定済みレシートを読んで解放する。
    if (!(cause instanceof HostedWorkspaceBrokerRejection)) return 'held';
    if (cause.status >= 500) return 'held';
    if (cause.status === 404 && cause.code === 'runtime_session_not_found') {
      return undefined;
    }
    if (cause.status === 409 && cause.code === 'runtime_session_not_ready') {
      return 'held';
    }
    // The Runtime lost an execution that may have run.
    // 実行されたかもしれない実行を Runtime が失った。
    if (
      cause.status === 409 &&
      (cause.code === 'runtime_broker_execution_unknown' ||
        cause.code === 'runtime_admission_closed')
    ) {
      return 'unknown';
    }
    // The key holds an execution of another request. Keys are per revision,
    // so only a reservation reference that changed shape gets here.
    // キーが別リクエストの実行を保持している。キーはリビジョンごとなので、ここに来るのは予約参照の形が変わった場合だけ。
    if (cause.status === 409 && cause.code === 'runtime_idempotency_conflict') {
      return 'superseded';
    }
    throw cause;
  }
}
