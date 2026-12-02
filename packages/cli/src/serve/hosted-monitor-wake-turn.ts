/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: wake スケジューラ（hosted-monitor-wake.ts のポンプ）が選んだ「wake ターン」
// （Monitor の通知、子エージェントの結果、チャネル入力、ループ発火など、ユーザー以外が起こすターン）を
// 実際に 1 回実行する関数を生成する。
// - createMonitorWakeRunTurn(): ビジー判定・前回の試行の有無・キャンセル・復旧要否を見て、
//   ターンを実行するか、'busy'（後で再試行）/'recovery'（復旧が必要で凍結）/'held'（承認待ち）等を返す
// - withChildAgentConsumption(): 子エージェントの受理通知ターンが本当に完了したときだけ、結果を消費済みにする
// - monitorWakeNeedsRecovery(): 復旧が必要な例外かどうかの型による分類
// 主な呼び出し元: hosted-harness-session/wake-scheduler.ts（3 関数すべて）、hosted-harness-session/turn.ts。
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { randomUUID } from 'node:crypto';
import { isChildNotificationSource } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { HostedMonitorWakeTurn } from './hosted-monitor-wake.js';
import {
  wakeHasPriorAttempt,
  MonitorWakeTransientReadError,
} from './hosted-monitor-wake.js';
import type { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { LOOP_INPUT_SOURCE } from './hosted-loop-session.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import { HostedMcpRecoveryRequiredError } from './hosted-mcp-session.js';
import { HostedHookRecoveryRequiredError } from './hosted-hook-session.js';
import { LlmRequestPreparationError } from '@qwen-code/qwen-code-core/core/llm-chat.js';

/**
 * The Session's one wake-recovery classification, shared by its wiring
 * and its witnesses — the classes do not set `name`, so matching by name
 * would silently consume every recovery exception while the wiring stays
 * green, which is exactly how the round-9 regression shipped.
 *
 * 日本語
 * セッションで唯一の wake 復旧の分類。配線（wiring）とその検証（witness）で共有する — これらのクラスは
 * `name` を設定しないので、名前で照合すると配線のテストが通ったまま、あらゆる復旧例外を黙って
 * 消費してしまう。round-9 のリグレッションはまさにそうして出荷された。
 * 【補足】戻り値型 `cause is A | B | ...` は型ガードで、true の分岐では cause がこれらの型に絞り込まれる。
 */
export function monitorWakeNeedsRecovery(
  cause: unknown,
): cause is
  | HostedToolRecoveryRequiredError
  | HostedMcpRecoveryRequiredError
  | HostedHookRecoveryRequiredError
  | LlmRequestPreparationError {
  return (
    cause instanceof HostedToolRecoveryRequiredError ||
    cause instanceof HostedMcpRecoveryRequiredError ||
    cause instanceof HostedHookRecoveryRequiredError ||
    cause instanceof LlmRequestPreparationError
  );
}

// H3 of #12827: the wake turn's admission arm, lifted out of the Session
// builder so the pump's own integrity rule — the busy verdict must be
// re-read after every journal read — can be verified directly rather than
// behind a private closure. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: wake ターンの受付処理。セッションのビルダーから切り出したもので、ポンプ自身の整合性規則
// — ジャーナルを読むたびにビジー判定を読み直さなければならない — を、非公開のクロージャの裏ではなく
// 直接検証できるようにしている。docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。

/** The narrow slice of the Session the wake turn writes and reads. （wake ターンが読み書きする、セッションの最小限の一部） */
// 【補足】active は実行中のターン（promptId と中断用の AbortController）、blocked は復旧待ちの凍結状態、
// managed.sink はチャット記録（ジャーナル）の投影・書き込み口。
export interface MonitorWakeTurnSession {
  session: {
    active?: {
      readonly promptId: string;
      readonly digest: string;
      readonly abort: AbortController;
    };
    blocked: boolean;
    managed: {
      sink: Pick<ManagedSessionRecordSink, 'project' | 'write'>;
    };
  };
}

// 【補足】wake ターンを 1 回実行する関数を作るファクトリ。主な引数:
// - executeHostedTurn: 実際のターン実行（LLM 呼び出し等）
// - busy/held/cancelled: 今は実行できないか、保留中か、キャンセル済みかの判定
// - settleInterrupted/resumeInterrupted: 前回途中で死んだターンの確定・再開のためのフック
// 戻り値の関数は次のいずれかを返す:
// 'settled'（完了）/ 'settled_incomplete'（確定したが完了ではない: キャンセル・エラー）/
// 'busy'（今回は見送り、次の wake で再試行）/ 'recovery'（復旧が必要、セッションを凍結）/ 'held'（承認待ちで保持）
export function createMonitorWakeRunTurn(params: {
  readonly session: MonitorWakeTurnSession['session'];
  readonly sessionId: string;
  readonly cwd: string;
  readonly executeHostedTurn: (
    promptId: string,
    text: string,
    abort: AbortController,
  ) => Promise<unknown>;
  /** Commits a loop tick's expanded content once the turn delivered it, so an
   * aborted tick cannot poison the resolver's full-vs-reminder cache. （ループのティックで展開した内容を、ターンが実際に届けた後にコミットする。中断されたティックが解決器（resolver）の「全文 vs リマインダー」キャッシュを汚さないようにするため） */
  readonly markLoopDelivered?: () => void;
  /** Fire-time sentinel expansion at delivery. Returns the text plus whether
   * a sentinel was expanded (only then is the resolver cache committed), or
   * null when a denied re-review settled the input (the loop ends). （配信時の発火時センチネル展開。テキストと、センチネルが展開されたかどうか（展開されたときだけ解決器のキャッシュをコミットする）を返す。拒否された再レビューが入力を確定させた場合は null（ループは終わる）） */
  readonly expandLoopFire?: (
    turnId: string,
    text: string,
  ) => Promise<{ text: string; expanded: boolean } | null>;
  readonly busy: () => boolean;
  /** A turn its source no longer runs (H4d-b: a stopped run's message),
   * re-read with the busy verdict right before the turn starts. （発生元がもう実行しないターン（H4d-b: 停止した実行宛てのメッセージ）。ターン開始直前にビジー判定と一緒に読み直す） */
  readonly held?: (turn: HostedMonitorWakeTurn) => boolean;
  readonly cancelled?: (
    turn: HostedMonitorWakeTurn,
  ) => boolean | Promise<boolean>;
  /**
   * The recovery-required classification. It is injected because these
   * error classes must be matched by type — their
   * constructors never assign `name`, so every instance reads `name ===
   * 'Error'` and a name comparison silently reclassifies a recovery
   * exception as an ordinary failure, settling its unconsumed input.
   *
   * 日本語
   * 復旧が必要かどうかの分類。注入されるのは、これらのエラークラスを型で照合しなければならないから —
   * コンストラクタが `name` を設定しないので、どのインスタンスも `name === 'Error'` と読め、名前で比較すると
   * 復旧例外を黙って通常の失敗に分類し直し、まだ消費されていない入力を確定させてしまう。
   */
  readonly needsRecovery: (cause: unknown) => boolean;
  /**
   * H5/F5: a source's own terminal settlement for a wake turn it already
   * ran (a channel input cannot mint a second user record, and a text
   * turn has no checkpoint to continue). 'settled' means the input is
   * settled and the pump continues without freezing the Session; 'held'
   * means a durable approval owns the wait and the Session must stay
   * usable — blocking it would refuse the approval's own resolve route;
   * 'busy' means the recovery proof stands but a transient fault ended
   * this attempt, so the pump retries it like any synchronous
   * contention; absent or false keeps the recovery-blocked freeze.
   *
   * 日本語
   * H5/F5: 既に実行した wake ターンについて、発生元自身が行う終端の確定（チャネル入力は 2 つ目のユーザー記録を
   * 作れず、テキストターンには継続すべきチェックポイントが無い）。'settled' は入力が確定し、ポンプはセッションを
   * 凍結せずに続けることを意味する。'held' は永続的な承認が待機を所有しており、セッションは使える状態のままで
   * なければならないことを意味する — ブロックすると承認自身の解決ルートを拒否してしまう。'busy' は復旧の証明は
   * 成り立っているが一時的な障害でこの試行が終わったことを意味し、ポンプは同期的な競合と同様に再試行する。
   * 未指定または false なら、復旧ブロックによる凍結を維持する。
   */
  readonly settleInterrupted?: (
    turn: HostedMonitorWakeTurn,
    attempted: ChatRecord[],
  ) => Promise<'settled' | 'held' | 'busy' | false>;
  /**
   * A wake turn that died waiting for an approval its saved continuation can
   * resume runs that continuation, as a parked prompt's takeover does,
   * instead of settling as a crash. Resolves to the resumed run, or undefined
   * when the turn has no such wait or its continuation is durably refused.
   * Rejects only on a transient fault, which the pump retries.
   *
   * 日本語
   * 保存済みの継続で再開できる承認を待っている間に死んだ wake ターンは、クラッシュとして確定する代わりに、
   * 保留されたプロンプトの引き継ぎ（takeover）と同様にその継続を実行する。再開した実行で resolve し、
   * ターンにそのような待機が無いか継続が永続的に拒否されている場合は undefined で resolve する。
   * reject するのは一時的な障害のときだけで、ポンプがそれを再試行する。
   */
  readonly resumeInterrupted?: (
    turn: HostedMonitorWakeTurn,
  ) => Promise<((abort: AbortController) => Promise<unknown>) | undefined>;
  readonly writeStderr: (line: string) => void;
}): (
  turn: HostedMonitorWakeTurn,
) => Promise<'settled' | 'busy' | 'recovery' | 'held' | 'settled_incomplete'> {
  const { session } = params;
  // A settled turn burns the input either way, so the pump still advances —
  // but only a completed one proves the child result was delivered to the
  // model: anything cancelled or errored answers 'settled_incomplete', which
  // the consumption gate refuses.
  // 【補足】（上の 4 行の訳）確定したターンはどちらにせよ入力を使い切るのでポンプは前進する —
  // しかし子の結果がモデルに届いたことを証明するのは完了したターンだけである: キャンセル・エラーは
  // 'settled_incomplete' を返し、消費のゲートはそれを拒否する。
  const settledAs = (turnResult: unknown) =>
    (turnResult as { systemPayload?: Record<string, unknown> } | null)
      ?.systemPayload?.['state'] === 'completed'
      ? ('settled' as const)
      : ('settled_incomplete' as const);
  // 【補足】ターン実行中の例外の共通処理。復旧が必要な例外ならセッションを凍結して 'recovery' を返し、
  // それ以外はエラーの turn_result をベストエフォートで記録してから例外を再送出する。
  const failed = async (turnId: string, cause: unknown) => {
    if (params.needsRecovery(cause)) {
      // Something parked mid-turn: a later settle or takeover consumes
      // the input, exactly like a parked prompt.
      // 【補足】（上の 2 行の訳）ターンの途中で何かが保留された: 保留されたプロンプトと同じく、
      // 後の確定や引き継ぎが入力を消費する。
      session.blocked = true;
      params.writeStderr(
        'qwen serve: Monitor wake turn ' +
          turnId +
          ' is recovery blocked: ' +
          String(cause),
      );
      return 'recovery' as const;
    }
    try {
      await session.managed.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: params.sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        cwd: params.cwd,
        version: 'hosted-harness/1',
        subtype: 'turn_result',
        systemPayload: {
          promptId: turnId,
          state: 'error',
          stopReason: 'error',
          endedAt: Date.now(),
        },
      } as ChatRecord);
    } catch {
      // The settle log is best-effort; the pump's caller decides what a
      // lost journal write means.
      // 【補足】（上の 2 行の訳）確定ログはベストエフォート。ジャーナル書き込みの喪失が何を意味するかは
      // ポンプの呼び出し元が決める。
    }
    throw cause;
  };
  // 【補足】ここからが実行関数本体。処理の流れ:
  // 1. ビジー・凍結中なら 'busy'
  // 2. 記録に同じ turnId の前回の試行があれば（クラッシュ等で途中終了）:
  //    a. 承認待ちの継続を再開できるなら再開する（キャンセル済みなら中断状態で再開）
  //    b. できなければ settleInterrupted で発生元に確定を任せる
  //    c. それも無ければ再実行せず 'recovery'（二重のユーザー記録を避ける）
  // 3. 初回なら、ビジー判定を読み直し、キャンセル済みなら cancelled の turn_result を書いて確定
  // 4. ループ発火ならここでセンチネルを展開し、executeHostedTurn() でターンを実行する
  return async (turn) => {
    if (params.busy() || session.blocked) return 'busy';
    const attempted = await session.managed.sink.project();
    if (wakeHasPriorAttempt(attempted, turn.turnId)) {
      let resume: ((abort: AbortController) => Promise<unknown>) | undefined;
      let cancelled = false;
      try {
        resume = await params.resumeInterrupted?.(turn);
        cancelled = !!resume && (await params.cancelled?.(turn)) === true;
      } catch (cause) {
        params.writeStderr(
          'qwen serve: Interrupted wake turn ' +
            turn.turnId +
            ' could not read its approval continuation this pass; the next wake attempt reads it again: ' +
            String(cause),
        );
        return 'busy';
      }
      if (resume) {
        if (params.busy() || session.blocked) return 'busy';
        const abort = new AbortController();
        // A cancelled source resumes already aborted, as a cancelled
        // prompt's takeover does: the wait ends cancelled and the
        // checkpoint moves on, which the crash path cannot do.
        // 【補足】（上の 3 行の訳）キャンセルされた発生元は、キャンセルされたプロンプトの引き継ぎと同じく
        // 既に中断された状態で再開する: 待機はキャンセルとして終わりチェックポイントが進む。これはクラッシュ経路にはできない。
        if (cancelled) abort.abort();
        session.active = { promptId: turn.turnId, digest: '', abort };
        try {
          return settledAs(await resume(abort));
        } catch (cause) {
          return await failed(turn.turnId, cause);
        } finally {
          session.active = undefined;
        }
      }
      let interrupted: 'settled' | 'held' | 'busy' | false | undefined;
      try {
        interrupted = await params.settleInterrupted?.(turn, attempted);
      } catch (cause) {
        // The settle hook classifies its own durable failures; anything
        // that escapes it — a rejected terminal-record write among them —
        // shares the transient account: this attempt ends without anything
        // settled, and the busy retry re-drives next wake (F6).
        // 【補足】（上の 4 行の訳）確定フックは自身の永続的な失敗を自分で分類する。そこから漏れたもの —
        // 拒否された終端記録の書き込みを含む — は一時的なものとして扱う: この試行は何も確定させずに終わり、
        // ビジーの再試行が次の wake で再駆動する（F6）。
        params.writeStderr(
          'qwen serve: Interrupted channel wake turn ' +
            turn.turnId +
            ' could not settle this pass; the next wake attempt drives it again: ' +
            String(cause),
        );
        return 'busy';
      }
      if (interrupted === 'settled') {
        params.writeStderr(
          'qwen serve: Interrupted channel wake turn ' +
            turn.turnId +
            ' was settled without a reply; the Session stays usable.',
        );
        return 'settled';
      }
      if (interrupted === 'held') {
        params.writeStderr(
          'qwen serve: Interrupted channel wake turn ' +
            turn.turnId +
            ' keeps its durable wait for its approval; the Session stays usable.',
        );
        return 'held';
      }
      if (interrupted === 'busy') {
        // A transiently faulted recovery attempt: the proof discipline
        // still stands (nothing settled), and the pump's busy retry is
        // the only re-drive that does not mint a second user record.
        // 【補足】（上の 3 行の訳）一時的な障害が起きた復旧の試行: 証明の規律はまだ保たれており（何も確定していない）、
        // ポンプのビジー再試行だけが 2 つ目のユーザー記録を作らない再駆動である。
        return 'busy';
      }
      // The notification ran and died inside the turn it started.
      // Re-driving it text-only would mint a second user record and an
      // unanswered first call in the model's history, so it is for the
      // recovery fleet, never for the pump. Distinct from 'settled', so a
      // caller tracking the turn settles its stop the honest way.
      // 【補足】（上の 5 行の訳）通知は実行され、自身が開始したターンの中で死んだ。テキストだけで再駆動すると
      // 2 つ目のユーザー記録と、モデルの履歴に未回答の最初の呼び出しができてしまうので、これはポンプではなく
      // 復旧側（recovery fleet）の担当である。'settled' とは区別されるので、ターンを追跡している呼び出し元は
      // 正直なやり方でその停止を確定させる。
      session.blocked = true;
      params.writeStderr(
        'qwen serve: Monitor wake turn ' +
          turn.turnId +
          ' needs recovery, not a re-drive.',
      );
      return 'recovery';
    }
    // The busy verdict must be re-read after every journal read: a prompt
    // route's own claim in this window would otherwise be cleared here,
    // losing its turn instead of queuing this one.
    // 【補足】（上の 3 行の訳）ビジー判定はジャーナルを読むたびに読み直さなければならない: そうしないと、
    // この間にプロンプトルート自身が確保したものをここでクリアしてしまい、このターンを待たせる代わりに
    // そちらのターンを失うことになる（await の間に他の処理が割り込めるため）。
    if (params.busy() || session.blocked || params.held?.(turn)) return 'busy';
    let cancelled: boolean | undefined;
    try {
      cancelled = await params.cancelled?.(turn);
    } catch (cause) {
      if (cause instanceof MonitorWakeTransientReadError) return 'busy';
      throw cause;
    }
    if (params.busy() || session.blocked || params.held?.(turn)) return 'busy';
    const abort = new AbortController();
    session.active = { promptId: turn.turnId, digest: '', abort };
    if (cancelled) {
      try {
        await session.managed.sink.write({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId: params.sessionId,
          timestamp: new Date().toISOString(),
          type: 'system',
          cwd: params.cwd,
          version: 'hosted-harness/1',
          subtype: 'turn_result',
          systemPayload: {
            promptId: turn.turnId,
            state: 'cancelled',
            stopReason: 'cancelled',
            endedAt: Date.now(),
          },
        } as ChatRecord);
        return 'settled_incomplete';
      } catch (cause) {
        params.writeStderr(
          'qwen serve: Queued wake cancellation ' +
            turn.turnId +
            ' could not settle this pass; the next wake attempt drives it again: ' +
            String(cause),
        );
        return 'busy';
      } finally {
        session.active = undefined;
      }
    }
    let turnResult: { systemPayload?: Record<string, unknown> } | null;
    try {
      // Fire-time sentinel expansion happens here, at delivery, not in the
      // pump's pick: a busy Session must not re-classify the same tick on
      // every retry, and a denied re-review settles the input and lets the
      // pump advance to the next pending input instead of stranding it.
      // 【補足】（上の 4 行の訳）発火時のセンチネル展開はポンプの選択時ではなく、ここ（配信時）で行う:
      // ビジーなセッションが再試行のたびに同じティックを分類し直してはならず、拒否された再レビューは
      // 入力を確定させて、ポンプを置き去りにせず次の保留中の入力へ進ませるため。
      let turnText = turn.text;
      let didExpand = false;
      if (turn.source === LOOP_INPUT_SOURCE && params.expandLoopFire) {
        const expanded = await params.expandLoopFire(turn.turnId, turn.text);
        if (expanded === null) return 'settled';
        turnText = expanded.text;
        didExpand = expanded.expanded;
      }
      turnResult = (await params.executeHostedTurn(
        turn.turnId,
        turnText,
        abort,
      )) as { systemPayload?: Record<string, unknown> } | null;
      // Commit the resolver cache only for a completed turn that actually
      // expanded a sentinel: a non-sentinel loop turn must not commit an
      // orphaned expansion left pending by an earlier held/aborted/denied
      // fire, and a cancelled/errored turn's user record is stripped from
      // every later turn's history — committing it would leave each later
      // fire on a short reminder for guidance the model never received
      // (R8-1). executeHostedTurn settles those outcomes by returning the
      // record, not by throwing, so the guard cannot live in the catch.
      // 【補足】（上の 8 行の訳）解決器のキャッシュは、実際にセンチネルを展開して完了したターンについてだけコミットする:
      // センチネルでないループターンが、以前の保留・中断・拒否された発火が残した宙ぶらりんの展開をコミットしてはならず、
      // キャンセル・エラーになったターンのユーザー記録は以後のすべてのターンの履歴から取り除かれる —
      // それをコミットすると、以後の発火はモデルが受け取っていない案内に対する短いリマインダーだけになってしまう（R8-1）。
      // executeHostedTurn はそれらの結果を例外ではなく記録を返すことで確定させるので、このガードを catch に置くことはできない。
      if (didExpand && turnResult?.systemPayload?.['state'] === 'completed') {
        params.markLoopDelivered?.();
      }
    } catch (cause) {
      return await failed(turn.turnId, cause);
    } finally {
      session.active = undefined;
    }
    return settledAs(turnResult);
  };
}

