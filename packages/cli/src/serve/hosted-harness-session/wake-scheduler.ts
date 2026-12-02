/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型 Harness セッションに「ウェイクポンプ（wake pump）」
// （HostedMonitorWakeScheduler: packages/cli/src/serve/hosted-monitor-wake.ts）を組み込む。
// ウェイクポンプは、モニター通知・子エージェント通知・自動化・チャネル・ループ等のウェイク入力を
// ジャーナルから 1 件ずつ取り出し、セッションがアイドルのときに通常のテキストターンとして実行する。
// ここでは次のコールバックを配線する: 次の入力の取得（next）、状態判定（busy/blocked/idle）、
// ターン実行（runTurn: 消費コミット・自動化決着・チャネル返信計画を含む）、中断ターンの決着/再開、
// クラッシュ後始末（wakeAftermath）、ブロック状態からの回復（recoverBlocked）。
// 呼び出し元: packages/cli/src/serve/hosted-harness-session/session-open.ts（セッションオープン時）。
// 関連: wake-recovery.ts（判定とクラッシュ後始末）、hosted-monitor-wake-turn.ts（ターン実行本体）。
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { AUTOMATION_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import { CHANNEL_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import { hostedApprovalResumeShapeRefusal } from '../hosted-action-parking.js';
import {
  findHostedApprovalContinuation,
  type RestoredHostedApprovalContinuation,
} from '../hosted-approval-continuation.js';
import type { HostedHarnessInstance } from '../hosted-harness-instance.js';
import {
  createMonitorWakeRunTurn,
  monitorWakeNeedsRecovery,
  withChildAgentConsumption,
} from '../hosted-monitor-wake-turn.js';
import {
  HostedMonitorWakeScheduler,
  type HostedMonitorWakeTurn,
  MonitorWakeTransientReadError,
  wakeHasPriorAttempt,
} from '../hosted-monitor-wake.js';
import {
  isDurableBlockedVerdict,
  RecoveryDeclined,
  settleInterruptedTurnRuntime,
} from '../hosted-runtime-recovery.js';
import { withSessionMessageConsumption } from '../hosted-session-message-session.js';
import { hasHostedCleanupDebt } from '../hosted-turn-cleanup.js';
import {
  isHostedWakeContinuationId,
  readHostedWakeContinuation,
} from '../hosted-wake-continuation.js';
import { pendingSessionInputs } from '../hosted-wake-intake.js';
import {
  type HostedWorkspaceBrokerOptions,
  HostedWorkspaceBrokerRejection,
} from '../hosted-workspace-broker.js';
import { compressionBusy } from './lifecycle-routes.js';
import {
  type HostedRuntimeOwnership,
  liftRecoveryBlock,
  retryHostedCleanup,
} from './runtime-ownership.js';
import { object } from './session-http.js';
import type { HostedSession } from './session-state.js';
import { executeHostedTurn, hostedOriginalPromptText } from './turn.js';
import {
  attemptedPendingWakeInput,
  isResumableWakeSource,
  isStoppedMessage,
  persistRecoveryUnobserved,
  pickWakeInputs,
  settleCrashedWakeTurnAftermath,
  unsettledInputs,
} from './wake-recovery.js';

export function installHostedWakeScheduler({
  session,
  sessionId,
  cwd,
  brokerOptions,
  instance,
  releaseHeldRuntime,
}: {
  session: HostedSession;
  sessionId: string;
  cwd: string;
  brokerOptions: HostedWorkspaceBrokerOptions | undefined;
  instance: HostedHarnessInstance | undefined;
  releaseHeldRuntime: HostedRuntimeOwnership['releaseHeldRuntime'];
}): void {
  // H3: the embedded wake scheduler of a notification-capable Session.
  // A notification rides its observation revision (H4b: its child
  // acceptance; H6: an automation input rides its run's dispatch
  // revision; H5: a channel input rides its route revision) the same
  // way; the pump delivers it as an ordinary text turn while the
  // Session idles, queues in the journal while a turn runs, and leaves
  // the remainder accurately pending the moment anything is parked or
  // blocked.
  //
  // 日本語
  // H3: 通知を受けられるセッションに組み込まれたウェイクスケジューラ。通知はその観測リビジョンに乗る
  // （H4b: 子の受理、H6: 自動化入力はその実行の配信リビジョン、H5: チャネル入力はそのルートのリビジョンに
  // 同じように乗る）。ポンプはセッションがアイドルの間は通常のテキストターンとして配信し、ターン実行中は
  // ジャーナルに溜め、何かがパークまたはブロックされた瞬間に残りを正確に保留のまま残す。
  // 【補足】条件: (モニター or 子エージェント) かつ Broker 設定 かつ (シェル or バックグラウンドレーン)、
  // または自動化、またはチャネルがあるセッションだけポンプを組み込む。
  if (
    ((session.monitors || session.childAgents) &&
      brokerOptions &&
      (session.shell || session.backgroundLane)) ||
    session.automations ||
    session.channels
  ) {
    // 【補足】wakeBusy: 一時的に忙しい（少し待てば実行できる）状態。インスタンスが受付停止、所有権解放中、
    // 圧縮中、ターン実行中、回復済み未駆動ターンあり、未決着入力あり、MCP/フックの処理中など。
    const wakeBusy = () =>
      instance?.accepting === false ||
      session.ownershipRelease !== undefined ||
      compressionBusy(session) ||
      session.active !== undefined ||
      // A recovered-but-undriven Turn holds no live admission, yet its
      // parked checkpoint is what a monitor Turn's commit would
      // supersede: the pump must wait for the continue/cancel drive
      // exactly like the /prompt route does. The journal gate below
      // covers the window the marker cannot: an undrivable redrive
      // disarms the marker while the parked input is still unsettled,
      // and /prompt keeps refusing on exactly that read. Monitor inputs
      // stay excluded — the pump owns their consumption (H3).
      //
      // 日本語
      // 回復されたが駆動されていないターンはライブの受付を持たないが、そのパークしたチェックポイントこそ
      // モニターターンのコミットが置き換えてしまうものだ: ポンプは /prompt ルートと同じく continue/cancel の
      // 駆動を待たなければならない。下のジャーナルによるゲートは、マーカーでは覆えない時間帯を覆う:
      // 駆動不能な再駆動は、パークした入力がまだ未決着のままマーカーを解除してしまい、/prompt はまさにその
      // 読み取りで拒否し続ける。モニター入力は除外したまま（その消費はポンプが所有する: H3）。
      session.recoveredTurn !== undefined ||
      unsettledInputs(session).size !== 0 ||
      session.mcpBusy === true ||
      session.mcpRecovering > 0 ||
      session.hooksBusy === true ||
      session.mcpClosing === true;
    // 【補足】wakeBlocked: 回復や外部操作が必要で、待つだけでは解消しない状態（セッションがブロック、
    // アクティベーションが active でない、MCP/フックの保留操作あり）。
    const wakeBlocked = () =>
      session.blocked ||
      session.managed.authority.currentActivation?.phase !== 'active' ||
      (session.mcp?.hasPendingOperations() ?? false) ||
      (session.hooks?.hasPendingOperations ?? false);
    // One deferral log per turn, ever: a transiently faulting
    // recovery retries on the busy cadence, and seven hundred
    // identical lines an hour hide the one that matters.
    //
    // 日本語
    // 延期ログはターンごとに一度だけ: 一時的に失敗する回復は busy の周期で再試行するので、1 時間に
    // 700 行も同じ行が出ると重要な 1 行が埋もれてしまう。
    const deferredWakeRecovery = new Set<string>();
    // 【補足】中断されたチャネル由来ウェイクターンの決着。戻り値:
    // 'settled'=決着済み / 'held'=承認待ち等で保持 / 'busy'=後で再試行 / false=対象外または回復フリートに委ねる。
    const settleInterruptedChannelWake = async (
      turn: HostedMonitorWakeTurn,
    ): Promise<'settled' | 'held' | 'busy' | false> => {
      if (turn.source !== CHANNEL_INPUT_SOURCE || !session.channels)
        return false;
      // F5 follow-up: a turn that died inside a tool call parked
      // its checkpoint in `await_runtime`, where the terminal
      // record cannot advance it — the next wake turn's
      // requireModelStart refuses and the Session wedges. Stop
      // and settle the parked executions first, mirroring the
      // takeover cancellation. A wait that cannot be verified or
      // proven stopped keeps the recovery fleet's freeze; a
      // pending approval holds the turn instead — blocking the
      // Session would refuse the approval's own resolve route.
      //
      // 日本語
      // F5 フォローアップ: ツール呼び出し中に死んだターンはチェックポイントを `await_runtime` にパークさせ、
      // 最終レコードではそれを進められない。次のウェイクターンの requireModelStart が拒否し、セッションが
      // 詰まる。テイクオーバーのキャンセルにならい、まずパークした実行を停止して決着させる。検証できない
      // または停止を証明できない待機は回復フリートの凍結を維持し、保留中の承認はターンを保持する
      // （セッションをブロックすると承認自身の解決ルートが拒否されてしまうため）。
      let runtime;
      // The same cross-retry honesty carry the takeover cancel
      // drive keeps: a stop that throws after counting unobserved
      // ids must hand them to the busy-cadence retry, or the
      // reclaimed record certifies as a witnessed cancellation.
      //
      // 日本語
      // テイクオーバーのキャンセル処理と同じ「再試行をまたいだ誠実さ」の持ち越し: 観測できなかった ID を
      // 数えた後に例外を投げた停止は、それを busy 周期の再試行に渡さなければならない。さもないと回収された
      // レコードが目撃済みのキャンセルとして証明されてしまう。
      const carried = new Set(session.recoveryUnobserved?.get(turn.turnId));
      try {
        runtime = await settleInterruptedTurnRuntime({
          session: session.managed,
          sessionId,
          cwd,
          promptId: turn.turnId,
          brokerOptions,
          toolProfile: session.toolProfile !== undefined,
          shell: session.shell,
          carryUnobservedInto: carried,
          children: session.childAgents,
          consume: (childRunId) => session.childConsumption.add(childRunId),
          teams: session.teams,
          messages: session.messages,
          commands: session.commands,
        });
      } catch (cause) {
        // R6 P1: a durable decline freezes for the fleet, but a
        // transient fault — a faulting Store read, a Broker
        // hiccup behind an otherwise verifiable checkpoint —
        // must stay retryable on the busy cadence instead of
        // latching the Session blocked on the first attempt.
        //
        // 日本語
        // R6 P1: 永続的な辞退はフリート全体で凍結するが、一時的な障害（Store 読み取りの失敗、検証可能な
        // チェックポイントの裏での Broker の一時不調）は、初回試行でセッションをブロックに固定するのではなく
        // busy 周期で再試行可能なままにしなければならない。
        // 【補足】実行許可を読み直し、永続的な blocked 判定でなければ（または読めなければ）再試行可能とみなす。
        if (!(cause instanceof RecoveryDeclined)) {
          const retryable = await session.managed.authority
            .harnessRunAuthorization()
            .then(
              (verdict) =>
                verdict.status !== 'blocked' ||
                !isDurableBlockedVerdict(verdict),
            )
            .catch(() => true);
          if (retryable) {
            if (!deferredWakeRecovery.has(turn.turnId)) {
              deferredWakeRecovery.add(turn.turnId);
              writeStderrLineSafe(
                'qwen serve: Interrupted channel wake turn ' +
                  turn.turnId +
                  ' defers its recovery to the next wake attempt: ' +
                  String(cause),
              );
            }
            return 'busy';
          }
        }
        writeStderrLineSafe(
          'qwen serve: Interrupted channel wake turn ' +
            turn.turnId +
            ' keeps its durable wait for the recovery fleet: ' +
            String(cause),
        );
        return false;
      } finally {
        persistRecoveryUnobserved(session, turn.turnId, carried);
      }
      if (runtime.kind === 'held') return 'held';
      // The settle journaled durably, so retries re-derive the
      // outcomes from the journal and the carry has no more work.
      //
      // 日本語
      // 決着は永続的にジャーナルへ記録されたので、再試行はジャーナルから結果を導出し直せる。持ち越しにもう仕事はない。
      session.recoveryUnobserved?.delete(turn.turnId);
      const settled = await session.channels.settleInterruptedWake(turn.turnId);
      // The recovered lease hands back only once the terminal
      // record is durable: a release persisted earlier would
      // wedge the retry on runtime_session_not_acquirable.
      //
      // 日本語
      // 回復したリースは最終レコードが永続化されてから初めて返す: それより前に解放を永続化すると、
      // 再試行が runtime_session_not_acquirable で詰まってしまう。
      // 【補足】クリーンアップ債務（cleanup debt）がある場合は保持ランタイム解放＋クリーンアップ再試行、
      // 失敗したらセッションをブロック。債務が無ければ単純に release し、404（既に無い）は無視する。
      if (brokerOptions && hasHostedCleanupDebt(session.managed)) {
        try {
          if (
            runtime.broker &&
            (await releaseHeldRuntime(session, brokerOptions, {
              promptId: turn.turnId,
              runtimeSessionId: runtime.broker.runtimeSessionId,
            })) === 'pending'
          )
            return 'busy';
          await retryHostedCleanup(session, brokerOptions);
        } catch (cause) {
          if (!session.blocked) session.cleanupBlocked = true;
          session.blocked = true;
          throw cause;
        }
      } else {
        await runtime.broker?.release().catch((cause: unknown) => {
          if (
            cause instanceof HostedWorkspaceBrokerRejection &&
            cause.status === 404
          )
            return;
          writeStderrLineSafe(
            'qwen serve: Interrupted channel wake turn ' +
              turn.turnId +
              ' could not hand back its recovered Runtime: ' +
              String(cause),
          );
        });
      }
      return settled ? 'settled' : false;
    };
    // The one aftermath of a wake turn that died inside its attempt,
    // serialized per Session: the pump's recovery branch, its blocked
    // retry cycle and the reconcile route may all want it at once.
    //
    // 日本語
    // 試行中に死んだウェイクターンの後始末（唯一の実装）をセッションごとに直列化する: ポンプの回復分岐、
    // ブロック時の再試行サイクル、reconcile ルートが同時にこれを求めることがあるため。
    // 【補足】実行中なら即 'pending' を返す（待たない）。session.wakeAftermath にも公開し、
    // ルート側（automation-routes.ts 等）から呼べるようにしている。チャネル入力なら専用の決着、
    // それ以外は wake-recovery.ts の settleCrashedWakeTurnAftermath() に委ねる。
    let wakeAftermathInFlight = false;
    const wakeAftermath = (session.wakeAftermath = async (turnId) => {
      if (wakeAftermathInFlight) return 'pending';
      wakeAftermathInFlight = true;
      try {
        const authority = session.managed.authority;
        const channelInput = pendingSessionInputs(
          authority.eventsInSequenceRange(1, authority.committedSequence),
        ).find(
          (input) =>
            input.turnId === turnId && input.source === CHANNEL_INPUT_SOURCE,
        );
        if (channelInput !== undefined) {
          if (
            !wakeHasPriorAttempt(await session.managed.sink.project(), turnId)
          ) {
            return 'pending';
          }
          const outcome = await settleInterruptedChannelWake({
            turnId,
            source: CHANNEL_INPUT_SOURCE,
            text: '',
          });
          if (outcome === 'held') liftRecoveryBlock(session);
          return outcome === 'settled' ? 'settled' : 'pending';
        }
        return await settleCrashedWakeTurnAftermath({
          session,
          sessionId,
          cwd,
          brokerOptions,
          turnId,
        });
      } finally {
        wakeAftermathInFlight = false;
      }
    });
    // The earliest future notBefore among the wake inputs the pick
    // below skips as not yet due. The pump's deferUntil reads the value
    // this same journal pass computed, so deferral costs no second read.
    //
    // 日本語
    // 下の選択がまだ期限前として飛ばしたウェイク入力のうち、最も早い将来の notBefore。ポンプの deferUntil は
    // 同じジャーナル走査で計算されたこの値を読むので、延期のために二度目の読み取りは要らない。
    let deferredUntil: number | undefined;
    session.monitorWake = new HostedMonitorWakeScheduler({
      // 【補足】next: 次に実行するウェイク入力を取得し、{ turnId, text, source } を返す（無ければ undefined）。
      // 継続 ID なら保存済み継続を、チャネルならチャネルの封筒（envelope）を、それ以外は入力リソースの JSON を読む。
      // Store 読み取り失敗は MonitorWakeTransientReadError としてポンプに再試行させる。
      next: async () => {
        // The whole committed prefix, not a bounded page: a notification
        // input lands late in the log, and a default-sized read would
        // hide every one of them once the Session passes that page.
        //
        // 日本語
        // 有限のページではなく確定済みプレフィックス全体を読む: 通知入力はログの後ろの方に届くので、
        // 既定サイズの読み取りではセッションがそのページを超えた途端にすべて見えなくなってしまう。
        const { first, earliestDeferred } = pickWakeInputs(session, Date.now());
        deferredUntil = earliestDeferred;
        if (first === undefined) return undefined;
        if (isHostedWakeContinuationId(first.turnId)) {
          return {
            turnId: first.turnId,
            source: first.source,
            ...(await readHostedWakeContinuation(
              session.managed,
              first.turnId,
            )),
          };
        }
        if (first.source === CHANNEL_INPUT_SOURCE) {
          let text: string | undefined;
          try {
            text = await session.channels!.turnText(first.inputId);
          } catch (cause) {
            // A Store fault reading the durable envelope is owed the
            // pump's retry, never a terminal Session lock (R8 P1).
            //
            // 日本語
            // 永続エンベロープ読み取り時の Store 障害はポンプの再試行に値し、セッションの最終ロックにしてはならない（R8 P1）。
            throw new MonitorWakeTransientReadError(String(cause), {
              cause,
            });
          }
          if (text === undefined)
            throw new Error('Channel wake input has no envelope.');
          return { turnId: first.turnId, text, source: first.source };
        }
        const ref = assertManagedSessionDurableRef(
          first.contentRef,
          'notification wake input',
        );
        if (ref.kind !== 'managed-input')
          throw new Error('Wake input is not an input resource.');
        let bytes: Buffer;
        try {
          bytes = await session.managed.resources.read(ref);
        } catch (cause) {
          throw new MonitorWakeTransientReadError(String(cause), {
            cause,
          });
        }
        const body = object(JSON.parse(bytes.toString('utf8')));
        if (typeof body?.['text'] !== 'string')
          throw new Error('Wake input has no text.');
        return {
          turnId: first.turnId,
          text: body['text'],
          source: first.source,
        };
      },
      deferUntil: () => deferredUntil,
      state: () => (wakeBlocked() ? 'blocked' : wakeBusy() ? 'busy' : 'idle'),
      // 【補足】runTurn は即時実行関数式（IIFE: `(() => { ... })()`）で組み立てたクロージャ。
      // 一度だけ初期化される状態（リトライタイマーの Map など）を閉じ込めるために使っている。
      runTurn: (() => {
        const runWakeTurn = createMonitorWakeRunTurn({
          session,
          sessionId,
          cwd,
          executeHostedTurn: (promptId, text, abort) =>
            executeHostedTurn(
              session,
              sessionId,
              cwd,
              promptId,
              text,
              abort,
              brokerOptions,
            ),
          markLoopDelivered: () => session.loops?.markLoopDelivered(),
          expandLoopFire: (turnId, text) =>
            session.loops
              ? session.loops.expandFireText(turnId, text)
              : Promise.resolve({ text, expanded: false }),
          busy: wakeBusy,
          held: (turn) => isStoppedMessage(session, turn.source),
          cancelled: async (turn) =>
            (turn.source === AUTOMATION_INPUT_SOURCE &&
              session.automations?.cancelRequested(turn.turnId) === true) ||
            (session.publicChildAgentsVersion === 1 &&
              ((await session.childAgents!.cancelledNotification(
                turn.turnId,
              )) ||
                (turn.notificationTurnId !== undefined &&
                  (await session.childAgents!.cancelledNotification(
                    turn.notificationTurnId,
                  ))))),
          needsRecovery: monitorWakeNeedsRecovery,
          // F5/direction (a): channel turns interrupted mid-flight get
          // terminal settlement from their own funnel; monitor turns
          // keep the recovery-blocked freeze their fleet owns.
          //
          // 日本語
          // F5/方針 (a): 途中で中断されたチャネルターンは自身の経路（funnel）で最終決着を得る。
          // モニターターンは、そのフリートが所有する回復ブロックの凍結を維持する。
          settleInterrupted: settleInterruptedChannelWake,
          // A wake turn's native approval wait resumes on the terms the
          // takeover arm applies to a parked prompt's, ahead of a channel
          // turn's own settlement, which keeps every other wait.
          // Session-message turns keep their own settlement.
          //
          // 日本語
          // ウェイクターンのネイティブな承認待ちは、テイクオーバー側がパークしたプロンプトに適用するのと同じ
          // 条件で、チャネルターン自身の決着（他のすべての待機を維持する）より先に再開する。
          // セッションメッセージのターンは独自の決着を保つ。
          // 【補足】再開可能なら「abort を受け取ってターンを実行する関数」を返し、不可なら undefined を返す。
          // 条件: 再開可能なソース、チェックポイントがこのターンで await_action、保存済み継続があり
          // コマンドステップでなく、元のプロンプト本文が読めること。
          resumeInterrupted: async (turn) => {
            if (
              !isResumableWakeSource(turn.source) ||
              hostedApprovalResumeShapeRefusal(session, brokerOptions)
            )
              return undefined;
            const verdict =
              await session.managed.authority.harnessRunAuthorization();
            if (
              verdict.status !== 'runnable' ||
              verdict.checkpoint.identity.turnId !== turn.turnId ||
              verdict.checkpoint.continuation.phase !== 'await_action'
            )
              return undefined;
            let continuation: RestoredHostedApprovalContinuation | undefined;
            try {
              continuation = await findHostedApprovalContinuation(
                session.managed,
                turn.turnId,
              );
            } catch (cause) {
              // A Store fault says nothing about the saved continuation,
              // so the pump retries it. Any other rejection is fixed in
              // the journal and would fail every pass: the Turn takes the
              // crash path instead, as it did before it could resume.
              //
              // 日本語
              // Store 障害は保存済み継続について何も語らないので、ポンプに再試行させる（例外を再送出）。
              // それ以外の拒否はジャーナル上で確定しており毎回失敗するので、再開機能ができる前と同様に
              // そのターンはクラッシュ経路をたどる（undefined を返す）。
              if (
                cause instanceof ManagedSessionStoreTransportError ||
                (cause instanceof ManagedSessionStoreHttpError &&
                  (cause.status === 429 || cause.status >= 500))
              )
                throw cause;
              writeStderrLineSafe(
                `qwen serve: Interrupted wake turn ${turn.turnId} cannot resume its approval wait: ${String(cause)}`,
              );
              return undefined;
            }
            if (!continuation || continuation.plan.commandStep)
              return undefined;
            const text = await hostedOriginalPromptText(
              session.managed,
              turn.turnId,
            );
            if (text === undefined) return undefined;
            return (abort) =>
              executeHostedTurn(
                session,
                sessionId,
                cwd,
                turn.turnId,
                text,
                abort,
                brokerOptions,
                undefined,
                undefined,
                undefined,
                continuation,
              );
          },
          writeStderr: writeStderrLineSafe,
        });
        // H6c: the automation turn settled; its run settles from the
        // committed result now, and again on the next open if this
        // commit is lost — never twice, never from memory.
        //
        // 日本語
        // H6c: 自動化ターンが決着した。その実行（run）は今、確定済みの結果から決着させ、このコミットが
        // 失われた場合は次のオープン時に再度決着させる。二重には決して行わず、メモリ上の値からは決して行わない。
        const settleAutomation = async (turnId: string) => {
          try {
            await session.automations?.settleRun(turnId);
          } catch (cause) {
            writeStderrLineSafe(
              `qwen serve: Hosted automation run of turn ${turnId} could not be settled: ${String(cause)}`,
            );
          }
        };
        // H4b: the consumption commits follow the turn's real settle,
        // the acceptance's step before the run's, never before the
        // turn is real.
        //
        // 日本語
        // H4b: 消費コミットはターンの実際の決着の後に続く。受理のステップは実行のステップより前で、
        // ターンが実在する前には決して行わない。
        // 【補足】runWakeTurn を子エージェント消費・セッションメッセージ消費のラッパーで二重に包む（デコレーター的な合成）。
        const wakeWithConsumption = withSessionMessageConsumption(
          withChildAgentConsumption(runWakeTurn, session, writeStderrLineSafe),
          session,
          writeStderrLineSafe,
        );
        // H5c: the channel turn settled; its reply plans from the
        // committed result now, and again on the next open if this
        // commit is lost — never twice, never from memory. A
        // planning failure only loses the prompt path: while the
        // owner is still resident the retry keeps re-planning with
        // backing-off delays, and a later detach falls back to the
        // open-path reconcile instead of a silent missing reply
        // (R8 P2).
        //
        // 日本語
        // H5c: チャネルターンが決着した。その返信は今、確定済みの結果から計画し、このコミットが失われた場合は
        // 次のオープン時に再度計画する。二重には決して行わず、メモリ上の値からは決して行わない。計画の失敗で
        // 失われるのはプロンプト経路だけ: オーナーがまだ常駐している間は、再試行が遅延を伸ばしながら（指数
        // バックオフ、上限 60 秒）再計画を続け、後でデタッチされればオープン経路の reconcile にフォールバックし、
        // 返信が黙って欠落することはない（R8 P2）。
        // 【補足】タイマーは unref() してプロセス終了を妨げない。ターンごとに 1 本だけ。
        const replyPlanRetries = (session.replyPlanRetries ??= new Map<
          string,
          NodeJS.Timeout
        >());
        const scheduleReplyPlanRetry = (turnId: string, delayMs: number) => {
          if (replyPlanRetries.has(turnId)) return;
          const timer = setTimeout(() => {
            replyPlanRetries.delete(turnId);
            void session.channels?.planReply(turnId).catch((cause) => {
              writeStderrLineSafe(
                `qwen serve: Hosted channel reply of turn ${turnId} could not be planned: ${String(cause)}`,
              );
              // A sealed Session is nobody else's planner: the
              // open-path reconcile owns the reply from the next
              // detach, not this timer.
              //
              // 日本語
              // 封印された（書き込み停止の）セッションでは、このタイマーは計画者ではない: 次のデタッチ以降は
              // オープン経路の reconcile が返信を所有する。
              if (!session.managed.authority.writesStopped)
                scheduleReplyPlanRetry(turnId, Math.min(delayMs * 2, 60_000));
            });
          }, delayMs);
          timer.unref();
          replyPlanRetries.set(turnId, timer);
        };
        // 【補足】実際に runTurn として登録される関数。ラップ済みターンを実行し、結果に応じて
        // 1) 'recovery'（チャネル以外）ならクラッシュ後始末 → 決着したらブロック解除、
        // 2) 自動化ターンが決着したら実行（run）を決着、
        // 3) チャネルターンが決着したら返信を計画（失敗時は再試行タイマー）。
        return async (turn) => {
          let outcome:
            | 'settled'
            | 'busy'
            | 'recovery'
            | 'held'
            | 'settled_incomplete';
          try {
            outcome = await wakeWithConsumption(turn);
          } catch (cause) {
            // The runner wrote the turn's error result before throwing:
            // the run fails from it now rather than on the next open.
            //
            // 日本語
            // ランナーは例外を投げる前にターンのエラー結果を書いている: 次のオープンを待たず、今その結果から実行を失敗にする。
            if (turn.source === AUTOMATION_INPUT_SOURCE)
              await settleAutomation(turn.turnId);
            throw cause;
          }
          if (outcome === 'recovery' && turn.source !== CHANNEL_INPUT_SOURCE) {
            // The aftermath is keyed on the journal and the
            // checkpoint, not on which settle ran: an earlier pass
            // (or an earlier load) may have finished any prefix of
            // it. A settled aftermath lifts the block in-process, so
            // the pump continues with the next input at once; a
            // pending one keeps block and input in place, and the
            // blocked pump cycle below — or the next load, whose
            // classification runs the same branch — retries it. A
            // channel turn's recovery is its funnel's and the open
            // path's fleet, never this generic aftermath.
            //
            // 日本語
            // 後始末はどの決着が走ったかではなく、ジャーナルとチェックポイントをキーにする: 以前のパス
            // （または以前の load）がその手順を途中まで（任意の段階まで）終えている可能性がある。決着した後始末はプロセス内で
            // ブロックを解除するので、ポンプはすぐ次の入力へ進む。保留（pending）の後始末はブロックと入力を
            // そのまま残し、下のブロック時ポンプサイクル（または同じ分岐を走らせる次の load の分類）が再試行する。
            // チャネルターンの回復はその経路とオープン経路のフリートのものであり、この汎用後始末ではない。
            const aftermath = await wakeAftermath(turn.turnId);
            if (aftermath === 'settled') {
              liftRecoveryBlock(session);
            }
          }
          if (
            turn.source === AUTOMATION_INPUT_SOURCE &&
            (outcome === 'settled' || outcome === 'settled_incomplete')
          ) {
            // Both burned the input: the run settles from the turn's
            // own committed result (completed or errored), never from
            // a re-run of it.
            //
            // 日本語
            // どちらも入力を消費済み: 実行はターン自身の確定済み結果（完了またはエラー）から決着させ、
            // 再実行からは決して決着させない。
            await settleAutomation(turn.turnId);
          }
          if (
            outcome === 'settled' &&
            turn.source === CHANNEL_INPUT_SOURCE &&
            session.channels
          ) {
            try {
              await session.channels.planReply(turn.turnId);
              const pending = replyPlanRetries.get(turn.turnId);
              if (pending !== undefined) {
                clearTimeout(pending);
                replyPlanRetries.delete(turn.turnId);
              }
            } catch (cause) {
              writeStderrLineSafe(
                `qwen serve: Hosted channel reply of turn ${turn.turnId} could not be planned: ${String(cause)}`,
              );
              scheduleReplyPlanRetry(turn.turnId, 1_000);
            }
          }
          return outcome;
        };
      })(),
      recoverBlocked: async () => {
        // A block with no crash residue (an MCP/Hook wait mid-
        // renewal) no-ops at the aftermath gates; anything else
        // already carries its own retry.
        //
        // 日本語
        // クラッシュの残骸が無いブロック（更新途中の MCP/フック待ちなど）は後始末のゲートで何もしない。
        // それ以外はすでに独自の再試行を持っている。
        // 【補足】recoverBlocked はポンプがブロック状態のパスごとに呼ぶ（再試行タイマーで繰り返される）。クリーンアップ債務の再試行 →
        // 試行済みの保留ウェイク入力に対する後始末 → 決着したらブロック解除、の順に行う。
        if (!session.blocked || wakeBusy()) return;
        if (session.cleanupBlocked && brokerOptions) {
          try {
            await retryHostedCleanup(session, brokerOptions);
          } catch {
            return;
          }
          if (!session.blocked) return;
        }
        const target = await attemptedPendingWakeInput(session);
        if (target === undefined) return;
        const aftermath = await wakeAftermath(target.turnId);
        if (aftermath === 'settled') {
          liftRecoveryBlock(session);
        }
      },
      // 【補足】ポンプ自体が致命的に失敗したらセッションをブロックしてログに残す。
      failed: (cause) => {
        session.blocked = true;
        writeStderrLineSafe(
          'qwen serve: Monitor wake pump of session ' +
            sessionId +
            ' failed: ' +
            String(cause),
        );
      },
    });
    // 【補足】シェル/バックグラウンドレーンでモニター通知が発生したときにポンプを起こす（kick）フックを登録する。
    if (session.shell)
      session.shell.monitorWakeKick = () => session.monitorWake?.kick();
    if (session.backgroundLane)
      session.backgroundLane.monitorWakeKick = () =>
        session.monitorWake?.kick();
  }
}