/**
 * H4b: the wake turn marks the delivered child result consumed only when
 * the turn itself completed. {@link createMonitorWakeRunTurn}'s
 * `'settled'` also answers the two blocked branches (a prior unfinished
 * attempt, a recovery-required error), where the Turn and its input
 * deliberately stay unsettled — those branches set `blocked`, which a
 * genuine settle never does, so the block flag is the witness that the
 * consumption must not commit. A cancelled or errored settle answers
 * `'settled_incomplete'`: the pump advances past the burned input, the
 * consumption gate does not fire, and the acceptance stays at
 * `accepting` — owed evidence that a settled record, never a resend,
 * reconciles.
 *
 * 日本語
 * H4b: wake ターンは、ターン自体が完了したときだけ、届けた子の結果を消費済みにする。
 * {@link createMonitorWakeRunTurn} の `'settled'` は 2 つのブロック分岐（未完了の前回の試行、
 * 復旧が必要なエラー）でも返り得るが、そこではターンとその入力は意図的に未確定のままである — それらの分岐は
 * 本物の確定では決して立てない `blocked` を立てるので、このフラグが「消費をコミットしてはならない」証拠になる。
 * キャンセル・エラーの確定は `'settled_incomplete'` を返す: ポンプは使い切った入力を越えて進み、消費のゲートは
 * 発火せず、受理は `accepting` のまま残る — 再送ではなく、確定した記録が照合する「借りのある証跡」である。
 * 【補足】関数を受け取って同じ形の関数を返すデコレーター（ラッパー）パターン。
 */
export function withChildAgentConsumption(
  runWakeTurn: (
    turn: HostedMonitorWakeTurn,
  ) => Promise<'settled' | 'busy' | 'recovery' | 'held' | 'settled_incomplete'>,
  session: {
    blocked: boolean;
    childAgents?: HostedChildAgentSession;
  },
  writeStderr: (line: string) => void = () => {},
): (
  turn: HostedMonitorWakeTurn,
) => Promise<'settled' | 'busy' | 'recovery' | 'held' | 'settled_incomplete'> {
  return async (turn) => {
    const outcome = await runWakeTurn(turn);
    const notificationTurnId = turn.notificationTurnId ?? turn.turnId;
    // 【補足】受理通知ターン（`${childRunId}:accept:notify`）が確定し、セッションが凍結されていないときだけ消費を記録する。
    if (
      outcome === 'settled' &&
      !session.blocked &&
      // #13803: either child Session kind's acceptance notification.
      // （上の行の訳）#13803: 2 種類の子セッションのいずれかの受理通知。
      isChildNotificationSource(turn.source) &&
      notificationTurnId.endsWith(':accept:notify') &&
      session.childAgents
    ) {
      try {
        await session.childAgents.markConsumed(
          notificationTurnId.slice(0, -':accept:notify'.length),
        );
      } catch (cause) {
        // The wake settled the input durably already: a rejected consume
        // commit must never turn that completed turn into a Session
        // block — the acceptance stays at `accepting`, owed evidence the
        // relay's own deliver arm reconciles.
        // 【補足】（上の 4 行の訳）wake は既に入力を永続的に確定させている: 消費コミットが拒否されても、
        // その完了したターンをセッションのブロックに変えてはならない — 受理は `accepting` のまま残り、
        // 中継自身の配信処理が照合する借りのある証跡になる。
        writeStderr(
          'qwen serve: Hosted acceptance consumption faltered (owed evidence kept): ' +
            String(cause),
        );
      }
    }
    return outcome;
  };
}
